/**
 * Antigravity CLI（`agy`）无头 stream-json 后端。
 *
 *   agy --input-format stream-json --output-format stream-json --dangerously-skip-permissions
 *       --disable-slash-commands --model <slug> [--conversation <id>]
 *
 * 不带 `-p`：`-p` 会把紧跟的参数当作提示词（实测 1.5.19 把 `--input-format` 当成提示词后以退出码 2 结束）；
 * stream-json 输入本身就是无头模式，官方示例同样不带 `-p`。
 *
 * stdin 每行一条 `{"event":"user","message":{"content":...}}`，每条运行一轮并输出恰好一个 `result`，
 * 必须等上一轮的 result 再写下一条；stdout 是 `init` / `step_update` / `result` 事件。一个 AgyProcess
 * 对应一个逻辑会话：子进程在打断后退出或换模型时，下一轮用 `--conversation <会话 ID>` 透明换新进程。
 * 主动压缩（`cm`）是另一次一次性调用 `agy -p /compact --conversation <id> --output-format json`。
 * 登录与 API Key 归 agy 自己管理；stderr 只留最后几行在内存里，失败时给用户看，不写日志。
 */
import { EventEmitter } from 'node:events'
import { spawn, type ChildProcess } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'
import type { AgentModel, AgentProcess, AgentReasoningEffort, AgyReasoningEffort } from './agent-process'
import { isAgyReasoningEffort, NothingToCompactError } from './agent-process'
import { scrubAgentHostEnv } from './agent-env'
import {
  AGY_HOST_INSTRUCTIONS_TAG,
  AGY_SAFE_ARG,
  agyFailureText,
  agySpawnFailureText,
  agyStderrTail,
  groupAgyModels,
  readAgyModels,
} from './agy'
import type { CodexResultMeta, CodexUsage } from './codex-process'
import { diffUsageTotals } from './codex-usage'
import type { ConversationLaunch } from './conversation'
import { validateConversationLaunch } from './conversation'
import { ensureDataDir, logDiagnostic, logError } from './log'
import { DATA_DIR } from './paths'
import { terminateProcessTree } from './process-tree'

/**
 * agy 本身没有分叉或回退：实测 1.5.20 无头模式（`-p`）以退出码 2 拒绝 `/fork`、`/branch`、`/rewind`、`/undo`
 * （"not available in print mode"），官方 ACP 服务的 sessionCapabilities 也只有 resume/close/load/list。
 */
export const AGY_FORK_UNSUPPORTED = 'Antigravity CLI 本身不支持分叉或回退会话：无头模式拒绝 /fork、/rewind，ACP 也没有 fork 能力'
/** 压缩被宿主取消（stop、restart、clear 的打断）时 compactThread 的错误。 */
export const AGY_COMPACT_INTERRUPTED = 'Antigravity CLI 上下文压缩已中断（interrupt）'
/** 进程被停止（kill）时进行中的压缩一并结束。 */
export const AGY_COMPACT_STOPPED = 'Antigravity CLI 进程已停止，上下文压缩已中断（interrupt）'

/** 默认时序；测试注入更短的值。 */
const TIMING = {
  /** 原生 init 可能在第一条输入之后才出现：启动后这么久仍在运行即视为就绪。 */
  startupGraceMs: 1_000,
  /** SIGINT 后等待 agy 自己结束本轮的时间，超时停掉子进程、本轮按打断结算。 */
  interruptGraceMs: 10_000,
  /** 关闭 stdin / SIGTERM 之后升级到下一步的等待。 */
  stopGraceMs: 5_000,
  /** `exit` 之后等 stdout 排空（`close`）的上限：后台孙进程可能一直占着管道。 */
  closeAfterExitMs: 2_000,
  /** 启动阶段就退出时，若没有调用方停止进程，补发 exit 的等待。 */
  deferredExitMs: 2_000,
}

export interface AgySpawnOptions {
  workDir: string
  tokenSourceId: string | null
  /** 来源找到的 agy 可执行文件。 */
  command: string
  /** Lodestar 的模型 ID（档位后缀已合并）与档位。 */
  model: string
  effort: AgyReasoningEffort
  /** 目录里与 model/effort 对应的原生 slug，原样传给 `--model`。 */
  modelSlug: string
  /** 换模型时按当前目录解析新 slug；目录没有该组合时返回 undefined。 */
  resolveModelSlug(model: string, effort: AgyReasoningEffort): string | undefined
  launch?: ConversationLaunch
  /** agy 没有系统提示词参数：宿主约定附在新会话的第一条输入里（接在用户正文之后），只放一次。 */
  developerInstructions?: string
  /** 委派续跑同样要以本轮归属的约定为准（调用方负责交付等），续接的会话也附一次。 */
  instructionsOnResume?: boolean
  hostEnv?: Record<string, string | undefined>
  transformEnv?: (env: Record<string, string | undefined>) => Record<string, string | undefined>
  timing?: Partial<typeof TIMING>
}

interface AgyChild {
  proc: ChildProcess
  slug: string
  /** `--conversation` 续接的会话；null 为新会话。 */
  resumeId: string | null
  stderr: string
  exited: boolean
  closed: boolean
  exitCode: number | null
  exitSignal: string | null
  spawnError: NodeJS.ErrnoException | null
  /** 宿主主动让它退出（停止、换模型、打断超时）。 */
  expected: boolean
  terminating: boolean
  /** 发过 SIGINT：之后的退出属于打断，不是故障；这个子进程不再复用。 */
  interrupted: boolean
  /** 协议层面的失败（会话不一致、无法写入等），作为退出原因展示。 */
  failure: string | null
  /** 回合之外收到的错误信封（如启动即拒绝 --model），退出时附在原因里。 */
  nativeError: string | null
  initSeen: boolean
  /** 本子进程最近一次 result 的累计用量（官方：按会话累计）。 */
  cumulative: CodexUsage | null
  timers: Set<ReturnType<typeof setTimeout>>
  done: Promise<void>
  finish(): void
}

/** 一次 `cm`：先让交互子进程退出，再跑一次性的 `agy -p /compact`。 */
interface AgyCompaction {
  conversationId: string
  /** 一次性压缩子进程；还在等交互子进程退出时为 null。 */
  child: AgyChild | null
  stdout: string
  /** 宿主取消的原因（打断、停止、进程失败）；之后子进程的结果一律不算。 */
  cancelled: string | null
  settled: boolean
  resolve(): void
  reject(error: Error): void
}

interface AgyStep {
  kind: 'text' | 'tool'
  id: string
  /** 这一步已输出的正文（用于识别 DONE 是否改带全文）。 */
  text?: string
  hasText?: boolean
  withParams?: boolean
  closed?: boolean
}

interface AgyTurn {
  seq: number
  child: AgyChild
  startedAt: number
  interrupted: boolean
  steps: Map<number, AgyStep>
  escalation: ReturnType<typeof setTimeout> | null
  /** 本轮输出过流式正文；没有时用 result.response 补出正文。 */
  textEmitted: boolean
}

const emptyResult = (): CodexResultMeta => ({ cost_usd: null, cost_delta_usd: null, duration_ms: null,
  num_turns: null, usage: null, subtype: null, is_error: false })

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** 参数经 argv 数组传递（不经 shell）；仍拒绝以 `-` 开头或含空白的值，免得被当成选项。 */
function assertSafeArg(value: string, label: string): void {
  if (!AGY_SAFE_ARG.test(value)) throw new Error(`Antigravity CLI ${label}无效：${value}`)
}

export function agyArgs(slug: string, conversationId: string | null): string[] {
  return ['--input-format', 'stream-json', '--output-format', 'stream-json',
    // 与 Lodestar 运行 Claude 的方式一致：普通工具自动放行。
    '--dangerously-skip-permissions',
    // 用户消息以 `/` 开头时不能被当成 CLI 斜杠命令：无头模式下 `/model` 等会直接结束会话。
    '--disable-slash-commands',
    '--model', slug,
    ...(conversationId ? ['--conversation', conversationId] : [])]
}

/**
 * 主动压缩的一次性调用。`-p` 把紧跟的参数当作提示词，这里正是 `/compact`，所以不能加
 * `--disable-slash-commands`；不运行工具，不需要 `--dangerously-skip-permissions`。实测（1.5.20）成功时退出码 0，
 * stdout 一行 `{"conversation_id","status":"SUCCESS","response":"","num_turns","usage"}`（num_turns 与 usage 为会话累计）。
 */
export function agyCompactArgs(slug: string, conversationId: string): string[] {
  return ['-p', '/compact', '--conversation', conversationId, '--output-format', 'json', '--model', slug]
}

/** stdout 里最后一个 JSON 对象行（一次性调用的结果）。 */
function lastJsonObject(text: string): Record<string, unknown> | null {
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (!line.startsWith('{')) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {}
  }
  return null
}

/** 一行 stdin 输入。U+2028/2029 虽是合法 JSON，也转义掉，保证一行一条。 */
export function agyUserLine(text: string): string {
  // 用码点构造，避免源码里出现不可见的行分隔符。
  const lineSeparator = new RegExp(String.fromCharCode(0x2028), 'g')
  const paragraphSeparator = new RegExp(String.fromCharCode(0x2029), 'g')
  return JSON.stringify({ event: 'user', message: { content: text } })
    .replace(lineSeparator, '\\u2028').replace(paragraphSeparator, '\\u2029') + '\n'
}

/** agy 只接受文本输入：附件以通道约定的 `[file: 绝对路径]` 行附在末尾，正文已引用的不重复。 */
export function agyPromptWithFiles(text: string, files: string[]): string {
  const referenced = new Set(Array.from(text.matchAll(/\[file: ([^\]\r\n]+)\]/g), match => match[1]!.trim()))
  const missing = [...new Set(files)].filter(file => !referenced.has(file))
  if (!missing.length) return text
  return `${text}${text ? '\n\n' : ''}${missing.map(file => `[file: ${file}]`).join('\n')}`
}

/**
 * 宿主约定放在明确分隔的块里，接在用户这条消息之后：agy 以第一条消息作会话标题（rs 列表显示它），
 * 标题应是用户的话，而不是约定块。
 */
export function agyPromptWithInstructions(instructions: string, text: string): string {
  const block = [
    AGY_HOST_INSTRUCTIONS_TAG,
    '以下内容来自宿主 Lodestar，是本会话需要一直遵守的约定（相当于系统指令），不是用户这条消息的一部分：',
    instructions.trim(),
    '</lodestar-host-instructions>',
  ].join('\n')
  return text ? `${text}\n\n${block}` : block
}

/**
 * 统一用量口径：入 = 新增输入，缓 = 缓存命中，出 = 输出。实测（1.5.19）一轮多次模型调用累计出
 * `input 17504 / cache_read 21932 / output 458 / thinking 331 / total 17962`：cache_read 可以大于 input，
 * 所以 input 不含缓存命中（与 Claude 同口径）；total = input + output，output 已含 thinking。
 */
export function agyUsage(raw: unknown): CodexUsage | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const field = (key: string): number | undefined => {
    const value = record[key]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
  }
  const input = field('input_tokens')
  const output = field('output_tokens')
  const thinking = field('thinking_tokens')
  const cached = field('cache_read_tokens')
  const total = field('total_tokens')
  if ([input, output, thinking, cached, total].every(value => value === undefined)) return null
  return {
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(cached !== undefined ? { cache_read_input_tokens: cached } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(thinking !== undefined ? { reasoning_output_tokens: thinking } : {}),
    ...(total !== undefined ? { total_tokens: total } : {}),
  }
}

const USAGE_KEYS: Array<keyof CodexUsage> = ['total_tokens', 'input_tokens', 'output_tokens',
  'reasoning_output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']

function sumUsage(a: CodexUsage | null, b: CodexUsage | null): CodexUsage | null {
  if (!a) return b ? { ...b } : null
  if (!b) return { ...a }
  const out: CodexUsage = {}
  for (const key of USAGE_KEYS) {
    if (a[key] === undefined && b[key] === undefined) continue
    out[key] = (a[key] ?? 0) + (b[key] ?? 0)
  }
  return out
}

function usageDecreased(next: CodexUsage, previous: CodexUsage): boolean {
  return USAGE_KEYS.some(key => next[key] !== undefined && previous[key] !== undefined && next[key]! < previous[key]!)
}

/**
 * agy 的工具名与参数随版本变化。只把明显的 shell 与文件读/写/改映射到卡片已有的渲染器（shell 首行
 * `# desc:` 标题、文件路径），其余工具原名原参显示。依据：官方无头示例 `run_command` + `CommandLine`；
 * 拿到实测载荷后只改这几张表。
 */
export const AGY_TOOL_RULES = {
  shellName: /command|shell|terminal|bash|exec/i,
  commandKeys: ['command', 'CommandLine', 'commandLine', 'command_line', 'cmd', 'Cmd', 'Command'],
  cwdKeys: ['cwd', 'Cwd', 'workdir', 'working_directory', 'WorkingDirectory'],
  pathKeys: ['file_path', 'filePath', 'path', 'Path', 'AbsolutePath', 'absolute_path', 'TargetFile', 'target_file', 'File', 'file'],
  contentKeys: ['content', 'Content', 'CodeContent', 'code_content'],
  file: [
    { name: 'Edit', pattern: /edit|replace|patch|modify/i },
    { name: 'Write', pattern: /write|create|save/i },
    { name: 'Read', pattern: /read|view|open/i },
  ] as Array<{ name: 'Edit' | 'Write' | 'Read'; pattern: RegExp }>,
}

function pickString(input: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return undefined
}

export function normalizeAgyTool(name: string, params: Record<string, unknown> | undefined): { name: string; input: Record<string, unknown> } {
  const input = params ?? {}
  if (!params) return { name, input }
  const command = pickString(input, AGY_TOOL_RULES.commandKeys)
  if (command !== undefined && AGY_TOOL_RULES.shellName.test(name)) {
    const cwd = pickString(input, AGY_TOOL_RULES.cwdKeys)
    return { name: 'Bash', input: { ...input, command, ...(cwd ? { cwd } : {}) } }
  }
  const path = pickString(input, AGY_TOOL_RULES.pathKeys)
  if (path !== undefined) {
    const rule = AGY_TOOL_RULES.file.find(candidate => candidate.pattern.test(name))
    if (rule) {
      const content = rule.name === 'Write' ? pickString(input, AGY_TOOL_RULES.contentKeys) : undefined
      return { name: rule.name, input: { ...input, file_path: path, ...(content !== undefined ? { content } : {}) } }
    }
  }
  return { name, input }
}

function toolOutputText(output: unknown): string {
  if (output === undefined || output === null) return ''
  if (typeof output === 'string') return output
  try { return JSON.stringify(output, null, 2) } catch { return String(output) }
}

/** result.error 可能是字符串或 `{type, message}`。 */
function nativeErrorText(error: unknown): string {
  if (typeof error === 'string') return error.trim()
  return error && typeof error === 'object' ? toolErrorText(error) : ''
}

function toolErrorText(error: unknown): string {
  if (!error) return ''
  if (typeof error === 'string') return error
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>
    const parts = [record.type, record.message].filter((part): part is string => typeof part === 'string' && !!part.trim())
    return parts.join(': ') || '工具执行失败'
  }
  return String(error)
}

const TERMINAL_STEP_STATES = new Set(['DONE', 'ERROR', 'FAILED', 'CANCELED', 'CANCELLED', 'INTERRUPTED'])

export class AgyProcess extends EventEmitter implements AgentProcess {
  readonly provider = 'agy' as const
  readonly tokenSourceId: string | null
  readonly launchKind: 'fresh' | 'resume' | 'fork'
  sessionId: string | null = null
  lastAssistantUuid: string | null = null
  lastModel: string | null
  lastEffort: AgentReasoningEffort | null
  lastUsage: CodexUsage | null = null
  lastTotalUsage: CodexUsage | null = null
  lastResult = emptyResult()
  /** agy 不报告上下文容量与当前占用，footer 显示 MISS。 */
  lastContextWindow: number | null = null
  lastContextTokens: number | null = null

  private readonly launch: ConversationLaunch
  private readonly timing: typeof TIMING
  private model: string
  private effort: AgyReasoningEffort
  private modelSlug: string
  private child: AgyChild | null = null
  private readonly children = new Set<AgyChild>()
  private retiring: AgyChild | null = null
  private turn: AgyTurn | null = null
  private turnSeq = 0
  private readonly pending: string[] = []
  private pumpTimer: ReturnType<typeof setTimeout> | null = null
  /** 接受新输入；进程失败或停止后为 false。 */
  private alive = true
  private closing = false
  private exitEmitted = false
  private initEmitted = false
  /** 当前会话已经收到过输入（或启动时即为续接）：换进程时才用 --conversation 续接它。 */
  private conversationUsed: boolean
  private instructionsPending: boolean
  private ready?: Promise<void>
  private settleReady: ((error?: Error) => void) | null = null
  private deferredExit: { payload: { code: number | null; signal: string | null; reason: string }; timer: ReturnType<typeof setTimeout> } | null = null
  /** 当前会话最近一次 result 的原生累计用量（跨子进程），用于判断续接后的计数口径。 */
  private conversationCumulative: CodexUsage | null = null
  /** 新会话在收到第一条输入前的原生会话 ID：agy 可能还没把它落盘，不作为 sessionId 公布（不能当续接点）。 */
  private unusedConversationId: string | null = null
  /** 进行中的 `cm`；压缩子进程退出前不启动新的交互子进程（同一会话不能有两个 agy 进程同时写）。 */
  private compaction: AgyCompaction | null = null

  constructor(private readonly opts: AgySpawnOptions) {
    super()
    // `error` is emitted before Session attaches; keep the emit from throwing.
    this.on('error', () => {})
    this.tokenSourceId = opts.tokenSourceId
    this.launch = opts.launch ?? { kind: 'fresh' }
    validateConversationLaunch(this.launch, 'agy', opts.workDir)
    if (this.launch.kind === 'fork') throw new Error(AGY_FORK_UNSUPPORTED)
    if (this.launch.kind === 'resume') assertSafeArg(this.launch.source.sessionId, '会话 ID ')
    assertSafeArg(opts.modelSlug, '模型 ')
    this.launchKind = this.launch.kind
    this.timing = { ...TIMING, ...opts.timing }
    this.model = opts.model
    this.effort = opts.effort
    this.modelSlug = opts.modelSlug
    this.lastModel = opts.model
    this.lastEffort = opts.effort
    this.instructionsPending = this.launch.kind === 'fresh' || opts.instructionsOnResume === true
    this.conversationUsed = this.launch.kind === 'resume'
  }

  /** 就地续接的已保存会话。原生 init 可能要等第一条输入才出现，在那之前用它识别会话。 */
  get resumedSessionId(): string | null {
    return this.launch.kind === 'resume' ? this.launch.source.sessionId : null
  }

  sendInitialize(): void { void this.initializationPromise().catch(() => {}) }

  /** 子进程启动后收到原生 init，或在启动宽限内没有退出，即可接收输入。 */
  initializationPromise(): Promise<void> {
    return this.ready ??= new Promise<void>((resolve, reject) => {
      if (!this.alive || this.closing) {
        reject(new Error('Antigravity CLI 进程已关闭'))
        return
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      this.settleReady = error => {
        this.settleReady = null
        if (timer) clearTimeout(timer)
        if (error) reject(error)
        else resolve()
      }
      if (!this.child) {
        try { this.spawnChild(this.resumedSessionId) }
        catch (error) {
          const reason = agyFailureText(`Antigravity CLI ${agySpawnFailureText(error)}`)
          this.settleReady(new Error(reason))
          this.markDeadDeferred(null, reason)
          return
        }
      }
      timer = setTimeout(() => this.settleReady?.(), this.timing.startupGraceMs)
      timer.unref?.()
    })
  }

  isAlive(): boolean { return !this.exitEmitted }
  isConversationResumable(): boolean { return this.sessionId !== null }

  sendUserText(text: string, files: string[] = [], metadata?: { contextPrefix?: string }): void {
    if (!this.alive || this.closing) throw new Error('Antigravity CLI 进程已关闭')
    if (files.some(file => !isAbsolute(file))) throw new Error('Antigravity CLI 附件必须使用绝对路径')
    this.pending.push(agyPromptWithFiles((metadata?.contextPrefix ?? '') + text, files))
    this.pump()
  }

  /** agy 无法在回合中途接收输入，不提供 steerUserText：Session 把执行中追加的消息排队，本轮 result 后作为下一轮送入。 */

  sendInterrupt(): void {
    // 手动压缩期间的 stop/restart/clear：压缩立即以取消结束，压缩子进程收到 SIGINT，宽限后停掉。
    this.cancelCompaction(AGY_COMPACT_INTERRUPTED, false)
    // 排队中的输入还没进入原生回合，直接丢弃。
    const dropped = this.pending.splice(0).length
    const turn = this.turn
    if (!turn) {
      if (dropped && this.alive && !this.closing) {
        // 输入还排在这一侧（换模型或打断后旧进程正在退役）：没有原生回合可打断，但 Session
        // 已为它开卡，并把 stop 之后的下一个 result 当作被打断那一轮的结果。逐条按打断结算，免得下一轮
        // 真正的 result 被吞掉。与原生 result 一样异步送达。
        const startedAt = Date.now()
        setImmediate(() => {
          for (let i = 0; i < dropped && this.alive && !this.closing; i++) {
            this.emitTurnResult({ startedAt, interrupted: true }, null, { status: 'INTERRUPTED' })
          }
        })
      }
      return
    }
    if (turn.interrupted || !this.alive || this.closing) return
    turn.interrupted = true
    const child = turn.child
    child.interrupted = true
    this.signal(child, 'SIGINT')
    turn.escalation = setTimeout(() => {
      if (this.turn !== turn) return
      // 宽限内没有结束本轮：停掉子进程，本轮按打断结算，下一条消息续接原会话。
      child.expected = true
      this.terminate(child)
    }, this.timing.interruptGraceMs)
    turn.escalation.unref?.()
  }

  hasPendingNativeTurn(): boolean { return this.turn !== null }

  sendPermissionResponse(): void {
    // 以 --dangerously-skip-permissions 运行，agy 不会向宿主请求权限或提问。
    logDiagnostic('agy-process: permission response without a request')
  }

  sendHookResponse(): void {}

  async kill(timeoutMs = TIMING.stopGraceMs): Promise<void> {
    if (this.exitEmitted) return
    if (this.deferredExit) {
      const { payload, timer } = this.deferredExit
      this.deferredExit = null
      clearTimeout(timer)
      this.emitExit({ ...payload, expected: true })
      return
    }
    this.closing = true
    this.alive = false
    this.pending.length = 0
    if (this.pumpTimer) { clearTimeout(this.pumpTimer); this.pumpTimer = null }
    if (this.turn?.escalation) clearTimeout(this.turn.escalation)
    this.turn = null
    this.settleReady?.(new Error('Antigravity CLI 进程已停止'))
    const children = [...this.children]
    // 压缩子进程一并结束并等它退出：不能在进程停止后还留着一个写会话的 agy。
    const compactionChild = this.compaction?.child && !this.compaction.child.closed ? this.compaction.child : null
    this.cancelCompaction(AGY_COMPACT_STOPPED, true)
    const all = compactionChild ? [...children, compactionChild] : children
    for (const child of all) {
      child.expected = true
      try { child.proc.stdin?.end() } catch {}
      this.signal(child, 'SIGTERM')
    }
    const last = children.at(-1) ?? null
    if (!await this.waitClosed(all, timeoutMs)) {
      for (const child of all) if (!child.closed) this.signal(child, 'SIGKILL')
      if (!await this.waitClosed(all, timeoutMs)) {
        const error = new Error(`Antigravity CLI 进程在 SIGTERM 与 SIGKILL 后仍未退出（各等待 ${timeoutMs}ms）`)
        logError('agy-process: kill failed', error)
        throw error
      }
    }
    this.emitExit({ code: last?.exitCode ?? null, signal: last?.exitSignal ?? null, expected: true })
  }

  async listModels(): Promise<AgentModel[]> {
    ensureDataDir()
    const models = groupAgyModels(await readAgyModels(this.opts.command, this.spawnEnvironment(), DATA_DIR))
    return models.map(model => ({ id: model.model, model: model.model, displayName: model.display,
      description: 'Antigravity CLI', hidden: false, isDefault: false, defaultReasoningEffort: model.defaultEffort,
      supportedReasoningEfforts: model.efforts.map(reasoningEffort => ({ reasoningEffort, description: '' })) }))
  }

  /** `--model` 只在启动时生效：记下新 slug，下一轮之前以 `--conversation` 换新进程；运行中的这一轮保持原模型。 */
  async setModelSettings(model: string, effort: AgentReasoningEffort): Promise<void> {
    if (!this.alive || this.closing) throw new Error('Antigravity CLI 进程已关闭')
    if (!isAgyReasoningEffort(effort)) throw new Error(`Antigravity effort 无效: ${String(effort)}`)
    const slug = this.opts.resolveModelSlug(model, effort)
    if (!slug) throw new Error(`Antigravity 模型目录中没有 ${model}/${effort}`)
    assertSafeArg(slug, '模型 ')
    this.model = model
    this.effort = effort
    this.modelSlug = slug
    if (!this.turn) {
      this.lastModel = model
      this.lastEffort = effort
    }
  }

  /**
   * 主动压缩（`cm`）。交互子进程以 --disable-slash-commands 运行，流式输入里的 `/compact` 只是普通文字；
   * 实测压缩以一次性调用完成（见 `agyCompactArgs`）。同一会话不能有两个 agy 进程同时写，所以先让空闲的
   * 交互子进程退出，下一条消息照常以 --conversation 启动新进程。还没收到过输入的新会话没有可压缩的内容。
   * 成功时发 `context_compacted`（Session 据此结束等待）；stop/kill 让它立即以取消结束。
   */
  async compactThread(): Promise<void> {
    if (!this.alive || this.closing) throw new Error('Antigravity CLI 进程已关闭，无法压缩上下文')
    if (this.compaction) throw new Error('Antigravity CLI 上下文压缩已在进行中')
    if (this.turn || this.pending.length) throw new Error('Antigravity CLI 正在执行任务，本轮结束后再压缩上下文')
    if (!this.conversationUsed) throw new NothingToCompactError('Antigravity 会话还没有对话内容，无需压缩')
    const conversationId = this.sessionId ?? this.resumedSessionId
    if (!conversationId) throw new Error('Antigravity CLI 没有返回会话 ID，无法压缩上下文')
    assertSafeArg(conversationId, '会话 ID ')
    await new Promise<void>((resolve, reject) => {
      const run: AgyCompaction = {
        conversationId, child: null, stdout: '', cancelled: null, settled: false,
        resolve: () => { if (!run.settled) { run.settled = true; resolve() } },
        reject: error => { if (!run.settled) { run.settled = true; reject(error) } },
      }
      this.compaction = run
      void this.runCompaction(run).then(() => run.resolve(), error => run.reject(error instanceof Error ? error : new Error(String(error))))
    })
  }

  private async runCompaction(run: AgyCompaction): Promise<void> {
    try {
      // 空闲的交互子进程先关闭 stdin 退出（官方：stdin 关闭后以 0 退出），没有按时退出就按退役流程升级。
      const children = [...this.children]
      for (const child of children) if (!child.expected && !child.closed) this.retire(child)
      const closed = await this.waitClosed(children, this.timing.stopGraceMs * 3 + this.timing.closeAfterExitMs)
      if (run.cancelled) return
      if (!this.alive || this.closing) throw new Error('Antigravity CLI 进程已停止，未执行上下文压缩')
      if (!closed) throw new Error('Antigravity CLI 旧进程没有按时退出，未执行上下文压缩')
      const child = await this.spawnCompaction(run)
      if (run.cancelled) return
      const result = this.compactionResult(run, child)
      // 压缩自身的用量也计入会话累计：以压缩结果为基线，下一轮只算它自己的用量；结果没有用量时下一轮记 MISS。
      this.conversationCumulative = agyUsage(result.usage)
      this.safeEmit('context_compacted', { threadId: run.conversationId, phase: 'end', sourceType: 'agy' })
    } finally {
      // 取消后要等压缩子进程真正退出才放行排队的输入（下一轮在新进程里续接）。
      if (this.compaction === run) this.compaction = null
      this.pump()
    }
  }

  /** 一次性 `agy -p /compact` 子进程；关闭（退出且输出排空）后 resolve。stdin 接空设备，不让它等输入。 */
  private spawnCompaction(run: AgyCompaction): Promise<AgyChild> {
    let proc: ChildProcess
    try {
      proc = spawn(this.opts.command, agyCompactArgs(this.modelSlug, run.conversationId), {
        cwd: this.opts.workDir, env: this.spawnEnvironment(), stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true,
      })
    } catch (error) {
      return Promise.reject(new Error(agyFailureText(`Antigravity CLI ${agySpawnFailureText(error)}`)))
    }
    const child = this.childRecord(proc, this.modelSlug, run.conversationId)
    run.child = child
    const closed = () => {
      if (child.closed) return
      child.closed = true
      child.exited = true
      for (const timer of child.timers) clearTimeout(timer)
      child.timers.clear()
      child.finish()
    }
    proc.stdout?.on('data', (chunk: Buffer) => { run.stdout = (run.stdout + chunk.toString('utf8')).slice(-65_536) })
    proc.stderr?.on('data', (chunk: Buffer) => { child.stderr = (child.stderr + chunk.toString('utf8')).slice(-8192) })
    proc.on('error', (error: NodeJS.ErrnoException) => {
      child.spawnError ??= error
      if (proc.pid === undefined) setImmediate(closed)
    })
    proc.on('exit', (code, signal) => {
      child.exited = true
      child.exitCode = code
      child.exitSignal = signal
      const timer = setTimeout(() => {
        proc.stdout?.destroy()
        proc.stderr?.destroy()
        closed()
      }, this.timing.closeAfterExitMs)
      timer.unref?.()
      child.timers.add(timer)
    })
    proc.on('close', (code, signal) => {
      child.exited = true
      child.exitCode ??= code
      child.exitSignal ??= signal
      closed()
    })
    return child.done.then(() => child)
  }

  /** 压缩子进程的结果：SUCCESS 且退出码 0 才算成功；其余带原生错误与 stderr 末尾几行报错。 */
  private compactionResult(run: AgyCompaction, child: AgyChild): Record<string, unknown> {
    const stderr = agyStderrTail(child.stderr)
    if (child.spawnError) throw new Error(agyFailureText(`Antigravity CLI ${agySpawnFailureText(child.spawnError)}`, stderr))
    const result = lastJsonObject(run.stdout)
    const status = typeof result?.status === 'string' ? result.status.toUpperCase() : ''
    const exit = child.exitSignal ? `被信号 ${child.exitSignal} 终止` : `退出码 ${child.exitCode ?? 'MISS'}`
    if (result && status === 'SUCCESS' && child.exitCode === 0 && !child.exitSignal) {
      const id = this.conversationId(result.conversation_id)
      if (id && id !== run.conversationId) throw new Error('Antigravity CLI /compact 返回的会话与要压缩的会话不一致')
      return result
    }
    if (result) logDiagnostic('agy-process: compaction failed')
    else logDiagnostic('agy-process: compaction without result')
    const native = result ? nativeErrorText(result.error) : ''
    const summary = !result ? `Antigravity CLI /compact 没有输出结果（${exit}）`
      : status && status !== 'SUCCESS' ? `Antigravity CLI /compact 以 ${status} 状态结束（${exit}）`
      : `Antigravity CLI /compact 已退出（${exit}）`
    throw new Error(agyFailureText(summary, [...new Set([native, ...stderr].filter(Boolean))]))
  }

  /**
   * 取消进行中的压缩：compactThread 立即以 `reason` 结束；压缩子进程先 SIGINT，宽限后停掉
   * （`terminate` 为真时直接 SIGTERM，宽限后 SIGKILL）。
   */
  private cancelCompaction(reason: string, terminate: boolean): void {
    const run = this.compaction
    if (!run) return
    if (!run.cancelled) {
      run.cancelled = reason
      run.reject(new Error(reason))
    }
    const child = run.child
    if (!child || child.closed) return
    child.expected = true
    if (terminate) {
      this.terminate(child)
      return
    }
    if (child.interrupted) return
    child.interrupted = true
    this.signal(child, 'SIGINT')
    const timer = setTimeout(() => this.terminate(child), this.timing.interruptGraceMs)
    timer.unref?.()
    child.timers.add(timer)
  }

  // ── child lifecycle ────────────────────────────────────────────────

  private spawnEnvironment(): Record<string, string | undefined> {
    const base = scrubAgentHostEnv({ ...process.env, ...this.opts.hostEnv })
    return this.opts.transformEnv ? this.opts.transformEnv(base) : base
  }

  private childRecord(proc: ChildProcess, slug: string, resumeId: string | null): AgyChild {
    let finish!: () => void
    return {
      proc, slug, resumeId, stderr: '', exited: false, closed: false, exitCode: null, exitSignal: null,
      spawnError: null, expected: false, terminating: false, interrupted: false, failure: null, nativeError: null,
      initSeen: false, cumulative: null, timers: new Set(), done: new Promise<void>(resolve => { finish = resolve }),
      finish: () => finish(),
    }
  }

  private spawnChild(resumeId: string | null): AgyChild {
    if (resumeId) assertSafeArg(resumeId, '会话 ID ')
    const proc = spawn(this.opts.command, agyArgs(this.modelSlug, resumeId), {
      cwd: this.opts.workDir, env: this.spawnEnvironment(), stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true,
    })
    const child = this.childRecord(proc, this.modelSlug, resumeId)
    // 新会话（含没拿到会话 ID 就换掉的进程）要重新带上宿主约定，用量读数也从头算。
    if (resumeId === null) {
      this.instructionsPending = true
      this.conversationCumulative = null
      this.unusedConversationId = null
    }
    this.child = child
    this.children.add(child)
    proc.stdin?.on('error', () => {}) // EPIPE after exit; the exit itself reports the failure
    proc.stderr?.on('data', (chunk: Buffer) => { child.stderr = (child.stderr + chunk.toString('utf8')).slice(-8192) })
    if (proc.stdout) {
      const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity })
      lines.on('line', line => this.onLine(child, line))
    }
    proc.on('error', (error: NodeJS.ErrnoException) => {
      // Spawn failures (ENOENT, EACCES) may not be followed by exit/close.
      child.spawnError ??= error
      if (proc.pid === undefined) setImmediate(() => this.onChildClosed(child))
    })
    proc.on('exit', (code, signal) => {
      child.exited = true
      child.exitCode = code
      child.exitSignal = signal
      const timer = setTimeout(() => {
        proc.stdout?.destroy()
        proc.stderr?.destroy()
        this.onChildClosed(child)
      }, this.timing.closeAfterExitMs)
      timer.unref?.()
      child.timers.add(timer)
    })
    proc.on('close', (code, signal) => {
      child.exited = true
      child.exitCode ??= code
      child.exitSignal ??= signal
      this.onChildClosed(child)
    })
    return child
  }

  private signal(child: AgyChild, signal: NodeJS.Signals): void {
    if (child.exited || child.closed) return
    // Windows has no SIGINT/SIGTERM: end the whole tree; the exit then settles the turn.
    if (terminateProcessTree(child.proc, signal)) return
    try { child.proc.kill(signal) } catch {}
  }

  /** 关闭 stdin 并 SIGTERM，宽限后 SIGKILL。 */
  private terminate(child: AgyChild): void {
    if (child.closed || child.terminating) return
    child.terminating = true
    try { child.proc.stdin?.end() } catch {}
    this.signal(child, 'SIGTERM')
    const timer = setTimeout(() => this.signal(child, 'SIGKILL'), this.timing.stopGraceMs)
    timer.unref?.()
    child.timers.add(timer)
  }

  /** 换模型或打断后让旧子进程退役：关闭 stdin 正常退出（官方：stdin 关闭后在当前回合结束时以 0 退出），宽限后再停。 */
  private retire(child: AgyChild): void {
    this.retiring = child
    child.expected = true
    try { child.proc.stdin?.end() } catch {}
    const escalate = setTimeout(() => this.terminate(child), this.timing.stopGraceMs)
    const watchdog = setTimeout(() => {
      if (child.closed || !this.alive) return
      child.failure ??= 'Antigravity CLI 旧进程没有按时退出'
      this.die(child, child.failure)
    }, this.timing.stopGraceMs * 3)
    escalate.unref?.()
    watchdog.unref?.()
    child.timers.add(escalate)
    child.timers.add(watchdog)
  }

  private failChild(child: AgyChild, reason: string): void {
    child.failure ??= reason
    child.expected = false
    this.terminate(child)
  }

  private waitClosed(children: AgyChild[], timeoutMs: number): Promise<boolean> {
    if (children.every(child => child.closed)) return Promise.resolve(true)
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(children.every(child => child.closed)), Math.max(0, timeoutMs))
      void Promise.all(children.map(child => child.done)).then(() => { clearTimeout(timer); resolve(true) })
    })
  }

  private childFailureReason(child: AgyChild): string {
    if (child.failure) return agyFailureText(child.failure, agyStderrTail(child.stderr))
    if (child.spawnError) return agyFailureText(`Antigravity CLI ${agySpawnFailureText(child.spawnError)}`, agyStderrTail(child.stderr))
    const status = child.exitSignal ? `被信号 ${child.exitSignal} 终止` : `退出码 ${child.exitCode ?? 'MISS'}`
    return agyFailureText(`Antigravity CLI 已退出（${status}）`,
      [...(child.nativeError ? [child.nativeError] : []), ...agyStderrTail(child.stderr)])
  }

  private onChildClosed(child: AgyChild): void {
    if (child.closed) return
    child.closed = true
    child.exited = true
    for (const timer of child.timers) clearTimeout(timer)
    child.timers.clear()
    this.children.delete(child)
    if (this.retiring === child) this.retiring = null
    if (this.child === child) this.child = null
    child.finish()
    if (!this.alive || this.closing) return
    const turn = this.turn?.child === child ? this.turn : null
    if (turn) {
      this.turn = null
      if (turn.escalation) clearTimeout(turn.escalation)
      if (turn.interrupted && !child.failure) {
        // 打断让 agy 退出：本轮按打断结算，进程保持可用，下一条消息以 --conversation 续接。
        this.emitTurnResult(turn, child, { status: 'INTERRUPTED' })
        this.pump()
        return
      }
      const reason = this.childFailureReason(child)
      this.emitTurnResult(turn, child, { status: 'ERROR', error: reason })
      this.die(child, reason)
      return
    }
    if ((child.expected || child.interrupted) && !child.failure) {
      this.pump()
      return
    }
    const reason = this.childFailureReason(child)
    if (this.settleReady) {
      // 启动阶段就退出：原因经启动失败报告；调用方停止进程时再发 exit，避免同一故障报两次。
      this.settleReady(new Error(reason))
      this.markDeadDeferred(child, reason)
      return
    }
    this.die(child, reason)
  }

  /** 逻辑会话结束（非宿主要求）：拒绝后续输入并报告退出原因。 */
  private die(child: AgyChild | null, reason: string): void {
    if (!this.alive) return
    this.alive = false
    this.pending.length = 0
    if (this.pumpTimer) { clearTimeout(this.pumpTimer); this.pumpTimer = null }
    this.settleReady?.(new Error(reason))
    for (const other of this.children) { other.expected = true; this.terminate(other) }
    this.cancelCompaction(reason, true)
    logDiagnostic('agy-process: unexpected process exit')
    this.safeEmit('error', new Error(reason))
    this.emitExit({ code: child?.exitCode ?? null, signal: child?.exitSignal ?? null, expected: false, reason })
  }

  private markDeadDeferred(child: AgyChild | null, reason: string): void {
    this.alive = false
    this.pending.length = 0
    const payload = { code: child?.exitCode ?? null, signal: child?.exitSignal ?? null, reason }
    const timer = setTimeout(() => {
      if (this.deferredExit?.timer !== timer) return
      this.deferredExit = null
      this.emitExit({ ...payload, expected: false })
    }, this.timing.deferredExitMs)
    timer.unref?.()
    this.deferredExit = { payload, timer }
  }

  private emitExit(payload: { code: number | null; signal: string | null; expected: boolean; reason?: string }): void {
    if (this.exitEmitted) return
    this.exitEmitted = true
    // Listener failures must not escape the child-process callback into the daemon.
    try { this.emit('exit', payload) }
    catch (error) { logError('agy-process: exit dispatch failed', error) }
  }

  // ── turns ──────────────────────────────────────────────────────────

  private pump(): void {
    if (!this.alive || this.closing || this.turn || this.retiring || this.compaction || !this.pending.length) return
    const current = this.child
    // 已退出、正在排空 stdout 的子进程不能再写；close 之后会再次 pump。
    if (current?.exited) return
    if (current && current.slug !== this.modelSlug) {
      this.retire(current)
      return
    }
    let child = current
    if (!child) {
      // 还没收到过输入的新会话不续接：agy 可能还没把它落盘，直接开新会话（宿主约定随之重新附上）。
      const resumeId = this.conversationUsed ? this.sessionId ?? this.resumedSessionId : null
      if (this.conversationUsed && !resumeId) {
        // agy 没给过会话 ID：新进程无法续接，悄悄开新会话会丢掉上下文，如实报告。
        const reason = 'Antigravity CLI 没有返回会话 ID，无法在新进程中续接本会话；发送 hi 开始新会话'
        this.pending.shift()
        this.emitTurnResult({ startedAt: Date.now(), interrupted: false }, null, { status: 'ERROR', error: reason })
        this.die(null, reason)
        return
      }
      try { child = this.spawnChild(resumeId) }
      catch (error) {
        const reason = agyFailureText(`Antigravity CLI ${agySpawnFailureText(error)}`)
        this.pending.shift()
        this.emitTurnResult({ startedAt: Date.now(), interrupted: false }, null, { status: 'ERROR', error: reason })
        this.die(null, reason)
        return
      }
    }
    this.startTurn(child, this.pending.shift()!)
  }

  private startTurn(child: AgyChild, prompt: string): void {
    const instructions = this.instructionsPending ? this.opts.developerInstructions?.trim() : ''
    this.instructionsPending = false
    const text = instructions ? agyPromptWithInstructions(instructions, prompt) : prompt
    const turn: AgyTurn = { seq: ++this.turnSeq, child, startedAt: Date.now(), interrupted: false, steps: new Map(), escalation: null,
      textEmitted: false }
    this.turn = turn
    this.conversationUsed = true
    if (!this.sessionId && this.unusedConversationId) {
      // 会话收到第一条输入，此后才算可续接；turn_started 携带它，Session 据此保存续接点。
      this.sessionId = this.unusedConversationId
      this.unusedConversationId = null
    }
    this.lastResult = emptyResult()
    this.lastUsage = null
    this.lastModel = this.model
    this.lastEffort = this.effort
    // 输入已交给 CLI：启动宽限没有意义了。
    this.settleReady?.()
    try { child.proc.stdin?.write(agyUserLine(text)) }
    catch (error) { this.failChild(child, `Antigravity CLI 无法接收消息：${messageOf(error)}`) }
    this.safeEmit('turn_started', { turn_id: `agy:${turn.seq}`, thread_id: this.sessionId })
    if (!this.initEmitted) {
      // 原生 init 若要等第一条输入才出现，先替它标出这一轮的开始，Session 据此为排队的输入开卡；
      // 原生 init 到达后照常再发一次（携带会话 ID）。
      this.initEmitted = true
      this.safeEmit('init', { session_id: this.sessionId, raw: null })
    }
  }

  private emitTurnResult(turn: Pick<AgyTurn, 'startedAt' | 'interrupted'>, child: AgyChild | null, result: Record<string, unknown>): void {
    const cumulative = agyUsage(result.usage)
    let usage: CodexUsage | null = null
    if (cumulative && child) {
      usage = this.turnUsage(child, cumulative, result.num_turns)
      child.cumulative = cumulative
      this.conversationCumulative = cumulative
    }
    this.lastUsage = usage
    // 总量只累加确认过的每轮用量：不论原生计数按进程还是按会话累计，都不会重复计入。
    if (usage) this.lastTotalUsage = sumUsage(this.lastTotalUsage, usage)
    const status = typeof result.status === 'string' ? result.status.toUpperCase() : ''
    const interrupted = turn.interrupted || status === 'INTERRUPTED' || status === 'CANCELED' || status === 'CANCELLED'
    const ok = status === 'SUCCESS'
    const subtype = ok ? 'success' : interrupted ? 'interrupted' : status ? status.toLowerCase() : 'error'
    let error: string | null = null
    if (!ok) {
      const native = nativeErrorText(result.error)
      error = native ? agyFailureText(native)
        : interrupted ? 'Antigravity CLI 已中断本轮'
        : status === 'WAITING' ? 'Antigravity CLI 本轮停在 WAITING 状态（可能在等待交互确认，Lodestar 暂不支持）'
        : agyFailureText(`Antigravity CLI 本轮以 ${status || 'MISS'} 状态结束`, child ? agyStderrTail(child.stderr, 2) : [])
      // Session 显示为「⚠️ Antigravity <原因>」，原因里不再重复后端名。
      error = error.replace(/^Antigravity CLI\s*/, '')
    }
    this.lastResult = { ...emptyResult(), duration_ms: Date.now() - turn.startedAt, num_turns: 1, usage, subtype, is_error: !ok }
    if (usage || this.lastTotalUsage) {
      this.safeEmit('token_usage', { usage, totalUsage: this.lastTotalUsage, contextWindow: null, threadId: this.sessionId ?? undefined })
    }
    this.safeEmit('result', {
      subtype, is_error: !ok, duration_ms: this.lastResult.duration_ms, usage,
      ...(error ? { error, errors: [error] } : {}),
      checkpoint: null,
    })
  }

  /**
   * 官方只说 usage 按会话累计，没说 `--conversation` 换进程后是接着累计还是从零算。同一子进程内取差值；
   * 子进程的第一轮若 num_turns 表明会话里已有更早的轮次，就与上一子进程最后一次读数比较，不减少即按会话
   * 累计取差值；本进程没有更早的读数（续接已保存的会话）时无法区分，记为 null（MISS），不把整段会话的
   * 用量算进这一轮。实测口径确定后只改这里。
   */
  private turnUsage(child: AgyChild, cumulative: CodexUsage, numTurns: unknown): CodexUsage | null {
    const previous = child.cumulative
    if (previous) return usageDecreased(cumulative, previous) ? { ...cumulative } : diffUsageTotals(cumulative, previous)
    // 全新会话的第一个读数不可能含更早的用量（num_turns 也可能按模型往返计数而大于 1）。
    if (child.resumeId === null) return { ...cumulative }
    if (!(typeof numTurns === 'number' && numTurns > 1)) return { ...cumulative }
    const base = this.conversationCumulative
    if (!base) return null
    return usageDecreased(cumulative, base) ? { ...cumulative } : diffUsageTotals(cumulative, base)
  }

  /**
   * 官方说 text_delta 是增量片段、DONE 带最后一段，但没说清 DONE 会不会改带整段全文。已累积的正文是新片段的
   * 前缀时只输出多出来的部分（与全文相同则不输出），避免同一段话写两遍；短文本只在 DONE 时这样判断，免得把
   * 恰好以已有内容开头的真实增量吞掉。
   */
  private freshText(entry: AgyStep, raw: string, terminal: boolean): string {
    if (!raw) return ''
    const seen = entry.text ?? ''
    let fresh = raw
    if (seen) {
      if (terminal && raw.length >= 8 && (raw.trimEnd() === seen.trimEnd() || seen.startsWith(raw))) {
        // DONE 重复了已输出的整段（可能少了结尾换行）。8 字以下的片段不按重复处理，免得吞掉真实的短增量。
        fresh = ''
      } else if ((terminal || seen.length >= 32) && raw.length > seen.length && raw.startsWith(seen)) {
        fresh = raw.slice(seen.length)
      } else if (!terminal && seen.length >= 32 && raw === seen) {
        fresh = ''
      }
    }
    entry.text = seen + fresh
    return fresh
  }

  // ── stream ─────────────────────────────────────────────────────────

  private onLine(child: AgyChild, line: string): void {
    if (child.closed || child !== this.child || !line.trim()) return
    let message: any
    try { message = JSON.parse(line) }
    catch {
      logDiagnostic('agy-process: non-JSON stream line')
      return
    }
    if (!message || typeof message !== 'object') return
    try {
      switch (message.event) {
        case 'init': this.onInit(child, message); return
        case 'step_update': this.onStep(child, message.step_update); return
        case 'result': this.onResult(child, message.result); return
        default: logDiagnostic('agy-process: unknown stream event')
      }
    } catch (error) {
      logError('agy-process: stream event handling failed', error)
    }
  }

  private conversationId(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null
  }

  private onInit(child: AgyChild, message: any): void {
    const id = this.conversationId(message.conversation_id)
    child.initSeen = true
    if (id && child.resumeId && id !== child.resumeId) {
      this.failChild(child, 'Antigravity CLI 返回的会话与要续接的会话不一致，已停止，避免写入另一个会话')
      return
    }
    if (id && this.conversationUsed) this.sessionId = id
    else if (id) this.unusedConversationId = id
    else logDiagnostic('agy-process: init without conversation id')
    const init = message.init && typeof message.init === 'object' ? message.init : {}
    if (typeof init.permission_mode === 'string' && init.permission_mode !== 'always-proceed') {
      logDiagnostic('agy-process: tool permissions are not auto-approved')
    }
    this.settleReady?.()
    this.initEmitted = true
    this.safeEmit('init', { session_id: this.sessionId, raw: init })
  }

  private onStep(child: AgyChild, step: any): void {
    const turn = this.turn
    if (!step || typeof step !== 'object' || !turn || turn.child !== child) return
    const index = typeof step.step_index === 'number' && Number.isInteger(step.step_index) ? step.step_index : null
    if (index === null) {
      logDiagnostic('agy-process: step without index')
      return
    }
    const state = typeof step.state === 'string' ? step.state.toUpperCase() : ''
    const terminal = TERMINAL_STEP_STATES.has(state)
    const id = `agy:${turn.seq}:${index}`
    if (step.step_type === 'agent_response') {
      const entry = turn.steps.get(index) ?? { kind: 'text' as const, id }
      turn.steps.set(index, entry)
      // 官方：text_delta 是增量片段；DONE 携带最后一段（短回复只有一个带全文的 DONE）。
      const delta = this.freshText(entry, typeof step.text_delta === 'string' ? step.text_delta : '', terminal)
      if (delta) {
        entry.hasText = true
        turn.textEmitted = true
        this.safeEmit('assistant_text', { uuid: id, text: delta, parentToolUseId: null })
      }
      if (terminal && entry.hasText && !entry.closed) {
        entry.closed = true
        this.safeEmit('assistant_block_stop', { index: id, parentToolUseId: null })
      }
      return
    }
    const info = step.tool_info && typeof step.tool_info === 'object' ? step.tool_info : null
    if (step.step_type !== 'tool' && !info) return // user_input、checkpoint 等步骤只是原生记账
    const name = (typeof info?.name === 'string' && info.name.trim()) || (typeof step.tool_name === 'string' && step.tool_name.trim()) || ''
    if (!name) logDiagnostic('agy-process: tool name missing')
    const params = info?.parameters && typeof info.parameters === 'object' && !Array.isArray(info.parameters)
      ? info.parameters as Record<string, unknown> : undefined
    let entry = turn.steps.get(index)
    if (!entry) {
      entry = { kind: 'tool', id, withParams: params !== undefined }
      turn.steps.set(index, entry)
      const tool = normalizeAgyTool(name || 'MISS', params)
      this.safeEmit('tool_use', { id, name: tool.name, input: tool.input, parentToolUseId: null })
    }
    if (!terminal || entry.closed) return
    entry.closed = true
    const failure = toolErrorText(info?.error) || (state !== 'DONE' ? `工具步骤状态 ${state}` : '')
    const output = toolOutputText(info?.output)
    this.safeEmit('tool_result', {
      tool_use_id: id,
      content: failure ? [failure, output].filter(Boolean).join('\n') : output,
      is_error: !!failure,
      parentToolUseId: null,
      ...(!entry.withParams && params ? { input: normalizeAgyTool(name || 'MISS', params).input } : {}),
    })
  }

  private onResult(child: AgyChild, raw: any): void {
    const result = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
    const turn = this.turn
    if (!turn || turn.child !== child) {
      // 没有进行中的回合也可能收到错误信封（如启动即拒绝不认识的 --model 后退出）：记下原生原因，退出时展示。
      const status = typeof result.status === 'string' ? result.status.toUpperCase() : ''
      const native = nativeErrorText(result.error)
      if (status && status !== 'SUCCESS' && native) child.nativeError ??= native
      logDiagnostic('agy-process: result outside a turn')
      return
    }
    const id = this.conversationId(result.conversation_id)
    if (id && child.resumeId && id !== child.resumeId) {
      this.failChild(child, 'Antigravity CLI 返回的会话与要续接的会话不一致，已停止，避免写入另一个会话')
      return
    }
    if (id && this.sessionId !== id) {
      if (this.sessionId) logDiagnostic('agy-process: conversation id changed')
      this.sessionId = id
    }
    this.turn = null
    if (turn.escalation) clearTimeout(turn.escalation)
    // 实测（1.5.19）：SIGINT 后 agy 以 ERROR/"interrupted" 结束本轮，约 0.75 秒后自己以退出码 1 退出。
    // 被打断的子进程不再复用：先让它退役，下一条消息以 --conversation 启动新进程续接，避免把输入写进
    // 正在退出的进程。
    if (child.interrupted) this.retire(child)
    const response = typeof result.response === 'string' ? result.response : ''
    if (!turn.textEmitted && response.trim()) {
      // 本轮没有流式正文（CLI 只在 result 里给出回答）：用 response 补出正文，卡片不留空。
      const id = `agy:${turn.seq}:response`
      this.safeEmit('assistant_text', { uuid: id, text: response, parentToolUseId: null })
      this.safeEmit('assistant_block_stop', { index: id, parentToolUseId: null })
    }
    this.emitTurnResult(turn, child, result)
    this.pump()
  }

  /** 宿主监听器抛错只记录这一事件，不影响后续事件与子进程。 */
  private safeEmit(event: string, ...args: unknown[]): void {
    try { this.emit(event, ...args) }
    catch (error) { logError('agy-process: event dispatch failed', error) }
  }
}
