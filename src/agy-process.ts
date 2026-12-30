/**
 * Antigravity CLI（`agy`）主会话后端：经官方 ACP 服务驱动本机 agy。
 *
 *   agy acp --dangerously-skip-permissions
 *
 * 一个 AgyProcess 对应一个逻辑会话、通常一个 `agy acp` 子进程（换行分隔的 JSON-RPC 2.0，见 `agy-acp.ts`）：
 * initialize → session/new（或 session/resume）→ session/set_model，之后每条输入是一次 `session/prompt`，输出经
 * `session/update` 通知流式到达，prompt 的响应带结束原因与本次用量。实测（agy 1.5.20）：
 *   - 回合中再发一个 prompt 就是追加（steer）：较早的 prompt 立即以 end_turn 返回，剩下的工作与回复属于最新的 prompt；
 *   - `session/cancel` 只结束本轮（stopReason cancelled），进程不退出；`session/set_model` 不用换进程；
 *   - `usage_update` 报告上下文占用与容量；`_meta.antigravity.systemPrompt.append` 追加系统提示；
 *   - `ask_question` 工具经 `elicitation/create` 向客户端要回答；`/compact` 作为 prompt 发送即压缩上下文；
 *   - 工具都是 `tool_call`（`name` + `rawInput`）再 `tool_call_update`；`update_steps` 每次带完整步骤清单（转成计划面板）；
 *   - `run_command` 超过 WaitMsBeforeAsync 仍未结束就转入后台（ACP 不另发事件，工具保持 in_progress 直到命令结束），
 *     `schedule` 立即返回、工具保持 in_progress 直到触发；非常驻的后台命令、定时器与子 Agent 让 prompt 开到它们结束为止，
 *     常驻（IsDaemon）的让 prompt 先结束，之后命令结束或定时触发时 agy 自行唤醒，在没有 prompt 的情况下推送输出。
 * 只有打断后 agy 没按时结束本轮时才停掉子进程，下一条消息启动新进程以 session/resume 续接同一会话。
 * 登录与 API Key 归 agy 自己管理；stderr 只留最后几行在内存里，失败时给用户看，不写日志。
 */
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, isAbsolute, join } from 'node:path'
import type { AgentModel, AgentProcess, AgentReasoningEffort, AgyReasoningEffort } from './agent-process'
import { AnswerNotRepresentableError, isAgyReasoningEffort, NothingToCompactError, SESSION_INIT_TIMEOUT_MS } from './agent-process'
import { scrubAgentHostEnv } from './agent-env'
import { AGY_SAFE_ARG, AGY_WAKE_GRACE_MS, agyEffortSuffix, agyFailureText, agySpawnFailureText, agyStderrTail, groupAgyModels, readAgyModels } from './agy'
import { AgyAcpClosedError, AgyAcpConnection, AgyAcpRpcError, AgyAcpTimeoutError, type AcpId } from './agy-acp'
import { rememberAgyTier } from './agy-usage'
import type { CodexResultMeta, CodexUsage, TurnPlanStep } from './codex-process'
import type { ProjectProfile } from './config'
import type { ConversationLaunch } from './conversation'
import { validateConversationLaunch } from './conversation'
import { ensureDataDir, logDiagnostic, logError } from './log'
import { DATA_DIR } from './paths'
import { openMarkerTail } from './outbound-markers'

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
  /** session/cancel 后等待本轮以 cancelled 结束的时间；超时停掉子进程、本轮按打断结算，下一条消息续接。 */
  interruptGraceMs: 10_000,
  /** 关闭 stdin、SIGTERM 之后各自升级到下一步的等待。 */
  stopGraceMs: 5_000,
  /** `exit` 之后等 stdout 排空（`close`）的上限：后台孙进程可能一直占着管道。 */
  closeAfterExitMs: 2_000,
  /** 启动就失败时，若调用方没有停止进程，补发 exit 的等待。 */
  deferredExitMs: 2_000,
  /** 握手中每个请求（initialize、session/new|resume、set_model）的时限。 */
  handshakeTimeoutMs: SESSION_INIT_TIMEOUT_MS,
  /** 空闲时切换模型（session/set_model）的时限。 */
  controlTimeoutMs: 30_000,
  /**
   * 判定转入后台的余量：`run_command` 在 WaitMsBeforeAsync 之后、`schedule` 在登记之后还在运行，再多等这么久仍未结束
   * 即视为已在后台（agy 不为此另发事件）；当场失败的调用（参数无效等）在这之前就会返回。
   */
  detachGraceMs: 1_500,
  /**
   * 后台等待期间正文静默兜底收尾：实测（agy 1.5.27）单次模型调用结束即发 `usage_update`（据此立即收尾当前正文段），
   * 若某些模型或网关未发 `usage_update`，只要仍有后台命令、定时任务、子 Agent 或未收尾工具占着回合，正文停止增量这么久也收尾上卡。
   */
  backgroundTextFlushMs: 1_500,
  /** 回合外的自行唤醒没有 prompt，也没有结束信号。后台接手等待时可以先收卡，汇报期间留够下一步模型调用时间。 */
  autonomousQuietMs: AGY_WAKE_GRACE_MS,
  backgroundQuietMs: 8_000,
}

export interface AgySpawnOptions {
  workDir: string
  tokenSourceId: string | null
  /** 来源找到的 agy 可执行文件。 */
  command: string
  /** Lodestar 的模型 ID（档位后缀已合并）与档位。 */
  model: string
  effort: AgyReasoningEffort
  /** 目录里与 model/effort 对应的原生 slug，原样作为 `session/set_model` 的 modelId。 */
  modelSlug: string
  /** 换模型时按当前目录解析新 slug；目录没有该组合时返回 undefined。 */
  resolveModelSlug(model: string, effort: AgyReasoningEffort): string | undefined
  /** 这一档来自 `agy models` 目录：执行中选它立即返回、下一轮之前下发。缺省或 false（补录模型）时等 agy 确认。 */
  isCatalogModel?(model: string, effort: AgyReasoningEffort): boolean
  launch?: ConversationLaunch
  /** 宿主约定：经 ACP 的系统提示追加（`_meta.antigravity.systemPrompt.append`）下发，新建与续接都带上。 */
  developerInstructions?: string
  /** 独立服务/项目调用不能等人回答：不声明 elicitation 能力，agy 发来的提问一律拒绝。 */
  allowUserInput?: boolean
  /** 项目 profile：`loadProjectMcp === false` 时不读 `<workDir>/.mcp.json`。 */
  profile?: ProjectProfile
  hostEnv?: Record<string, string | undefined>
  transformEnv?: (env: Record<string, string | undefined>) => Record<string, string | undefined>
  timing?: Partial<typeof TIMING>
}

interface AgyChild {
  conn: AgyAcpConnection
  /** 握手（initialize、session/new|resume、set_model）完成。 */
  ready: Promise<void>
  state: 'starting' | 'ready' | 'failed'
  /** 本子进程里的 ACP 会话；新会话在第一条消息之前为 null（还没在 agy 里建）。 */
  sessionId: string | null
  /** 在途的 session/new：同一进程同一时间只建一个会话，后面的回合等它的结果。 */
  opening: Promise<void> | null
  /** 打开会话（session/new、session/resume）的参数：工作目录、项目 MCP、宿主约定；initialize 之后确定。 */
  sessionParams: Record<string, unknown> | null
  /** 已经下发给 agy 的模型（slug 及其对应的 Lodestar 模型与档位）。 */
  applied: { slug: string; model: string; effort: AgyReasoningEffort } | null
  /** 宿主主动让它结束（停止、打断超时、进程失败）。 */
  expected: boolean
}

interface AgyPrompt {
  seq: number
  kind: 'turn' | 'steer'
  /** 追加输入的宿主 inputId（Session 据此按原生消费位置换卡）。 */
  inputId: string | null
  resolved: boolean
  /** 追加已确认进入本轮（较早的 prompt 因它而结束）。 */
  consumed: boolean
  usage: CodexUsage | null
  stopReason: string | null
  error: string | null
}

interface AgyTool {
  id: string
  /** 原生工具名。 */
  name: string
  /** ask_question：由提问面板呈现，不另显示工具。 */
  hidden: boolean
  /** invoke_subagent / browser_subagent：显示为子 Agent。 */
  agent: boolean
  /** update_steps：不显示为工具，完成时转成计划面板。 */
  steps: boolean
  emitted: boolean
  withInput: boolean
  closed: boolean
  /** 最近一次带参数的原生输入。 */
  input: Record<string, unknown> | undefined
  /** 可能转入后台的工具（`run_command`、`schedule`）：到点仍未结束就把工具行收尾、改由后台任务/定时登记跟踪。 */
  detach: AgyDetach | null
}

interface AgyDetach {
  kind: 'command' | 'schedule'
  timer: ReturnType<typeof setTimeout> | null
  /** 任务卡与唤醒卡上的说明（命令的 toolSummary 或首行；定时任务的时间与提醒）。 */
  description: string
  daemon: boolean
  /** schedule 的提醒内容（Prompt）。 */
  prompt: string | null
}

/** 回合外唤醒卡的来由：刚结束的后台命令、刚触发的定时任务。 */
interface AgyWakeHint {
  at: number
  trigger: 'bg_task_resume' | 'scheduled_wakeup'
  text: string
}

interface AgyTurn {
  seq: number
  child: AgyChild | null
  startedAt: number
  /** 原生 session/prompt 已经发出（之前还在等进程或读附件）。 */
  native: boolean
  /** 回合外的自行唤醒：没有 prompt，以一段时间没有新输出为结束（见 TIMING.autonomousQuietMs）。 */
  autonomous: boolean
  /** 正在并入这次唤醒的用户输入数（读附件中）：期间不按静默期结束。 */
  absorbing: number
  /** 并入唤醒、还没确认消费的追加：之后到达的第一条正文、思考、工具或计划之前确认。 */
  absorbedSteer: AgyPrompt | null
  /** 说不出别的来由（不是刚结束的后台命令或触发的定时任务）的唤醒：多半是之前唤醒里启动的子 Agent 回报了，结束时按推断结算它们。 */
  inferSubagentsDone: boolean
  prompts: AgyPrompt[]
  interrupted: boolean
  settled: boolean
  cancelTimer: ReturnType<typeof setTimeout> | null
  quietTimer: ReturnType<typeof setTimeout> | null
  textFlushTimer: ReturnType<typeof setTimeout> | null
  textBlock: string | null
  markerTail: string
  blockSeq: number
  thinking: boolean
  thoughtChars: number
  /** 刚确认了追加：下一个新的 Agent 条目标出输入区段结束。 */
  batchEndPending: boolean
  itemSeq: number
  tools: Map<string, AgyTool>
}

interface AgyQuestion {
  /** requestedSchema 的属性名（`q1`），委派调用按它回答。 */
  key: string
  /** 同一问题的自由回答属性（`q1_other`）。 */
  otherKey: string | null
  question: string
  multi: boolean
  options: Array<{ value: string; label: string }>
}

interface AgyAsk {
  child: AgyChild
  rpcId: AcpId
  toolUseId: string
  turn: AgyTurn
  questions: AgyQuestion[]
}

/** 一次 `cm`：同一会话里发送 `/compact`。 */
interface AgyCompaction {
  child: AgyChild | null
  settled: boolean
  /** 原生 /compact 已结束（响应、失败或进程退出）；之前不启动新的回合。 */
  nativeDone: boolean
  timer: ReturnType<typeof setTimeout> | null
  resolve(): void
  reject(error: Error): void
}

class AgyStartupConfigError extends Error {}

const emptyResult = (): CodexResultMeta => ({ cost_usd: null, cost_delta_usd: null, duration_ms: null,
  num_turns: null, usage: null, subtype: null, is_error: false })

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** slug 与会话 ID 只走 JSON，仍拒绝以 `-` 开头或含空白的值，与目录、续接点的校验一致。 */
function assertSafeArg(value: string, label: string): void {
  if (!AGY_SAFE_ARG.test(value)) throw new Error(`Antigravity CLI ${label}无效：${value}`)
}

const HANDSHAKE_STEP: Record<string, string> = {
  initialize: '初始化', 'session/new': '新建会话', 'session/resume': '续接会话', 'session/set_model': '设置模型',
}

/** 通道约定的附件写法 `[file: 绝对路径]`；正文已引用的不重复。 */
export function agyPromptWithFiles(text: string, files: string[]): string {
  const referenced = new Set(Array.from(text.matchAll(/\[file: ([^\]\r\n]+)\]/g), match => match[1]!.trim()))
  const missing = [...new Set(files)].filter(file => !referenced.has(file))
  if (!missing.length) return text
  return `${text}${text ? '\n\n' : ''}${missing.map(file => `[file: ${file}]`).join('\n')}`
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
/** 单张图片的上限：再大就只留路径，交给 Agent 自己读。 */
const MAX_IMAGE_BYTES = 15 * 1024 * 1024

/** 飞书下载的图片一律叫 .png，实际可能是 JPEG：按文件头判断，不认识的不当图片发送。 */
export function agyImageMimeType(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  const signature = bytes.subarray(0, 12).toString('ascii')
  if (signature.startsWith('GIF87a') || signature.startsWith('GIF89a')) return 'image/gif'
  if (bytes.length >= 12 && signature.startsWith('RIFF') && signature.slice(8, 12) === 'WEBP') return 'image/webp'
  return null
}

/**
 * 一次 prompt 的内容：正文（附件以 `[file: 绝对路径]` 行附上）+ 引用到的图片（ACP image 块，base64）。追加消息由
 * Session 把附件行写进正文、files 为空，所以两处都要找。读不出、太大或不是图片的只留路径。
 */
export async function agyPromptContent(text: string, files: string[]): Promise<object[]> {
  const body = agyPromptWithFiles(text, files)
  const blocks: object[] = [{ type: 'text', text: body }]
  const references = new Set([...files, ...Array.from(body.matchAll(/\[file: ([^\]\r\n]+)\]/g), match => match[1]!.trim())])
  for (const path of references) {
    if (!isAbsolute(path) || !IMAGE_EXTENSIONS.has(extname(path).toLowerCase())) continue
    let bytes: Buffer
    try { bytes = await readFile(path) }
    catch {
      logDiagnostic('agy-process: image attachment unreadable')
      continue
    }
    if (bytes.length > MAX_IMAGE_BYTES) {
      logDiagnostic('agy-process: image attachment too large')
      continue
    }
    const mimeType = agyImageMimeType(bytes)
    if (!mimeType) {
      logDiagnostic('agy-process: attachment is not a supported image')
      continue
    }
    blocks.push({ type: 'image', mimeType, data: bytes.toString('base64') })
  }
  return blocks
}

/**
 * ACP prompt 响应的用量（一次请求的数字，不是会话累计）→ 统一口径。实测（1.5.20）一轮
 * `inputTokens 4311 / cachedReadTokens 21946 / outputTokens 64 / totalTokens 26321`：input 不含缓存命中，
 * total = input + cachedRead + output（与卡片「入 + 缓 + 出 = 总」一致）。
 */
export function agyUsage(raw: unknown): CodexUsage | null {
  const record = asRecord(raw)
  if (!record) return null
  const field = (key: string): number | undefined => {
    const value = record[key]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
  }
  const input = field('inputTokens')
  const output = field('outputTokens')
  const cached = field('cachedReadTokens')
  const written = field('cachedWriteTokens')
  const thought = field('thoughtTokens')
  const total = field('totalTokens')
  if ([input, output, cached, written, thought, total].every(value => value === undefined)) return null
  return {
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(cached !== undefined ? { cache_read_input_tokens: cached } : {}),
    ...(written !== undefined ? { cache_creation_input_tokens: written } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(thought !== undefined ? { reasoning_output_tokens: thought } : {}),
    ...(total !== undefined ? { total_tokens: total } : {}),
  }
}

const USAGE_KEYS: Array<keyof CodexUsage> = ['total_tokens', 'input_tokens', 'output_tokens',
  'reasoning_output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']

/** 一轮由几个 prompt 组成：某个字段每个 prompt 都报告了才相加，缺一个就是 MISS（不出现），不能把缺失算成 0。 */
function sumTurnUsage(usages: CodexUsage[]): CodexUsage | null {
  if (!usages.length) return null
  const out: CodexUsage = {}
  for (const key of USAGE_KEYS) {
    if (usages.every(usage => usage[key] !== undefined)) out[key] = usages.reduce((sum, usage) => sum + usage[key]!, 0)
  }
  return Object.keys(out).length ? out : null
}

/** 会话累计：只累加已知的读数（单轮的缺失已在该轮显示为 MISS）。 */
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

/**
 * agy 的工具名与参数随版本变化。明显的 shell 与文件读/写/改映射到卡片已有的渲染器（shell 首行 `# desc:` 标题、文件路径），
 * agy 自有的工具按 AGY_NAMED_TOOLS 映射到专用渲染，search_web、exit_plan_mode、带 ArtifactMetadata 的写文件见
 * normalizeAgyTool，其余工具原名原参显示。依据实测载荷（1.5.20）：`run_command` + `CommandLine`（附 `toolSummary`
 * 一句说明，没有 `# desc:` 时作标题；另有 WaitMsBeforeAsync、IsDaemon）、`read_file`/`write_file`/`edit_file` + `Path`
 * （write 带 Content，edit 带 Target/Replacement），旧版的 `view_file` + `AbsolutePath`、`write_to_file`/`replace_file_content`
 * + `TargetFile`。
 */
export const AGY_TOOL_RULES = {
  shellName: /command|shell|terminal|bash|exec/i,
  commandKeys: ['command', 'CommandLine', 'commandLine', 'command_line', 'cmd', 'Cmd', 'Command'],
  cwdKeys: ['cwd', 'Cwd', 'workdir', 'working_directory', 'WorkingDirectory'],
  summaryKeys: ['toolSummary', 'ToolSummary'],
  pathKeys: ['file_path', 'filePath', 'path', 'Path', 'AbsolutePath', 'absolute_path', 'TargetFile', 'target_file', 'File', 'file'],
  contentKeys: ['content', 'Content', 'CodeContent', 'code_content'],
  file: [
    { name: 'Edit', pattern: /edit|replace|patch|modify/i },
    { name: 'Write', pattern: /write|create|save/i },
    { name: 'Read', pattern: /read|view|open/i },
  ] as Array<{ name: 'Edit' | 'Write' | 'Read'; pattern: RegExp }>,
}

/** 显示为子 Agent 的原生工具：它们只是启动子 Agent，子 Agent 在后台跑，ACP 让本轮一直开着直到它结束。 */
const AGY_SUBAGENT_TOOLS = new Set(['invoke_subagent', 'browser_subagent'])

/** 步骤清单工具（agy 1.5.16 起）：每次调用带完整清单 `{steps: [{title, status}]}`，最多 12 项，替换上一份。 */
const AGY_STEPS_TOOL = 'update_steps'

/** 纯唤醒里启动的子 Agent 按推断结算时的说明（ACP 不报子 Agent 何时结束）。 */
const AGY_SUBAGENT_INFERRED_DONE = 'Antigravity 不报子 Agent 何时结束：它启动之后主 Agent 又被唤醒（子 Agent 结束时会唤醒主 Agent），按已结束结算'

/** update_steps 的步骤状态（pending、in_progress、done、skipped、failed）→ 共享计划面板的状态。 */
const AGY_STEP_STATUS: Record<string, string> = {
  pending: 'pending', in_progress: 'inProgress', done: 'completed', skipped: 'skipped', failed: 'failed',
}

/**
 * agy 自有、卡片里没有同类的工具 → 卡片的专用渲染名（加 Agy 前缀，不与其他后端的原名相撞），参数原样传。依据 1.5.20 主 Agent
 * 实际声明的工具：schedule（一次性定时 DurationSeconds 或 cron CronExpression，Prompt 为提醒内容）、manage_task（后台任务
 * list/status/kill/send_input）、manage_subagents（list/kill/kill_all）、send_message（给子 Agent 或同伴发消息，不是给用户）、
 * define_subagent、run_workflow（Python 编排脚本）、enter_plan_mode（执行模型交回规划模型，参数 reason）。
 */
const AGY_NAMED_TOOLS: Record<string, string> = {
  schedule: 'AgySchedule',
  manage_task: 'AgyManageTask',
  manage_subagents: 'AgyManageSubagents',
  send_message: 'AgySendMessage',
  define_subagent: 'AgyDefineSubagent',
  run_workflow: 'AgyRunWorkflow',
  enter_plan_mode: 'AgyEnterPlanMode',
}

/** update_steps 的参数 → 计划面板的步骤；不是清单（缺 steps 数组）时为 null。没有标题的步骤不显示；认不出的状态原样保留。 */
export function agyStepsPlan(input: Record<string, unknown> | undefined): TurnPlanStep[] | null {
  if (!input || !Array.isArray(input.steps)) return null
  return input.steps.map(asRecord).filter((step): step is Record<string, unknown> => !!step)
    .map(step => {
      const status = typeof step.status === 'string' ? step.status.trim() : ''
      return { step: typeof step.title === 'string' ? step.title.trim() : '', status: AGY_STEP_STATUS[status] ?? status }
    })
    .filter(step => step.step)
}

/** run_command 的 WaitMsBeforeAsync（声明为 500–10000）：之后还没结束的命令转入后台；缺失或无效时按上限。 */
function agyCommandWaitMs(input: Record<string, unknown>): number {
  const value = input.WaitMsBeforeAsync
  if (typeof value !== 'number' || !Number.isFinite(value)) return 10_000
  return Math.min(10_000, Math.max(500, value))
}

function agyCommandDescription(input: Record<string, unknown>): string {
  const summary = pickString(input, AGY_TOOL_RULES.summaryKeys)?.trim()
  if (summary) return summary
  const command = pickString(input, AGY_TOOL_RULES.commandKeys) ?? ''
  const first = command.split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith('#')) ?? ''
  return (first.length > 60 ? `${first.slice(0, 60)}…` : first) || '后台命令'
}

/** 定时任务的一句话说明：`15 秒后`、`cron * * * * *（最多 1 次，常驻）`。 */
export function agyScheduleDescription(input: Record<string, unknown>): string {
  const seconds = input.DurationSeconds
  if (typeof seconds === 'number' && Number.isFinite(seconds)) {
    const s = Math.max(0, Math.round(seconds))
    const when = s >= 7200 ? `${Math.round(s / 360) / 10} 小时` : s >= 120 ? `${Math.round(s / 6) / 10} 分钟` : `${s} 秒`
    return `${when}后${input.IsDaemon === true ? '（常驻）' : ''}`
  }
  const cron = typeof input.CronExpression === 'string' ? input.CronExpression.trim() : ''
  if (cron) {
    const notes = [
      ...(typeof input.MaxIterations === 'number' ? [`最多 ${input.MaxIterations} 次`] : []),
      ...(input.IsDaemon === true ? ['常驻'] : []),
    ]
    return `cron ${cron}${notes.length ? `（${notes.join('，')}）` : ''}`
  }
  return '定时任务'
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
  const named = AGY_NAMED_TOOLS[name]
  if (named) return { name: named, input }
  // search_web：`{query, domain}`，ACP 不回搜索结果（结果只给模型）。
  if (name === 'search_web') return { name: 'WebSearch', input }
  // exit_plan_mode（规划模型把计划交给执行模型）：与 Claude 的 ExitPlanMode 同样显示计划。
  if (name === 'exit_plan_mode') return { name: 'ExitPlanMode', input }
  if (!params) return { name, input }
  // 带 ArtifactMetadata 的 write_file 是给用户看的产物（实施计划、走查、任务清单等，存在 agy 的 brain 目录里，群里打不开）：
  // 正文按 Markdown 展开，RequestFeedback 表示 agy 等你确认后才执行。
  const artifact = asRecord(input.ArtifactMetadata)
  const artifactPath = pickString(input, AGY_TOOL_RULES.pathKeys)
  if (artifact && artifactPath !== undefined && /write|create|save/i.test(name)) {
    const content = pickString(input, AGY_TOOL_RULES.contentKeys)
    const summary = typeof artifact.Summary === 'string' && artifact.Summary.trim() ? artifact.Summary.trim() : undefined
    return { name: 'AgyArtifact', input: {
      file_path: artifactPath,
      ...(content !== undefined ? { content } : {}),
      ...(summary ? { summary } : {}),
      userFacing: artifact.UserFacing === true,
      requestFeedback: artifact.RequestFeedback === true,
      ...(input.Append === true ? { append: true } : {}),
    } }
  }
  const command = pickString(input, AGY_TOOL_RULES.commandKeys)
  if (command !== undefined && AGY_TOOL_RULES.shellName.test(name)) {
    const cwd = pickString(input, AGY_TOOL_RULES.cwdKeys)
    const summary = typeof input.description === 'string' ? undefined : pickString(input, AGY_TOOL_RULES.summaryKeys)
    return { name: 'Bash', input: { ...input, command, ...(cwd ? { cwd } : {}), ...(summary ? { description: summary } : {}) } }
  }
  const path = pickString(input, AGY_TOOL_RULES.pathKeys)
  if (path !== undefined) {
    const rule = AGY_TOOL_RULES.file.find(candidate => candidate.pattern.test(name))
    if (rule) {
      const content = rule.name === 'Write' ? pickString(input, AGY_TOOL_RULES.contentKeys) : undefined
      // edit_file：`Target` 换成 `Replacement`（Target 出现多次时全部替换），对应卡片的「查找 / 替换为」。
      const edit = rule.name === 'Edit' && typeof input.Target === 'string'
        ? { old_string: input.Target, ...(typeof input.Replacement === 'string' ? { new_string: input.Replacement } : {}) } : {}
      return { name: rule.name, input: { ...input, file_path: path, ...(content !== undefined ? { content } : {}), ...edit } }
    }
  }
  return { name, input }
}

/** 子 Agent 的启动参数（实测 invoke_subagent：Role、Prompt、TypeName、Model、Workspace）→ 卡片的子 Agent 行。 */
function agySubagentInput(name: string, input: Record<string, unknown> | undefined, title: unknown): Record<string, string> {
  const params = input ?? {}
  const description = pickString(params, ['Role', 'role', 'TaskName', 'Name', 'name', 'Description', 'description'])
    ?? (typeof title === 'string' && title.trim() && !/^Run /.test(title) ? title.trim() : undefined)
    ?? (name === 'browser_subagent' ? '浏览器子 Agent' : '子 Agent')
  const prompt = pickString(params, ['Prompt', 'prompt', 'Task', 'task', 'Instruction', 'instruction'])
  const type = pickString(params, ['TypeName', 'typeName', 'Type', 'type'])
  return { description, ...(prompt ? { prompt } : {}), ...(type ? { subagent_type: type } : {}) }
}

/** 工具输出：rawOutput 可能是 `{output}`（run_command）、纯字符串（MCP 工具）或其他对象；没有时取 content 里的文字。 */
function agyToolOutput(update: Record<string, unknown>): string {
  const raw = update.rawOutput
  if (typeof raw === 'string') return raw
  const record = asRecord(raw)
  if (record && typeof record.output === 'string') return record.output
  const parts: string[] = []
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      const block = asRecord(item)
      const inner = asRecord(block?.content)
      if (block?.type === 'content' && inner?.type === 'text' && typeof inner.text === 'string' && inner.text) parts.push(inner.text)
      else if (block?.type === 'diff' && typeof block.path === 'string') parts.push(`已修改 ${block.path}`)
    }
  }
  if (parts.length) return parts.join('\n')
  if (record && Object.keys(record).length) {
    try { return JSON.stringify(record, null, 2) } catch { return String(record) }
  }
  return ''
}

/**
 * elicitation 的 requestedSchema → 提问面板的问题。实测 ask_question 的表单：每个问题一个属性 `qN`
 * （title 为问题，`oneOf: [{const, title}]` 为选项；多选为 `type: array`），另有可选的自由回答 `qN_other`。
 */
export function agyQuestionsFromSchema(schema: unknown): AgyQuestion[] {
  const properties = asRecord(asRecord(schema)?.properties)
  if (!properties) return []
  const keys = Object.keys(properties)
  const options = (choices: unknown, values: unknown, names: unknown): Array<{ value: string; label: string }> => {
    if (Array.isArray(choices)) {
      return choices.map(asRecord).filter((choice): choice is Record<string, unknown> => !!choice && choice.const !== undefined)
        .map(choice => ({ value: String(choice.const), label: typeof choice.title === 'string' && choice.title.trim() ? choice.title : String(choice.const) }))
    }
    if (Array.isArray(values)) {
      const labels = Array.isArray(names) ? names : []
      return values.map((value, index) => ({ value: String(value), label: typeof labels[index] === 'string' ? labels[index] as string : String(value) }))
    }
    return []
  }
  const questions: AgyQuestion[] = []
  for (const key of keys) {
    if (key.endsWith('_other') && keys.includes(key.slice(0, -'_other'.length))) continue
    const property = asRecord(properties[key])
    if (!property) continue
    const multi = property.type === 'array'
    const items = multi ? asRecord(property.items) : property
    const question = (typeof property.title === 'string' && property.title.trim()) ? property.title.trim()
      : (typeof property.description === 'string' && property.description.trim()) ? property.description.trim() : key
    questions.push({
      key, question, multi,
      otherKey: keys.includes(`${key}_other`) ? `${key}_other` : null,
      options: options(items?.oneOf ?? items?.anyOf, items?.enum, items?.enumNames),
    })
  }
  return questions
}

/** 回答里有表单表达不了的内容（只能从选项里选、又没有自由回答字段）。 */
export class AgyAnswerNotRepresentableError extends AnswerNotRepresentableError {}

/**
 * 多选题的文字回答按逗号、顿号分开；选项名本身可能含这些符号，所以从左到右先认完整的选项名（最长的优先，其后须是分隔符或
 * 结尾），认不出的部分才按分隔符切开。
 */
function agyMultiAnswerParts(value: string, names: string[]): string[] {
  const known = [...new Set(names.filter(Boolean))].sort((a, b) => b.length - a.length)
  const parts: string[] = []
  let rest = value
  while (rest) {
    const name = known.find(candidate => rest.startsWith(candidate) && /^\s*(?:[,，、]|$)/.test(rest.slice(candidate.length)))
    const separator = /\s*[,，、]/.exec(rest)
    const part = name ?? (separator ? rest.slice(0, separator.index) : rest)
    if (part) parts.push(part)
    rest = rest.slice(part.length).replace(/^\s*[,，、]?\s*/, '')
  }
  return parts
}

/**
 * 面板的回答（按问题原文；委派调用按属性名）→ elicitation 表单内容：选项回原生 const，其余写进自由回答。
 * 有选项却没有自由回答字段的问题，答了选项之外的文字就表达不了：抛 `AgyAnswerNotRepresentableError`，不悄悄丢掉。
 */
export function agyElicitationContent(questions: AgyQuestion[], answers: Record<string, unknown>): Record<string, unknown> {
  const content: Record<string, unknown> = {}
  for (const question of questions) {
    const raw = answers[question.question] ?? answers[question.key]
    if (typeof raw !== 'string' || !raw.trim()) continue
    const value = raw.trim()
    const match = (text: string) => question.options.find(option => option.label === text)
      ?? question.options.find(option => option.value === text)
    if (question.multi) {
      const whole = match(value)
      const parts = whole ? [value] : agyMultiAnswerParts(value, question.options.flatMap(option => [option.label, option.value]))
      const picked: string[] = []
      const other: string[] = []
      for (const part of parts) {
        const option = match(part)
        if (option) picked.push(option.value)
        else other.push(part)
      }
      if (other.length && !question.otherKey && question.options.length) {
        throw new AgyAnswerNotRepresentableError(`「${question.question}」只能从选项中选择，没有自由回答：${other.join(', ')}`)
      }
      if (picked.length) content[question.key] = picked
      if (other.length) {
        if (question.otherKey) content[question.otherKey] = other.join(', ')
        else content[question.key] = [value]
      }
      continue
    }
    const option = match(value)
    if (option) content[question.key] = option.value
    else if (question.otherKey) content[question.otherKey] = value
    else if (!question.options.length) content[question.key] = value
    else throw new AgyAnswerNotRepresentableError(`「${question.question}」只能从选项中选择，没有自由回答：${value}`)
  }
  return content
}

// ── 项目 MCP ────────────────────────────────────────────────────────

export interface AgyMcpServer {
  name: string
  transport: 'stdio' | 'http' | 'sse'
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

function stringMap(value: unknown, what: string): Record<string, string> {
  if (value === undefined) return {}
  const record = asRecord(value)
  if (!record) throw new Error(`${what} 必须是字符串键值对象`)
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== 'string') throw new Error(`${what} 中的 ${key} 不是字符串`)
    out[key] = entry
  }
  return out
}

/**
 * 读取项目 `<workDir>/.mcp.json`（与 Claude、DSH 同一份配置）：文件不存在为空；存在却读不出、不是 JSON 或没有
 * mcpServers 对象时报错，不悄悄在没有项目工具的情况下启动。`loadProjectMcp = false` 时不读。
 */
export function readAgyProjectMcpServers(workDir: string, profile?: ProjectProfile): AgyMcpServer[] {
  if (profile?.loadProjectMcp === false) return []
  const path = join(workDir, '.mcp.json')
  let raw: string
  try { raw = readFileSync(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new Error(`项目 MCP 配置无法读取（${path}）：${messageOf(error)}`)
  }
  let parsed: unknown
  try { parsed = JSON.parse(raw) }
  catch (error) { throw new Error(`项目 MCP 配置不是有效的 JSON（${path}）：${messageOf(error)}`) }
  const servers = asRecord(asRecord(parsed)?.mcpServers)
  if (!servers) throw new Error(`项目 MCP 配置缺少 mcpServers 对象（${path}）`)
  return Object.entries(servers).map(([name, value]): AgyMcpServer => {
    const where = `项目 .mcp.json 中的 MCP 服务 ${name}`
    if (!name.trim()) throw new Error('项目 .mcp.json 中有名称为空的 MCP 服务')
    const server = asRecord(value)
    if (!server) throw new Error(`${where} 配置无效`)
    const type = server.type
    if (type === undefined || type === 'stdio') {
      if (typeof server.command !== 'string' || !server.command.trim()) throw new Error(`${where} 缺少 command`)
      if (server.args !== undefined && (!Array.isArray(server.args) || server.args.some(arg => typeof arg !== 'string'))) {
        throw new Error(`${where} 的 args 必须是字符串数组`)
      }
      return { name, transport: 'stdio', command: server.command, args: [...(server.args as string[] | undefined) ?? []],
        env: stringMap(server.env, `${where} 的 env`) }
    }
    if (type === 'http' || type === 'sse') {
      if (typeof server.url !== 'string' || !server.url.trim()) throw new Error(`${where} 缺少 url`)
      return { name, transport: type, url: server.url, headers: stringMap(server.headers, `${where} 的 headers`) }
    }
    throw new Error(`Antigravity CLI 不支持 ${String(type)} 类型的 MCP（项目 .mcp.json 中的 ${name}）`)
  })
}

/**
 * 换成 ACP 的 McpServer：stdio 为 `{name, command, args, env: [{name, value}]}`（实测 agy 以 `mcp_<服务>_<工具>`
 * 暴露其工具）；http/sse 只有 initialize 声明了对应的 mcpCapabilities 才能传（agy 1.5.20 没有声明），否则明确报错。
 */
export function agyAcpMcpServers(servers: AgyMcpServer[], capabilities: { http: boolean; sse: boolean }): object[] {
  const pairs = (record: Record<string, string> | undefined) => Object.entries(record ?? {}).map(([name, value]) => ({ name, value }))
  return servers.map(server => {
    if (server.transport === 'stdio') return { name: server.name, command: server.command, args: server.args ?? [], env: pairs(server.env) }
    if (!capabilities[server.transport]) throw new Error(`Antigravity CLI 不支持 ${server.transport} MCP（项目 .mcp.json 中的 ${server.name}）`)
    return { type: server.transport, name: server.name, url: server.url, headers: pairs(server.headers) }
  })
}

// ── 进程 ────────────────────────────────────────────────────────────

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
  /** ACP `usage_update` 的上下文容量与当前占用；还没有读数时为 null（MISS）。 */
  lastContextWindow: number | null = null
  lastContextTokens: number | null = null
  private tierName: string | null = null

  /** agy 报告的账号档位名（session/new、session/resume 的 `_meta.antigravity.tier.name`）；还没打开会话时为 null。 */
  get tier(): string | null { return this.tierName }

  private readonly launch: ConversationLaunch
  private readonly timing: typeof TIMING
  private model: string
  private effort: AgyReasoningEffort
  private modelSlug: string
  /** agy 最近一次确认下发成功的模型（握手或 applyModel 的 set_model）：换进程续接时新进程先回到它。 */
  private confirmedModel: AgyChild['applied'] = null
  /** 执行中（含压缩）、握手中或进程退役后记下、还没下发的模型：setModelSettings 等它被 agy 确认或拒绝才完成。 */
  private modelAck: { slug: string; applying: boolean; resolve: () => void; reject: (error: Error) => void } | null = null
  private child: AgyChild | null = null
  private readonly children = new Set<AgyChild>()
  private turn: AgyTurn | null = null
  private turnSeq = 0
  private promptSeq = 0
  private askSeq = 0
  private readonly pending: Array<{ text: string; files: string[] }> = []
  private readonly asks = new Map<string, AgyAsk>()
  /** 接受新输入；进程失败或停止后为 false。 */
  private alive = true
  private closing = false
  private exitEmitted = false
  private initialized = false
  private ready?: Promise<void>
  private deferredExit: { payload: { code: number | null; signal: string | null; reason: string }; timer: ReturnType<typeof setTimeout> } | null = null
  /** 新会话的原生 ID：收到第一条输入前 agy 可能还没把它落盘，不作为 sessionId 公布（不能当续接点）。 */
  private unpublishedSessionId: string | null = null
  /** 本会话已经收到过输入（或启动时即为续接）。 */
  private conversationUsed: boolean
  private compaction: AgyCompaction | null = null
  /** 项目 .mcp.json 只读一次：新建、续接和打断后换进程续接都传同一份。 */
  private mcpServers: AgyMcpServer[] | null = null
  /**
   * 已转入后台的命令（toolCallId → 说明）。它的结束（completed/failed）可能在本轮、之后的回合或回合之外到达，
   * 届时结算任务卡上的后台任务行；也是 `backgroundProcessCount` 的来源。
   */
  private readonly backgroundCommands = new Map<string, { description: string; daemon: boolean }>()
  /** 仍在登记中的定时任务（已提前收尾工具行的 schedule）：回合外的唤醒据此判断是不是定时触发。 */
  private readonly activeSchedules = new Map<string, { description: string; prompt: string | null }>()
  /** 已提前收尾工具行（转入后台、定时登记）或已经结算过的工具：同一 toolCallId 迟到的更新不再开新行，也不触发唤醒卡。 */
  private readonly detachedTools = new Map<string, 'command' | 'schedule' | 'done'>()
  /**
   * 子 Agent（invoke_subagent）：有 prompt 的回合开到非守护的后台工作结束为止，所以这类回合结束时把还没结算的全部结算；
   * 回合外唤醒里启动的留到下一个有 prompt 的回合结束（或进程被换掉）。
   */
  private readonly subagents = new Map<string, { settled: boolean; wakeSeq: number | null }>()
  /** 最近结束的后台命令或触发的定时任务：紧接着的回合外输出据此说明唤醒来由。 */
  private wakeHint: AgyWakeHint | null = null
  /** 回合外唤醒被打断（stop）的时刻：宽限内 agy 还在输出，说明它没理会 session/cancel，停掉进程。 */
  private autonomousStoppedAt = 0
  /** 纯唤醒轮启动的子 Agent 回报后，主 Agent 可能仅思考（thought/usage）而未输出可见正文：静默到期后按推断结算。 */
  private subagentQuietTimer: ReturnType<typeof setTimeout> | null = null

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
    this.conversationUsed = this.launch.kind === 'resume'
  }

  /** 就地续接的已保存会话；session/resume 成功后 sessionId 也就是它。 */
  get resumedSessionId(): string | null {
    return this.launch.kind === 'resume' ? this.launch.source.sessionId : null
  }

  /** 本进程在 agy 里打开的会话，含建好了、第一条 prompt 还没发出（尚未公布为 sessionId）的：委派调用据此登记，
   *  免得在这期间被取消留下的空会话混进主群 rs。 */
  get openedSessionId(): string | null { return this.sessionId ?? this.unpublishedSessionId }

  sendInitialize(): void { void this.initializationPromise().catch(() => {}) }

  /** ACP 握手（initialize、session/new 或 session/resume、set_model）完成即可接收输入。 */
  initializationPromise(): Promise<void> {
    return this.ready ??= this.initialize()
  }

  private async initialize(): Promise<void> {
    if (!this.alive || this.closing) throw new Error('Antigravity CLI 进程已关闭')
    let child: AgyChild
    try {
      child = this.spawnChild(this.resumedSessionId)
    } catch (error) {
      const reason = agyFailureText(`Antigravity CLI ${agySpawnFailureText(error)}`)
      this.failStartup(null, reason)
      throw new Error(reason)
    }
    try { await child.ready }
    catch (error) {
      const reason = messageOf(error)
      this.failStartup(child, reason)
      throw new Error(reason)
    }
    if (!this.alive || this.closing) throw new Error('Antigravity CLI 进程已关闭')
    this.initialized = true
    // 续接的会话 agy 已经确认（session/resume 成功），直接公布；新会话等第一条输入。
    if (this.launch.kind === 'resume') this.sessionId = child.sessionId
    this.safeEmit('init', { session_id: this.sessionId, raw: null })
    this.pump()
  }

  isAlive(): boolean { return !this.exitEmitted }
  isConversationResumable(): boolean { return this.sessionId !== null }

  sendUserText(text: string, files: string[] = [], metadata?: { contextPrefix?: string }): void {
    if (!this.alive || this.closing) throw new Error('Antigravity CLI 进程已关闭')
    if (files.some(file => !isAbsolute(file))) throw new Error('Antigravity CLI 附件必须使用绝对路径')
    this.pending.push({ text: (metadata?.contextPrefix ?? '') + text, files })
    this.pump()
  }

  /**
   * 回合中追加：再发一个 session/prompt。实测较早的 prompt 随即以 end_turn 返回，之后的工作与最终回复属于最新的
   * prompt；较早的 prompt 返回即视为追加已进入本轮（user_input_consumed）。没有进行中的原生回合时返回 false，
   * Session 把消息留到下一轮。回合外唤醒期间的追加并入这次唤醒（见 absorbIntoWake）。
   */
  async steerUserText(text: string, files: string[] = [], inputId: string = randomUUID()): Promise<boolean> {
    if (!this.alive || this.closing) throw new Error('Antigravity CLI 进程已关闭')
    if (files.some(file => !isAbsolute(file))) throw new Error('Antigravity CLI 附件必须使用绝对路径')
    const turn = this.turn
    if (turn && this.canAbsorb(turn) && turn.absorbing === 0 && !turn.prompts.some(prompt => !prompt.resolved)) {
      return this.absorbIntoWake(turn, { text, files }, 'steer', inputId)
    }
    if (!turn || !this.canSteer(turn)) return false
    const content = await agyPromptContent(text, files)
    if (this.turn !== turn || !this.canSteer(turn)) return false
    if (turn.child!.conn.closed) throw new Error('Antigravity CLI 进程已结束，追加消息未送达')
    this.sendPrompt(turn, turn.child!, content, 'steer', inputId)
    return true
  }

  private canSteer(turn: AgyTurn): boolean {
    return turn.native && !turn.settled && !turn.interrupted && !!turn.child && turn.child === this.child
      && !turn.child.conn.closed && turn.prompts.some(prompt => !prompt.resolved)
  }

  /** 回合外唤醒还在进行、没被打断：新输入可以并入它。 */
  private canAbsorb(turn: AgyTurn): boolean {
    return turn.autonomous && !turn.settled && !turn.interrupted && !!turn.child && turn.child === this.child
      && !turn.child.conn.closed
  }

  /**
   * 回合外唤醒期间来的用户输入并入这次唤醒，不再单独结束它：发出 prompt 后，这一轮改以该 prompt 返回为结束（实测 agy
   * 先写完正在进行的这次唤醒，再处理新 prompt，最后以 end_turn 返回）。否则唤醒的 result 会把用户这一轮的卡片提前收尾，
   * 唤醒剩下的输出又另起一轮、真正的回复落不到卡上。
   *   - `steer`（Session 正开着唤醒卡、把消息作为追加交来）：没有更早的 prompt 会因它返回，发出即确认进入本轮
   *     （user_input_consumed），Session 据此换到新卡，之后的输出（唤醒的尾巴与回复）都在新卡里；
   *   - `turn`（Session 已为这条消息开好卡、经 sendUserText 交来）：补发 `turn_started` 认领那张卡。
   */
  private async absorbIntoWake(turn: AgyTurn, input: { text: string; files: string[] }, kind: AgyPrompt['kind'],
    inputId: string | null): Promise<boolean> {
    turn.absorbing++
    let content: object[]
    try { content = await agyPromptContent(input.text, input.files) }
    finally { turn.absorbing-- }
    if (this.turn !== turn || !this.canAbsorb(turn)) {
      // 读附件期间这次唤醒已经结束：追加交回 Session 留到下一轮，排队的输入照常作为新一轮发出。
      if (kind === 'turn') {
        this.pending.unshift(input)
        this.pump()
      }
      return false
    }
    if (turn.quietTimer) clearTimeout(turn.quietTimer)
    turn.quietTimer = null
    const prompt = this.sendPrompt(turn, turn.child!, content, kind, inputId)
    if (kind === 'steer') {
      // 没有更早的 prompt 会因它返回：发出后的第一条新输出即为消费位置（agy 当场拒绝会在任何输出之前返回；
      // 接受了却没有输出的，由 finishTurn 在它返回后补确认）。
      turn.absorbedSteer = prompt
    } else {
      // 模型不在这里切换：执行中记下的换模型照常留到下一轮开始前下发。
      this.safeEmit('turn_started', { turn_id: `agy:${turn.seq}`, thread_id: this.sessionId })
    }
    return true
  }

  sendInterrupt(): void {
    // 手动压缩期间的 stop/restart/clear：压缩立即以取消结束，原生 /compact 收到 session/cancel，宽限后停掉进程。
    this.cancelCompaction(AGY_COMPACT_INTERRUPTED)
    // 排队中的输入还没进入原生回合，直接丢弃。
    const dropped = this.pending.splice(0).length
    const turn = this.turn
    if (!turn) {
      if (dropped && this.alive && !this.closing) {
        // 输入还排在这一侧（进程还在启动、续接或压缩）：没有原生回合可打断，但 Session 已为它开卡，并把 stop 之后的
        // 下一个 result 当作被打断那一轮的结果。逐条按打断结算，免得下一轮真正的 result 被吞掉。与原生 result 一样异步送达。
        const startedAt = Date.now()
        setImmediate(() => {
          for (let i = 0; i < dropped && this.alive && !this.closing; i++) {
            this.emitResult({ startedAt, ok: false, interrupted: true, usage: null, subtype: 'interrupted', error: '已中断本轮' })
          }
        })
      }
      return
    }
    if (turn.interrupted || turn.settled || !this.alive || this.closing) return
    turn.interrupted = true
    this.cancelAsks(turn)
    if (turn.native) this.cancelNative(turn)
    turn.cancelTimer = setTimeout(() => this.escalateInterrupt(turn), this.timing.interruptGraceMs)
    turn.cancelTimer.unref?.()
    // 回合外唤醒没有 prompt 会以 cancelled 返回：短暂静默即按打断结算；宽限内 agy 仍在输出就停掉进程（escalateInterrupt）。
    if (turn.autonomous) this.armQuiet(turn)
  }

  hasPendingNativeTurn(): boolean { return this.turn !== null }

  /**
   * 提问面板的回答（或拒绝）→ elicitation 响应。只有 agy 的 elicitation 才会经 can_use_tool 发给 Session。
   * 表单装不下的回答（选项题答了选项之外的内容、又没有自由回答字段）抛 `AgyAnswerNotRepresentableError`：什么都不回，
   * 提问仍在等待，由调用方决定——主会话拒绝该提问并以原因收起面板，委派调用的 answer 报错、可以改答。
   */
  sendPermissionResponse(
    requestId: string | number,
    decision: 'allow' | 'deny',
    payload?: { updatedInput?: Record<string, unknown>; denyMessage?: string },
  ): void {
    const key = String(requestId)
    const ask = this.asks.get(key)
    if (!ask) {
      logDiagnostic('agy-process: permission response without a request')
      return
    }
    if (decision === 'deny') {
      this.asks.delete(key)
      ask.child.conn.respond(ask.rpcId, { action: 'decline' })
      this.safeEmit('tool_result', { tool_use_id: ask.toolUseId, content: payload?.denyMessage ?? '已拒绝回答',
        is_error: true, parentToolUseId: null })
      return
    }
    const answers = asRecord(asRecord(payload?.updatedInput)?.answers) ?? {}
    let content: Record<string, unknown>
    try { content = agyElicitationContent(ask.questions, answers) }
    catch (error) {
      if (error instanceof AgyAnswerNotRepresentableError) logDiagnostic('agy-process: question answer not representable')
      throw error
    }
    this.asks.delete(key)
    ask.child.conn.respond(ask.rpcId, { action: 'accept', content })
    this.safeEmit('tool_result', { tool_use_id: ask.toolUseId, content: JSON.stringify({ answers }), is_error: false, parentToolUseId: null })
  }

  sendHookResponse(): void {}

  async kill(timeoutMs = this.timing.stopGraceMs): Promise<void> {
    if (this.exitEmitted) return
    this.closing = true
    this.alive = false
    this.pending.length = 0
    this.clearSubagentQuiet()
    this.settleModelAck(null, new Error('Antigravity CLI 进程已关闭，模型设置未下发'))
    const turn = this.turn
    if (turn) {
      turn.settled = true
      this.clearTurnTimers(turn)
      this.turn = null
    }
    this.cancelAsks(null)
    // 压缩一并结束；要等它所在的进程退出：不能在进程停止后还留着一个写会话的 agy。
    this.cancelCompaction(AGY_COMPACT_STOPPED)
    const deferred = this.deferredExit
    if (deferred) {
      this.deferredExit = null
      clearTimeout(deferred.timer)
    }
    const children = [...this.children]
    for (const child of children) child.expected = true
    const stopped = await Promise.all(children.map(child => child.conn.stop({ stdinMs: timeoutMs, termMs: timeoutMs, killMs: timeoutMs })))
    if (stopped.some(closed => !closed)) {
      const error = new Error(`Antigravity CLI 进程在关闭输入、SIGTERM 与 SIGKILL 后仍未退出（各等待 ${timeoutMs}ms）`)
      logError('agy-process: kill failed', error)
      throw error
    }
    if (deferred) {
      this.emitExit({ ...deferred.payload, expected: true })
      return
    }
    const last = children.at(-1)
    this.emitExit({ code: last?.conn.exitCode ?? null, signal: last?.conn.exitSignal ?? null, expected: true })
  }

  /** 已转入后台、还没结束的命令数（hi、bl 与单聊面板的 ⏳）：来自本进程跟踪的 run_command，不估算。 */
  async backgroundProcessCount(): Promise<number> {
    return this.backgroundCommands.size
  }

  async listModels(): Promise<AgentModel[]> {
    ensureDataDir()
    const models = groupAgyModels(await readAgyModels(this.opts.command, this.spawnEnvironment(), DATA_DIR))
    return models.map(model => ({ id: model.model, model: model.model, displayName: model.display,
      description: 'Antigravity CLI', hidden: false, isDefault: false, defaultReasoningEffort: model.defaultEffort,
      supportedReasoningEfforts: model.efforts.map(reasoningEffort => ({ reasoningEffort, description: '' })) }))
  }

  /**
   * 空闲时立即 `session/set_model`（失败如实报错并保留原模型）。执行中（含压缩）、握手中或进程退役后先记下：目录模型
   * （`isCatalogModel`）立即返回，下一轮之前下发；补录模型 agy 可能不认，空闲时再下发，agy 确认或拒绝后才返回——Session
   * 在此之前显示「确认中」、不保存选择，被拒的模型不会留作下次续接握手的模型。
   */
  async setModelSettings(model: string, effort: AgentReasoningEffort): Promise<void> {
    if (!this.alive || this.closing) throw new Error('Antigravity CLI 进程已关闭')
    if (!isAgyReasoningEffort(effort)) throw new Error(`Antigravity effort 无效: ${String(effort)}`)
    const slug = this.opts.resolveModelSlug(model, effort)
    if (!slug) throw new Error(`Antigravity 模型目录中没有 ${model}/${effort}`)
    assertSafeArg(slug, '模型 ')
    this.settleModelAck(null, new Error('Antigravity 模型设置已被新的选择取代'))
    const previous = { model: this.model, effort: this.effort, slug: this.modelSlug }
    this.model = model
    this.effort = effort
    this.modelSlug = slug
    // 还没建会话（第一条消息之前）时只记下：建会话后、第一条消息之前随 set_model 下发。
    if (!this.openedSessionId && !this.resumedSessionId) return
    const child = this.child
    if (this.turn || this.compaction || !child || child.state !== 'ready' || child.conn.closed || !child.sessionId) {
      if (this.opts.isCatalogModel?.(model, effort)) return
      return this.awaitModelAck(slug)
    }
    try { await this.applyModel(child) }
    catch (error) {
      if (this.modelSlug === slug) {
        this.model = previous.model
        this.effort = previous.effort
        this.modelSlug = previous.slug
      }
      throw error
    }
  }

  /**
   * 主动压缩（`cm`）：在同一会话里发送 `/compact`（实测没有正文，成功以 end_turn 结束；没有「无需压缩」信号）。
   * 还没收到过输入的新会话没有可压缩的内容。成功时发 `context_compacted`（Session 据此结束等待）；stop/kill 让它
   * 立即以取消结束。
   */
  async compactThread(): Promise<void> {
    if (!this.alive || this.closing) throw new Error('Antigravity CLI 进程已关闭，无法压缩上下文')
    if (this.compaction) throw new Error('Antigravity CLI 上下文压缩已在进行中')
    if (this.turn || this.pending.length) throw new Error('Antigravity CLI 正在执行任务，本轮结束后再压缩上下文')
    if (!this.conversationUsed) throw new NothingToCompactError('Antigravity 会话还没有对话内容，无需压缩')
    await new Promise<void>((resolve, reject) => {
      const run: AgyCompaction = {
        child: null, settled: false, nativeDone: false, timer: null,
        resolve: () => { if (!run.settled) { run.settled = true; resolve() } },
        reject: error => { if (!run.settled) { run.settled = true; reject(error) } },
      }
      this.compaction = run
      void this.runCompaction(run)
    })
  }

  private async runCompaction(run: AgyCompaction): Promise<void> {
    try {
      let child: AgyChild
      try { child = await this.ensureChild() }
      catch (error) {
        run.reject(error instanceof Error ? error : new Error(String(error)))
        return
      }
      if (run.settled) return
      await this.applyModel(child)
      if (run.settled) return
      run.child = child
      const result = asRecord(await child.conn.request('session/prompt', {
        sessionId: child.sessionId, prompt: [{ type: 'text', text: '/compact' }],
      }))
      if (run.settled) return
      const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : null
      if (stopReason === 'end_turn') {
        // /compact 之后的 usage_update 报的是压缩这次调用的用量，不是压缩后的上下文：清空，等下一轮的读数。
        this.lastContextTokens = null
        this.safeEmit('context_compacted', { threadId: this.sessionId ?? child.sessionId ?? undefined, phase: 'end', sourceType: 'agy' })
        run.resolve()
      } else if (stopReason === 'cancelled') {
        run.reject(new Error(AGY_COMPACT_INTERRUPTED))
      } else {
        logDiagnostic('agy-process: compaction failed')
        run.reject(new Error(`Antigravity CLI /compact 以 ${stopReason ?? 'MISS'} 结束，上下文未压缩`))
      }
    } catch (error) {
      if (!run.settled) {
        logDiagnostic('agy-process: compaction failed')
        run.reject(new Error(this.requestFailureText('/compact', run.child, error)))
      }
    } finally {
      this.compactionNativeDone(run)
    }
  }

  private compactionNativeDone(run: AgyCompaction): void {
    if (run.nativeDone) return
    run.nativeDone = true
    if (run.timer) clearTimeout(run.timer)
    run.timer = null
    if (this.compaction === run) this.compaction = null
    this.pump()
  }

  /** 取消进行中的压缩：compactThread 立即以 `reason` 结束；原生 /compact 收到 session/cancel，宽限内不结束就停掉进程。 */
  private cancelCompaction(reason: string): void {
    const run = this.compaction
    if (!run) return
    run.reject(new Error(reason))
    const child = run.child
    if (!child || run.nativeDone || run.timer || child.conn.closed) return
    child.conn.notify('session/cancel', { sessionId: child.sessionId })
    run.timer = setTimeout(() => {
      run.timer = null
      if (run.nativeDone || this.closing) return
      // agy 没有按时结束被取消的压缩：停掉这个进程；它退出后才放行排队的输入，下一条消息启动新进程续接本会话。
      this.retireChild(child)
    }, this.timing.interruptGraceMs)
    run.timer.unref?.()
  }

  // ── child lifecycle ────────────────────────────────────────────────

  private spawnEnvironment(): Record<string, string | undefined> {
    const base = scrubAgentHostEnv({ ...process.env, ...this.opts.hostEnv })
    return this.opts.transformEnv ? this.opts.transformEnv(base) : base
  }

  private spawnChild(resumeId: string | null): AgyChild {
    if (resumeId) assertSafeArg(resumeId, '会话 ID ')
    let child: AgyChild | null = null
    const conn = new AgyAcpConnection({
      command: this.opts.command,
      // 与 Lodestar 运行 Claude 的方式一致：普通工具自动放行。
      args: ['acp', '--dangerously-skip-permissions'],
      cwd: this.opts.workDir,
      env: this.spawnEnvironment(),
      closeAfterExitMs: this.timing.closeAfterExitMs,
      handlers: {
        onNotification: (method, params) => { if (child) this.onNotification(child, method, params) },
        onRequest: (id, method, params) => {
          if (child) this.onServerRequest(child, id, method, params)
          else conn.respondError(id, -32601, 'Method not supported by Lodestar')
        },
        onClose: () => { if (child) this.onChildClosed(child) },
      },
    })
    const created: AgyChild = { conn, ready: Promise.resolve(), state: 'starting', sessionId: null, opening: null, sessionParams: null, applied: null, expected: false }
    child = created
    created.ready = this.handshake(created, resumeId)
    created.ready.catch(() => {})
    this.child = created
    this.children.add(created)
    return created
  }

  private async handshake(child: AgyChild, resumeId: string | null): Promise<void> {
    let step = 'initialize'
    const timeout = this.timing.handshakeTimeoutMs
    // 握手用开始时的模型：握手期间新选的模型等握手完成后按 setModelSettings 的规则下发（目录模型下一轮之前，补录模型
    // 等 agy 确认），agy 不认只是这次设置失败，不让启动失败。
    const initial = { slug: this.modelSlug, model: this.model, effort: this.effort }
    try {
      const init = asRecord(await child.conn.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false }, terminal: false,
          // 提问经 elicitation 表单发给客户端；独立服务调用没人回答，不声明。
          ...(this.opts.allowUserInput === false ? {} : { elicitation: { form: {} } }),
        },
      }, timeout))
      let mcpServers: object[]
      try {
        this.mcpServers ??= readAgyProjectMcpServers(this.opts.workDir, this.opts.profile)
        const capabilities = asRecord(asRecord(init?.agentCapabilities)?.mcpCapabilities)
        mcpServers = agyAcpMcpServers(this.mcpServers, { http: capabilities?.http === true, sse: capabilities?.sse === true })
      } catch (error) { throw new AgyStartupConfigError(messageOf(error)) }
      const instructions = this.opts.developerInstructions?.trim()
      child.sessionParams = {
        cwd: this.opts.workDir, mcpServers,
        ...(instructions ? { _meta: { antigravity: { systemPrompt: { append: instructions } } } } : {}),
      }
      // 新会话到这里就算就绪：实测 session/new 即使没收到消息，agy 退出时也会存下一个空的（untitled）会话，
      // 所以等第一条消息前一刻才建（openSession），没发过消息的启动不在 agy 历史里留东西。
      if (resumeId) {
        step = 'session/resume'
        const result = asRecord(await child.conn.request('session/resume', { sessionId: resumeId, ...child.sessionParams }, timeout))
        const returned = typeof result?.sessionId === 'string' ? result.sessionId : null
        if (returned && returned !== resumeId) {
          throw new AgyStartupConfigError('Antigravity CLI 返回的会话与要续接的会话不一致，已停止，避免写入另一个会话')
        }
        child.sessionId = resumeId
        this.captureTier(result)
        step = 'session/set_model'
        // 换进程续接（打断或压缩取消超时之后）先回到旧进程确认过的模型：执行中记下、还没下发的新模型照常由 applyModel
        // 在这一轮之前下发，agy 不认时只让这一轮失败并回到原模型，不让握手失败、结束整个会话。首次续接按握手开始时所选的模型握手。
        const applied = this.initialized && this.confirmedModel ? { ...this.confirmedModel } : initial
        await child.conn.request('session/set_model', { sessionId: child.sessionId, modelId: applied.slug }, timeout)
        child.applied = applied
        this.confirmedModel = applied
      }
      child.state = 'ready'
    } catch (error) {
      child.state = 'failed'
      const reason = error instanceof AgyStartupConfigError ? error.message : this.requestFailureText(HANDSHAKE_STEP[step] ?? step, child, error)
      // 握手失败的进程一律停掉并移出当前进程：不留下仍在运行的 agy，下一次续接也不用等它退出。
      child.expected = true
      if (this.child === child) this.child = null
      void child.conn.stop({ stdinMs: Math.min(1_000, this.timing.stopGraceMs), termMs: this.timing.stopGraceMs, killMs: this.timing.stopGraceMs })
      throw new Error(reason)
    }
  }

  /** 一次请求失败的用户可见说明：原生错误（RPC error）、进程退出、超时或 spawn 失败，附 stderr 末尾几行。 */
  private requestFailureText(what: string, child: AgyChild | null, error: unknown): string {
    const stderr = child ? agyStderrTail(child.conn.stderr) : []
    if (child?.conn.spawnError) return agyFailureText(`Antigravity CLI ${agySpawnFailureText(child.conn.spawnError)}`, stderr)
    if (error instanceof AgyAcpRpcError) return agyFailureText(`Antigravity CLI ${what}失败`, [error.message, ...stderr])
    if (child && (error instanceof AgyAcpClosedError || child.conn.closed)) return this.childExitText(child)
    if (error instanceof AgyAcpTimeoutError) {
      return agyFailureText(`Antigravity CLI ${what}超时（${Math.round(error.timeoutMs / 1000)}s）`, stderr)
    }
    return agyFailureText(`Antigravity CLI ${what}失败：${messageOf(error)}`, stderr)
  }

  private childExitText(child: AgyChild): string {
    const conn = child.conn
    if (conn.spawnError) return agyFailureText(`Antigravity CLI ${agySpawnFailureText(conn.spawnError)}`, agyStderrTail(conn.stderr))
    const status = conn.exitSignal ? `被信号 ${conn.exitSignal} 终止` : `退出码 ${conn.exitCode ?? 'MISS'}`
    return agyFailureText(`Antigravity CLI 已退出（${status}）`, agyStderrTail(conn.stderr))
  }

  /**
   * 当前可用的子进程。没有时（打断后 agy 没按时结束本轮而被停掉）先等旧进程退出——同一会话不能有两个 agy 同时写——
   * 再启动新进程以 session/resume 续接本会话。
   */
  private async ensureChild(): Promise<AgyChild> {
    const current = this.child
    if (current && current.state !== 'failed' && !current.conn.closed) {
      await current.ready
      return current
    }
    const sessionId = this.sessionId ?? this.resumedSessionId
    // 会话还没在 agy 里建出来（第一条消息之前，或上次建会话失败）时新起的进程同样只做 initialize；
    // 已经有过对话却没有会话 ID 则无法续接。
    if (!sessionId && this.conversationUsed) {
      throw new Error('Antigravity CLI 没有可续接的会话 ID，无法在新进程中继续本会话；发送 hi 开始新会话')
    }
    const previous = [...this.children]
    if (previous.length && !await this.waitClosed(previous, this.timing.stopGraceMs * 3 + this.timing.closeAfterExitMs)) {
      throw new Error('Antigravity CLI 旧进程没有按时退出，未启动新进程')
    }
    if (!this.alive || this.closing) throw new Error('Antigravity CLI 进程已关闭')
    if (this.child && this.child.state !== 'failed' && !this.child.conn.closed) {
      // 等旧进程期间别处已经启动了新进程。
      await this.child.ready
      return this.child
    }
    let child: AgyChild
    try { child = this.spawnChild(sessionId) }
    catch (error) { throw new Error(agyFailureText(`Antigravity CLI ${agySpawnFailureText(error)}`)) }
    await child.ready
    return child
  }

  private waitClosed(children: AgyChild[], timeoutMs: number): Promise<boolean> {
    return Promise.all(children.map(child => child.conn.closedWithin(timeoutMs))).then(all => all.every(Boolean))
  }

  /** 让子进程退役（打断或压缩取消后 agy 没有按时结束）：关闭 stdin、SIGTERM、SIGKILL；退不掉才算进程失败。 */
  private retireChild(child: AgyChild): void {
    child.expected = true
    if (this.child === child) {
      this.child = null
      // 后台命令、定时任务与子 Agent 都随这个 agy 进程一起结束（下一条消息新起的进程续接会话，但不接手它们）。
      this.settleDetachedWork('stopped', 'Antigravity CLI 进程已停止')
    }
    const step = Math.min(1_000, this.timing.stopGraceMs)
    void child.conn.stop({ stdinMs: step, termMs: this.timing.stopGraceMs, killMs: this.timing.stopGraceMs }).then(closed => {
      if (!closed && this.alive && !this.closing) this.die(child, 'Antigravity CLI 旧进程在 SIGTERM 与 SIGKILL 后仍未退出')
    })
  }

  private onChildClosed(child: AgyChild): void {
    this.children.delete(child)
    const wasCurrent = this.child === child
    if (wasCurrent) this.child = null
    // 握手中退出：经启动（或续接）失败报告。
    if (child.state === 'starting') return
    if (!this.alive || this.closing) return
    // 当前进程自己退出（打断后自行退出、崩溃）：它的后台命令、定时任务与子 Agent 随之结束，任务卡与 ⏳ 不能停在运行中。
    // 宿主让它退役的在 retireChild 里已经结算过；kill（closing）由 Session 统一收尾。
    if (wasCurrent) this.settleDetachedWork('stopped', 'Antigravity CLI 进程已退出')
    const compaction = this.compaction?.child === child ? this.compaction : null
    if (child.expected) {
      // 宿主让它退出（打断或压缩取消超时）：放行排队的输入，下一条消息启动新进程续接。
      if (compaction) this.compactionNativeDone(compaction)
      this.pump()
      return
    }
    const reason = this.childExitText(child)
    const turn = this.turn?.child === child ? this.turn : null
    if (turn?.interrupted) {
      // 打断后 agy 自己退出：本轮按打断结算，逻辑会话照常可用，下一条消息以 session/resume 续接。
      this.finishTurn(turn)
      return
    }
    if (turn) this.finishTurn(turn, reason)
    if (compaction) compaction.reject(new Error(reason))
    this.die(child, reason)
  }

  /** 逻辑会话结束（非宿主要求）：拒绝后续输入并报告退出原因。 */
  private die(child: AgyChild | null, reason: string): void {
    if (!this.alive) return
    this.alive = false
    this.pending.length = 0
    this.clearSubagentQuiet()
    this.settleModelAck(null, new Error(reason))
    if (this.turn) this.finishTurn(this.turn, reason)
    this.cancelAsks(null)
    this.cancelCompaction(reason)
    for (const other of this.children) {
      other.expected = true
      void other.conn.stop({ stdinMs: 0, termMs: this.timing.stopGraceMs, killMs: this.timing.stopGraceMs })
    }
    logDiagnostic('agy-process: unexpected process exit')
    this.safeEmit('error', new Error(reason))
    this.emitExit({ code: child?.conn.exitCode ?? null, signal: child?.conn.exitSignal ?? null, expected: false, reason })
  }

  /**
   * 启动就失败：原因经启动失败报告；调用方停止进程时再发 exit，避免同一故障报两次。还有等着的输入（委派调用先送输入
   * 再等启动）时逐条以同一原因结算。
   */
  private failStartup(child: AgyChild | null, reason: string): void {
    if (!this.alive) return
    this.alive = false
    this.settleModelAck(null, new Error(reason))
    const dropped = this.pending.splice(0).length
    for (const other of this.children) {
      other.expected = true
      void other.conn.stop({ stdinMs: 0, termMs: this.timing.stopGraceMs, killMs: this.timing.stopGraceMs })
    }
    if (dropped) {
      const startedAt = Date.now()
      const error = reason.replace(/^Antigravity CLI\s*/, '')
      setImmediate(() => {
        for (let i = 0; i < dropped; i++) {
          this.emitResult({ startedAt, ok: false, interrupted: false, usage: null, subtype: 'error', error })
        }
      })
    }
    const payload = { code: child?.conn.exitCode ?? null, signal: child?.conn.exitSignal ?? null, reason }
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
    if (!this.alive || this.closing || this.compaction) return
    // 没有排队的输入：空闲（或回合还在进行）时补发执行中记下的模型。
    if (!this.pending.length) {
      this.applyModelWhenIdle()
      return
    }
    const current = this.turn
    if (current) {
      // 回合外唤醒期间排队的新输入（Session 已为它开好卡）：并入这次唤醒，以它的 prompt 返回为结束。
      if (this.canAbsorb(current) && current.absorbing === 0 && !current.prompts.some(prompt => !prompt.resolved)) {
        void this.absorbIntoWake(current, this.pending.shift()!, 'turn', null)
      }
      return
    }
    if (!this.ready) {
      this.sendInitialize()
      return
    }
    // 握手完成后 initialize 会再 pump 一次。
    if (!this.initialized) return
    const input = this.pending.shift()!
    this.clearSubagentQuiet()
    const turn = this.newTurn(null, false)
    this.turn = turn
    void this.startTurn(turn, input)
  }

  private newTurn(child: AgyChild | null, autonomous: boolean): AgyTurn {
    return {
      seq: ++this.turnSeq, child, startedAt: Date.now(), native: autonomous, autonomous, absorbing: 0, absorbedSteer: null,
      inferSubagentsDone: false,
      prompts: [], interrupted: false,
      settled: false, cancelTimer: null, quietTimer: null, textFlushTimer: null, textBlock: null, markerTail: '', blockSeq: 0,
      thinking: false, thoughtChars: 0,
      batchEndPending: false, itemSeq: 0, tools: new Map(),
    }
  }

  /**
   * 回合外的输出（常驻命令结束、cron 触发、回合外启动的子 Agent 回报后 agy 自行唤醒；实测此时没有 prompt，输出照常经
   * session/update 推来，也没有结束信号）：另开一轮承载它。先发 `scheduled_turn_input`（Session 据此开唤醒卡），再发
   * `turn_started`；一段时间没有新输出即结束（见 onAutonomousQuiet）。
   */
  private startAutonomousTurn(child: AgyChild): AgyTurn {
    this.clearSubagentQuiet()
    const turn = this.newTurn(child, true)
    this.turn = turn
    this.lastResult = emptyResult()
    this.lastUsage = null
    const hint = this.wakeHint && Date.now() - this.wakeHint.at <= AGY_WAKE_GRACE_MS ? this.wakeHint : null
    this.wakeHint = null
    turn.inferSubagentsDone = !hint
    const schedule = [...this.activeSchedules.values()].at(-1)
    const trigger = hint?.trigger ?? (schedule ? 'scheduled_wakeup' : 'bg_task_resume')
    const text = hint?.text ?? (schedule ? (schedule.prompt ?? schedule.description) : 'Antigravity CLI 自行唤醒，继续处理后台工作')
    this.safeEmit('scheduled_turn_input', { text, promptId: `agy:${turn.seq}`, trigger })
    this.safeEmit('turn_started', { turn_id: `agy:${turn.seq}`, thread_id: this.sessionId })
    return turn
  }

  /**
   * 回合外唤醒的结束判定：每次有新输出就重新计时；打断后只等一小会儿。并入了用户输入（有 prompt）的唤醒改以 prompt
   * 返回为结束，不再计时。
   */
  private armQuiet(turn: AgyTurn): void {
    if (!turn.autonomous || turn.settled || turn.prompts.length) return
    if (turn.quietTimer) clearTimeout(turn.quietTimer)
    // 本轮刚交给后台的工作结束后会另行唤醒汇报，可以先收卡。普通工具之间、仅有常驻服务时都可能还在等下一步模型输出。
    const waiting = [...this.backgroundCommands].some(([id, task]) => !task.daemon && turn.tools.has(id))
      || [...this.subagents.values()].some(task => !task.settled && task.wakeSeq === turn.seq)
    const quiet = waiting ? Math.min(this.timing.backgroundQuietMs, this.timing.autonomousQuietMs) : this.timing.autonomousQuietMs
    const ms = turn.interrupted ? Math.min(quiet, this.timing.detachGraceMs) : quiet
    turn.quietTimer = setTimeout(() => this.onAutonomousQuiet(turn), ms)
    turn.quietTimer.unref?.()
  }

  private onAutonomousQuiet(turn: AgyTurn): void {
    turn.quietTimer = null
    if (turn.settled || this.turn !== turn || turn.prompts.length) return
    // 正在把用户输入并入这次唤醒（读附件中）：等它发出，之后以那个 prompt 为准。
    if (turn.absorbing > 0) {
      this.armQuiet(turn)
      return
    }
    if (!turn.interrupted) {
      // 等人回答的提问、还在前台执行的工具：这一轮还没完。
      const asking = [...this.asks.values()].some(ask => ask.turn === turn)
      const running = [...turn.tools.values()].some(tool => tool.emitted && !tool.closed && !tool.hidden)
      if (asking || running) {
        this.armQuiet(turn)
        return
      }
    } else {
      this.autonomousStoppedAt = Date.now()
    }
    this.finishTurn(turn)
  }

  private clearTurnTimers(turn: AgyTurn): void {
    if (turn.cancelTimer) clearTimeout(turn.cancelTimer)
    turn.cancelTimer = null
    if (turn.quietTimer) clearTimeout(turn.quietTimer)
    turn.quietTimer = null
    this.clearTextFlush(turn)
    for (const tool of turn.tools.values()) this.clearDetach(tool)
  }

  private async startTurn(turn: AgyTurn, input: { text: string; files: string[] }): Promise<void> {
    let child: AgyChild
    try {
      child = await this.ensureChild()
    } catch (error) {
      if (this.turn !== turn || turn.settled) return
      // 换进程续接失败：悄悄开新会话会丢掉上下文，如实报告并结束会话。
      const reason = messageOf(error)
      this.finishTurn(turn, reason)
      this.die(null, reason)
      return
    }
    if (this.turn !== turn || turn.settled) return
    turn.child = child
    const content = await agyPromptContent(input.text, input.files)
    if (this.turn !== turn || turn.settled) return
    if (turn.interrupted) {
      this.finishTurn(turn)
      return
    }
    if (!child.sessionId) {
      try { await this.openSession(child) }
      catch (error) {
        // 没建成会话：停掉这个进程，下一条消息起新进程再建——本轮已按打断结算之后才迟到的失败也一样，不留作当前进程。
        if (!child.expected) this.retireChild(child)
        if (this.turn !== turn || turn.settled) return
        // 本轮如实报错（登录、地区等提示同启动失败）。
        this.finishTurn(turn, messageOf(error))
        return
      }
      if (this.turn !== turn || turn.settled) return
      // 建会话期间被打断：会话留在这个进程里，下一条消息直接用它。
      if (turn.interrupted) {
        this.finishTurn(turn)
        return
      }
    }
    try { await this.applyModel(child) }
    catch (error) {
      if (this.turn !== turn || turn.settled) return
      // 新模型没能下发：不悄悄用旧模型跑这一轮，报错并回到实际在用的模型。
      if (child.applied) {
        this.model = child.applied.model
        this.effort = child.applied.effort
        this.modelSlug = child.applied.slug
      }
      this.finishTurn(turn, messageOf(error))
      return
    }
    if (this.turn !== turn || turn.settled) return
    if (turn.interrupted) {
      this.finishTurn(turn)
      return
    }
    turn.native = true
    this.conversationUsed = true
    const publishing = !this.sessionId && !!this.unpublishedSessionId
    if (publishing) {
      // 新会话收到第一条输入，此后才算可续接；turn_started 与 init 携带它，Session 与委派调用据此保存会话。
      this.sessionId = this.unpublishedSessionId
      this.unpublishedSessionId = null
    }
    this.lastResult = emptyResult()
    this.lastUsage = null
    this.lastModel = this.model
    this.lastEffort = this.effort
    // 先把 prompt 发出去再宣布回合开始：Session 在 turn_started 时就会把执行中追加的消息交给 steerUserText。
    this.sendPrompt(turn, child, content, 'turn', null)
    this.safeEmit('turn_started', { turn_id: `agy:${turn.seq}`, thread_id: this.sessionId })
    if (publishing) this.safeEmit('init', { session_id: this.sessionId, raw: null })
  }

  /**
   * 新会话在第一条消息前一刻才在 agy 里建（session/new）：之前的启动、停止、压缩、换模型都不会留下空会话。
   * 同一个 agy 进程同一时间只建一个会话：前一轮在 session/new 途中被打断（宽限到期也不停进程），下一轮等这次的结果，
   * 不再另建——否则迟到的结果会把后来建的会话改掉，之后的轮次写进没有历史、没下发模型的会话。
   */
  private openSession(child: AgyChild): Promise<void> {
    return child.opening ??= this.createSession(child).finally(() => { child.opening = null })
  }

  private async createSession(child: AgyChild): Promise<void> {
    let result: Record<string, unknown> | null
    try {
      result = asRecord(await child.conn.request('session/new', child.sessionParams ?? { cwd: this.opts.workDir, mcpServers: [] },
        this.timing.handshakeTimeoutMs))
    } catch (error) {
      throw new Error(this.requestFailureText('新建会话', child, error))
    }
    const id = typeof result?.sessionId === 'string' ? result.sessionId.trim() : ''
    if (!AGY_SAFE_ARG.test(id)) throw new Error('Antigravity CLI 新建会话失败：没有返回有效的会话 ID')
    child.sessionId = id
    // 已经被换掉的旧进程迟到的结果不能顶替当前进程的会话。
    if (this.child === child) this.unpublishedSessionId = id
    this.captureTier(result)
  }

  /** session/new、session/resume 返回的账号档位（`_meta.antigravity.tier.name`，如「Google AI Ultra」）。 */
  private captureTier(result: Record<string, unknown> | null): void {
    const tier = asRecord(asRecord(asRecord(result?._meta)?.antigravity)?.tier)
    if (typeof tier?.name !== 'string' || !tier.name.trim()) return
    this.tierName = tier.name.trim()
    // 额度快照随下一次读取带出档位（额度路径自己不开 ACP 会话，免得留下空会话）。
    rememberAgyTier(this.opts.command, this.tierName)
  }

  /** 模型或档位换过还没下发时先 `session/set_model`。 */
  private async applyModel(child: AgyChild): Promise<void> {
    const target = { slug: this.modelSlug, model: this.model, effort: this.effort }
    if (child.applied?.slug === target.slug) {
      child.applied = target
      this.confirmedModel = target
      if (!this.turn?.native) {
        this.lastModel = target.model
        this.lastEffort = target.effort
      }
      this.settleModelAck(target.slug, null)
      return
    }
    try {
      await child.conn.request('session/set_model', { sessionId: child.sessionId, modelId: target.slug }, this.timing.controlTimeoutMs)
    } catch (error) {
      const failure = new Error(this.requestFailureText(`切换模型 ${target.slug} `, child, error))
      this.settleModelAck(target.slug, failure)
      throw failure
    }
    child.applied = target
    this.confirmedModel = target
    if (!this.turn?.native) {
      this.lastModel = target.model
      this.lastEffort = target.effort
    }
    this.settleModelAck(target.slug, null)
  }

  /** 记下的模型等空闲时下发（见 applyModelWhenIdle），下发结果才是 setModelSettings 的结果。 */
  private awaitModelAck(slug: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.modelAck = { slug, applying: false, resolve, reject }
      this.applyModelWhenIdle()
    })
  }

  /** 结清等待下发的模型设置；`slug` 为 null 时不论哪个模型（进程关闭、被新的选择取代）。 */
  private settleModelAck(slug: string | null, error: Error | null): void {
    const ack = this.modelAck
    if (!ack || slug !== null && ack.slug !== slug) return
    this.modelAck = null
    if (error) ack.reject(error)
    else ack.resolve()
  }

  /**
   * 空闲（本轮、压缩、握手都已结束）时下发记下的模型。当前进程已退役（打断超时）就先起新进程续接本会话——下一条消息
   * 本来也要这样做；会话还没在 agy 里建出来时无处下发，只记下（与第一条消息之前相同）。下发失败回到 agy 实际在用的模型。
   */
  private applyModelWhenIdle(): void {
    const ack = this.modelAck
    if (!ack || ack.applying) return
    ack.applying = true
    // 下一个微任务再看：本轮因进程退出而结束时，紧接着的 die 先结清这次确认，不为它另起进程。
    void Promise.resolve().then(async () => {
      try {
        if (this.modelAck !== ack || this.turn || this.compaction || this.pending.length || !this.initialized
          || !this.alive || this.closing) return
        const child = await this.ensureChild()
        // 期间开始的新一轮（或压缩）在发 prompt 之前自己下发，applyModel 结清这次确认。
        if (this.modelAck !== ack || this.turn || this.compaction) return
        if (!child.sessionId) this.settleModelAck(ack.slug, null)
        else await this.applyModel(child)
      } catch (error) {
        if (this.modelSlug === ack.slug && this.confirmedModel) {
          this.model = this.confirmedModel.model
          this.effort = this.confirmedModel.effort
          this.modelSlug = this.confirmedModel.slug
        }
        if (this.modelAck === ack) this.settleModelAck(ack.slug, error instanceof Error ? error : new Error(String(error)))
      } finally {
        ack.applying = false
      }
    })
  }

  private sendPrompt(turn: AgyTurn, child: AgyChild, content: object[], kind: AgyPrompt['kind'], inputId: string | null): AgyPrompt {
    const prompt: AgyPrompt = { seq: ++this.promptSeq, kind, inputId, resolved: false, consumed: kind === 'turn',
      usage: null, stopReason: null, error: null }
    turn.prompts.push(prompt)
    // 响应按线上顺序同步处理：较早 prompt 的响应（追加确认）必须先于同一批输出里属于新 prompt 的正文与工具。
    child.conn.call('session/prompt', { sessionId: child.sessionId, prompt: content },
      (error, result) => this.onPromptDone(turn, prompt, error ? null : asRecord(result), error))
    return prompt
  }

  private onPromptDone(turn: AgyTurn, prompt: AgyPrompt, result: Record<string, unknown> | null, error: unknown): void {
    if (prompt.resolved) return
    prompt.resolved = true
    if (turn.settled || this.turn !== turn) return
    if (error !== null) {
      // 进程结束：由 onChildClosed 结算本轮。
      if (error instanceof AgyAcpClosedError) return
      prompt.error = this.requestFailureText('本轮', turn.child, error)
      if (prompt.kind === 'steer' && !prompt.consumed) {
        // 追加没有被 agy 接受：如实告诉群里，不重发；带上 inputId，Session 据此结清这条追加（不再报「缺少确认」）。
        this.safeEmit('turn_input_error', { error: prompt.error.replace(/^Antigravity CLI\s*/, ''),
          ...(prompt.inputId ? { inputId: prompt.inputId } : {}) })
      }
    } else {
      prompt.stopReason = typeof result?.stopReason === 'string' ? result.stopReason : null
      prompt.usage = agyUsage(result?.usage)
    }
    if (turn.prompts.some(other => !other.resolved)) {
      // 回合中追加：较早的 prompt 在新 prompt 到达时就结束，之后的工作与回复属于最新的 prompt。只有正常结束（让出）的
      // prompt 才确认下一条追加；以错误返回的（例如当场被拒的追加）没有让出什么，下一条追加由它自己的响应结算。
      const next = error === null
        ? turn.prompts.find(other => other.seq > prompt.seq && other.kind === 'steer' && !other.consumed && !other.resolved) : undefined
      if (next) this.consumeSteer(turn, next)
      if (turn.interrupted) this.cancelNative(turn)
      return
    }
    if (turn.autonomous && !turn.interrupted && turn.prompts.every(other => other.kind === 'steer' && other.error && !other.consumed)) {
      // 并入唤醒的追加被 agy 当场拒绝（已经报过未送达）：这次唤醒照旧，仍按静默期结束，不当作出错。
      turn.prompts.length = 0
      turn.absorbedSteer = null
      this.armQuiet(turn)
      return
    }
    this.finishTurn(turn)
  }

  private consumeSteer(turn: AgyTurn, prompt: AgyPrompt): void {
    if (prompt.consumed) return
    prompt.consumed = true
    // 之前的正文留在旧卡：先收尾当前段落，追加之后的输出另起一段。
    this.closeText(turn)
    turn.thinking = false
    turn.batchEndPending = true
    if (prompt.inputId) this.safeEmit('user_input_consumed', { inputId: prompt.inputId })
  }

  /** 追加之后第一个新的 Agent 条目（正文段、思考、工具、提问、计划）标出输入区段结束。 */
  private markBatchEnd(turn: AgyTurn): void {
    if (!turn.batchEndPending) return
    turn.batchEndPending = false
    this.safeEmit('input_batch_end', { itemId: `agy:${turn.seq}:item${++turn.itemSeq}` })
  }

  private cancelNative(turn: AgyTurn): void {
    const child = turn.child
    if (!child || child.conn.closed || !child.sessionId) return
    child.conn.notify('session/cancel', { sessionId: child.sessionId })
  }

  /** session/cancel 后宽限内没有结束本轮：本轮按打断结算，停掉这个进程，下一条消息启动新进程以 session/resume 续接。 */
  private escalateInterrupt(turn: AgyTurn): void {
    turn.cancelTimer = null
    if (turn.settled || this.turn !== turn) return
    const child = turn.child
    if (turn.native && child && !child.conn.closed) this.retireChild(child)
    this.finishTurn(turn)
  }

  private finishTurn(turn: AgyTurn, failure?: string): void {
    if (turn.settled) return
    turn.settled = true
    if (this.turn === turn) this.turn = null
    if (turn.cancelTimer) clearTimeout(turn.cancelTimer)
    turn.cancelTimer = null
    if (turn.quietTimer) clearTimeout(turn.quietTimer)
    turn.quietTimer = null
    this.closeText(turn)
    turn.thinking = false
    // 已经被 agy 处理过的追加（它自己的 prompt 已返回）补上消费确认，免得 Session 报「缺少原生处理位置确认」。
    for (const prompt of turn.prompts) {
      if (prompt.kind === 'steer' && prompt.resolved && !prompt.error) this.consumeSteer(turn, prompt)
    }
    // 被 agy 当场拒绝的追加（没有进入本轮）不决定本轮的结果，也不参与用量。
    const accepted = turn.prompts.filter(prompt => !(prompt.kind === 'steer' && prompt.error && !prompt.consumed))
    const last = accepted.at(-1) ?? turn.prompts.at(-1)
    const interrupted = !failure && (turn.interrupted || last?.stopReason === 'cancelled')
    // 回合外唤醒没有 prompt（也就没有结束原因）：没出错、没被打断即为完成；并入了用户输入的唤醒按那个 prompt 的结果。
    const ok = !failure && !interrupted && (last ? !last.error && last.stopReason === 'end_turn' : turn.autonomous)
    for (const tool of turn.tools.values()) {
      if (tool.emitted && !tool.closed && !tool.hidden) {
        // prompt 正常结束时还在运行的命令或定时任务已经在后台（常驻命令、cron）：转为后台任务或定时登记，不是失败。
        if (tool.detach && !failure && !interrupted) {
          this.detachTool(tool)
          continue
        }
        this.clearDetach(tool)
        tool.closed = true
        this.safeEmit('tool_result', { tool_use_id: tool.id, content: interrupted ? '已中断' : '本轮结束时工具仍未完成',
          is_error: true, parentToolUseId: null })
      }
      // 本轮的工具（含提问、步骤清单）迟到的更新不再开新行，也不在回合外开唤醒卡。
      const state = this.detachedTools.get(tool.id)
      if (state !== 'command' && state !== 'schedule') this.rememberTool(tool.id, 'done')
    }
    // ACP 让有 prompt 的回合开到非守护的后台工作（含子 Agent）结束为止：这类回合（含并入了用户输入的唤醒）结束时，
    // 还没结算的子 Agent（含之前回合外唤醒里启动的）都已结束。纯唤醒自己没有这个保证：它启动的子 Agent 留着，等之后
    // 一次说不出别的来由的唤醒（子 Agent 结束会唤醒主 Agent）结束时按推断结算，并在摘要里写明是推断。
    if (!turn.autonomous || turn.prompts.length) this.settleSubagents(interrupted ? 'stopped' : ok ? 'completed' : 'failed')
    else if (turn.inferSubagentsDone) this.settleSubagents('completed', turn.seq, AGY_SUBAGENT_INFERRED_DONE)
    // 本轮期间结束的后台命令、触发的定时任务已在本轮里处理：不能拿来说明之后另一次唤醒的来由。
    this.wakeHint = null
    this.cancelAsks(turn)
    // 每个 prompt 都有用量才是完整的一轮；缺任何一个（崩溃、打断前就失败的请求）都显示 MISS，不能把缺失算成 0。
    // 回合外唤醒没有 prompt 响应，ACP 不报它的用量：唤醒（含并入了用户输入的）整轮为 MISS，不拿部分 prompt 充数。
    const usage = !turn.autonomous && accepted.length && accepted.every(prompt => prompt.usage)
      ? sumTurnUsage(accepted.map(prompt => prompt.usage!)) : null
    this.lastUsage = usage
    if (usage) this.lastTotalUsage = sumUsage(this.lastTotalUsage, usage)
    let error: string | null = null
    if (!ok) {
      error = failure ?? last?.error ?? (interrupted ? 'Antigravity CLI 已中断本轮' : stopReasonText(last?.stopReason ?? null))
      // Session 显示为「⚠️ Antigravity <原因>」，原因里不再重复后端名。
      error = error.replace(/^Antigravity CLI\s*/, '')
    }
    const subtype = ok ? 'success' : interrupted ? 'interrupted' : last?.stopReason && !last.error && !failure ? last.stopReason : 'error'
    this.emitResult({ startedAt: turn.startedAt, ok, interrupted, usage, subtype, error })
    this.pump()
  }

  private emitResult(result: { startedAt: number; ok: boolean; interrupted: boolean; usage: CodexUsage | null; subtype: string; error: string | null }): void {
    const { ok, usage, subtype, error } = result
    this.lastResult = { ...emptyResult(), duration_ms: Date.now() - result.startedAt, num_turns: 1, usage, subtype, is_error: !ok }
    if (usage || this.lastTotalUsage) {
      this.safeEmit('token_usage', { usage, totalUsage: this.lastTotalUsage, contextWindow: this.lastContextWindow,
        threadId: this.sessionId ?? undefined })
    }
    this.safeEmit('result', {
      subtype, is_error: !ok, duration_ms: this.lastResult.duration_ms, usage,
      ...(error ? { error, errors: [error] } : {}),
      checkpoint: null,
    })
  }

  // ── session/update ─────────────────────────────────────────────────

  private onNotification(child: AgyChild, method: string, params: unknown): void {
    if (method !== 'session/update') {
      logDiagnostic('agy-process: unknown notification')
      return
    }
    const record = asRecord(params)
    const update = asRecord(record?.update)
    if (!update || typeof update.sessionUpdate !== 'string') {
      logDiagnostic('agy-process: malformed session update')
      return
    }
    // 退役中的进程、别的会话的通知都不算。
    if (child !== this.child || (child.sessionId && typeof record?.sessionId === 'string' && record.sessionId !== child.sessionId)) return
    try { this.onSessionUpdate(child, update) }
    catch (error) { logError('agy-process: session update handling failed', error) }
  }

  private onSessionUpdate(child: AgyChild, update: Record<string, unknown>): void {
    const kind = update.sessionUpdate as string
    if (kind === 'usage_update') {
      this.onUsageUpdate(update)
      const active = this.turn && !this.turn.settled && (this.turn.child === null || this.turn.child === child) ? this.turn : null
      // 一次模型调用结束（实测 agy 在每步正文流式输出结束后发 usage_update）：立即收尾当前正文段，使后台命令、定时任务或子 Agent
      // 继续占着 prompt 等待时过渡回复马上写入卡片，不等整轮结束；回合外唤醒同时重新计时；回合外若有纯唤醒子 Agent 则静默后推断结算。
      if (active) {
        this.closeText(active)
        if (active.autonomous) this.armQuiet(active)
      } else if (!this.turn || this.turn.settled) {
        this.onSilentWakeActivity()
      }
      return
    }
    if (kind === 'available_commands_update' || kind === 'config_option_update' || kind === 'current_mode_update'
      || kind === 'session_info_update' || kind === 'user_message_chunk') return
    if (kind !== 'agent_message_chunk' && kind !== 'agent_thought_chunk' && kind !== 'tool_call'
      && kind !== 'tool_call_update' && kind !== 'plan') {
      logDiagnostic('agy-process: unknown session update')
      return
    }
    // 已转入后台的命令、已登记的定时任务：它们的结束与本轮无关（可能在之后的回合或回合之外到达）。
    if ((kind === 'tool_call' || kind === 'tool_call_update') && this.onDetachedToolUpdate(update)) return
    let turn = this.turn && !this.turn.settled ? this.turn : null
    if (turn && turn.child !== null && turn.child !== child) {
      logDiagnostic('agy-process: output from a replaced process')
      return
    }
    if (!turn) {
      if (!this.isWakeOutput(kind, update)) {
        if (kind === 'agent_thought_chunk') this.onSilentWakeActivity()
        return
      }
      if (this.compaction || !this.alive || this.closing) {
        // 压缩期间的输出属于 /compact；进程正在停止。
        logDiagnostic('agy-process: output outside a turn')
        return
      }
      if (Date.now() - this.autonomousStoppedAt < this.timing.interruptGraceMs) {
        // 刚被 stop 的唤醒没有理会 session/cancel 还在继续：停掉进程，下一条消息起新进程续接会话。
        logDiagnostic('agy-process: output continued after stop')
        this.autonomousStoppedAt = 0
        this.retireChild(child)
        return
      }
      turn = this.startAutonomousTurn(child)
    }
    // 并入唤醒的追加：它发出后的第一条新输出就是消费位置，先确认（Session 据此换卡），这条输出写进新卡。
    const absorbed = turn.absorbedSteer
    if (absorbed) {
      turn.absorbedSteer = null
      if (!absorbed.error) this.consumeSteer(turn, absorbed)
    }
    // 用户消息的回合还在等进程、附件或建会话（prompt 还没发出）时到来的唤醒输出，也显示在这一轮的卡片里。
    switch (kind) {
      case 'agent_message_chunk': this.onMessageChunk(turn, update); break
      case 'agent_thought_chunk': this.onThoughtChunk(turn, update); break
      case 'tool_call': this.onToolCall(turn, update); break
      case 'tool_call_update': this.onToolCall(turn, update); break
      case 'plan': this.onPlan(turn, update); break
    }
    if (turn.autonomous) this.armQuiet(turn)
  }

  /**
   * 回合之外到达、值得开一张唤醒卡的输出：有内容的正文、新工具、计划。只有思考（之后可能什么也不做）不开卡，
   * 等第一条看得见的输出；迟到的旧工具更新也不算。
   */
  private isWakeOutput(kind: string, update: Record<string, unknown>): boolean {
    if (kind === 'agent_thought_chunk') return false
    if (kind === 'agent_message_chunk') return !!this.chunkText(update)
    if (kind === 'plan') return Array.isArray(update.entries) && update.entries.length > 0
    const id = typeof update.toolCallId === 'string' ? update.toolCallId.trim() : ''
    if (!id || this.detachedTools.has(id)) {
      logDiagnostic('agy-process: late tool update outside a turn')
      return false
    }
    return true
  }

  /** 记下已经收尾（或转入后台、登记定时）的工具；只保留最近的已结束记录，进行中的不丢。 */
  private rememberTool(id: string, state: 'command' | 'schedule' | 'done'): void {
    this.detachedTools.delete(id)
    this.detachedTools.set(id, state)
    if (this.detachedTools.size <= 1024) return
    for (const [key, value] of this.detachedTools) {
      if (this.detachedTools.size <= 768) break
      if (value === 'done') this.detachedTools.delete(key)
    }
  }

  /**
   * 已提前收尾的工具的更新。后台命令结束（completed/failed）时结算它的后台任务行：失败且没有输出的是被终止（manage_task
   * kill、打断），按停止结算；完成但退出码非零的按失败结算。定时任务结束（一次性定时触发、cron 次数用完、被取消）只记下唤醒来由。
   */
  private onDetachedToolUpdate(update: Record<string, unknown>): boolean {
    const id = typeof update.toolCallId === 'string' ? update.toolCallId.trim() : ''
    const state = id ? this.detachedTools.get(id) : undefined
    if (!state) return false
    const status = typeof update.status === 'string' ? update.status : ''
    if (state === 'done' || (status !== 'completed' && status !== 'failed')) return true
    this.rememberTool(id, 'done')
    // 只有回合之外的结束才会紧接着一次自行唤醒；回合里的由这一轮自己处理（finishTurn 也会清掉来由）。
    const outside = !this.turn || this.turn.settled
    if (!outside && this.turn) this.closeText(this.turn)
    if (state === 'command') {
      const entry = this.backgroundCommands.get(id)
      this.backgroundCommands.delete(id)
      if (!outside && this.turn) this.armQuiet(this.turn)
      const output = agyToolOutput(update)
      const exitCode = asRecord(update.rawOutput)?.exit_code
      const result: 'completed' | 'failed' | 'stopped' = status === 'failed'
        ? (output.trim() ? 'failed' : 'stopped')
        : typeof exitCode === 'number' && exitCode !== 0 ? 'failed' : 'completed'
      this.safeEmit('bg_task_settled', { task_id: id, tool_use_id: id, status: result,
        summary: output.trim() ? output : result === 'stopped' ? '已终止' : '' })
      if (entry && result !== 'stopped' && outside) {
        this.wakeHint = { at: Date.now(), trigger: 'bg_task_resume', text: `后台命令结束：${entry.description}` }
        // 命令自己结束带来的唤醒是新的一次，不是刚被 stop 的唤醒没理会取消。
        this.autonomousStoppedAt = 0
      }
      return true
    }
    const schedule = this.activeSchedules.get(id)
    this.activeSchedules.delete(id)
    if (status === 'failed') {
      // 登记后才失败（多半是被 manage_task 取消）：登记那一刻的说明仍然属实，只记诊断。
      logDiagnostic('agy-process: registered schedule ended without firing')
    } else if (schedule && outside) {
      this.wakeHint = { at: Date.now(), trigger: 'scheduled_wakeup', text: schedule.prompt ?? `定时任务触发：${schedule.description}` }
      this.autonomousStoppedAt = 0
    }
    return true
  }

  /** run_command 与 schedule：工具出现后开始计时，到点仍在运行就转入后台（见 detachTool）。 */
  private armDetach(tool: AgyTool): void {
    const input = tool.input ?? {}
    let delay: number
    if (tool.name === 'schedule') {
      const prompt = typeof input.Prompt === 'string' && input.Prompt.trim() ? input.Prompt.trim() : null
      tool.detach = { kind: 'schedule', timer: null, description: agyScheduleDescription(input),
        daemon: input.IsDaemon === true, prompt }
      delay = this.timing.detachGraceMs
    } else if (AGY_TOOL_RULES.shellName.test(tool.name) && pickString(input, AGY_TOOL_RULES.commandKeys) !== undefined
      && input.WaitMsBeforeAsync !== undefined) {
      tool.detach = { kind: 'command', timer: null, description: agyCommandDescription(input), daemon: input.IsDaemon === true, prompt: null }
      delay = agyCommandWaitMs(input) + this.timing.detachGraceMs
    } else {
      return
    }
    const detach = tool.detach
    detach.timer = setTimeout(() => {
      detach.timer = null
      this.detachTool(tool)
    }, delay)
    detach.timer.unref?.()
  }

  private clearDetach(tool: AgyTool): void {
    if (tool.detach?.timer) clearTimeout(tool.detach.timer)
    if (tool.detach) tool.detach.timer = null
  }

  /**
   * 到点仍在运行：工具行以「已转入后台」收尾（模型这时也已拿到「转入后台」的结果，它之后的工作不再等这个工具），
   * 命令改由任务卡的后台任务行跟踪（⏳），定时任务记为已登记。之后它的结束经 onDetachedToolUpdate 结算。
   */
  private detachTool(tool: AgyTool): void {
    const detach = tool.detach
    if (!detach || tool.closed) return
    this.clearDetach(tool)
    tool.closed = true
    if (detach.kind === 'command') {
      this.rememberTool(tool.id, 'command')
      this.backgroundCommands.set(tool.id, { description: detach.description, daemon: detach.daemon })
      this.safeEmit('tool_result', { tool_use_id: tool.id, parentToolUseId: null, is_error: false,
        content: detach.daemon ? '已转入后台常驻运行，结束后在任务卡结算' : '已转入后台运行，结束后在任务卡结算' })
      this.safeEmit('bg_task_started', {
        task_id: tool.id, tool_use_id: tool.id, task_type: 'local_bash', description: detach.description,
        ...(detach.daemon ? { daemon: true } : {}),
      })
      this.safeEmit('bg_task_updated', {
        task_id: tool.id, patch: { is_backgrounded: true, ...(detach.daemon ? { daemon: true } : {}) },
      })
      if (this.turn && !this.turn.settled) {
        this.armTextFlush(this.turn)
        this.armQuiet(this.turn)
      }
      return
    }
    this.rememberTool(tool.id, 'schedule')
    this.activeSchedules.set(tool.id, { description: detach.description, prompt: detach.prompt })
    this.safeEmit('tool_result', { tool_use_id: tool.id, parentToolUseId: null, is_error: false,
      content: `已登记：${detach.description}，到时 Antigravity 会自行继续` })
    if (this.turn && !this.turn.settled) this.armTextFlush(this.turn)
  }

  /**
   * 结算还没结束的子 Agent（ACP 不报子 Agent 何时结束，只能按包含它的回合判断）。给了 `beforeWakeSeq` 时只结算在
   * 更早的纯唤醒里启动的（见 finishTurn 的推断结算）。
   */
  private settleSubagents(status: 'completed' | 'failed' | 'stopped', beforeWakeSeq?: number, summary = ''): void {
    for (const [taskId, subagent] of this.subagents) {
      if (beforeWakeSeq !== undefined && (subagent.wakeSeq === null || subagent.wakeSeq >= beforeWakeSeq)) continue
      if (!subagent.settled) this.safeEmit('bg_task_settled', { task_id: taskId, tool_use_id: taskId, status, summary })
      this.subagents.delete(taskId)
    }
    if (![...this.subagents.values()].some(subagent => !subagent.settled && subagent.wakeSeq !== null)) {
      this.clearSubagentQuiet()
    }
  }

  private clearSubagentQuiet(): void {
    if (this.subagentQuietTimer) clearTimeout(this.subagentQuietTimer)
    this.subagentQuietTimer = null
  }

  /** 回合外出现了思考或用量更新（却没开唤醒卡）：若存在纯唤醒启动的子 Agent，静默后按已完成结算，避免永久悬在 running。 */
  private onSilentWakeActivity(): void {
    if (this.compaction || !this.alive || this.closing || (this.turn && !this.turn.settled)) return
    // 只延续正在等待的汇报。不能让很久以后的 cron 思考重新激活过期的命令提示。
    const now = Date.now()
    if (this.wakeHint && now - this.wakeHint.at <= AGY_WAKE_GRACE_MS) this.wakeHint.at = now
    if (![...this.subagents.values()].some(subagent => !subagent.settled && subagent.wakeSeq !== null)) return
    this.clearSubagentQuiet()
    this.subagentQuietTimer = setTimeout(() => {
      this.subagentQuietTimer = null
      if (this.compaction || !this.alive || this.closing || (this.turn && !this.turn.settled)) return
      this.settleSubagents('completed', this.turnSeq + 1, AGY_SUBAGENT_INFERRED_DONE)
    }, this.timing.autonomousQuietMs)
    this.subagentQuietTimer.unref?.()
  }

  /** agy 进程被换掉：它的后台命令、定时任务与子 Agent 随之结束。 */
  private settleDetachedWork(status: 'stopped', summary: string): void {
    for (const id of this.backgroundCommands.keys()) {
      this.rememberTool(id, 'done')
      this.safeEmit('bg_task_settled', { task_id: id, tool_use_id: id, status, summary })
    }
    this.backgroundCommands.clear()
    for (const id of this.activeSchedules.keys()) this.rememberTool(id, 'done')
    this.activeSchedules.clear()
    this.settleSubagents(status)
    this.wakeHint = null
  }

  private onUsageUpdate(update: Record<string, unknown>): void {
    // 压缩期间的读数是压缩这次调用的，不是上下文占用。
    if (this.compaction) return
    const used = update.used
    const size = update.size
    if (typeof used === 'number' && Number.isFinite(used) && used >= 0) this.lastContextTokens = used
    if (typeof size === 'number' && Number.isFinite(size) && size > 0) this.lastContextWindow = size
  }

  private chunkText(update: Record<string, unknown>): string {
    const content = asRecord(update.content)
    return content?.type === 'text' && typeof content.text === 'string' ? content.text : ''
  }

  private onMessageChunk(turn: AgyTurn, update: Record<string, unknown>): void {
    const text = this.chunkText(update)
    if (!text) return
    turn.thinking = false
    if (!turn.textBlock) {
      this.markBatchEnd(turn)
      turn.textBlock = `agy:${turn.seq}:text${++turn.blockSeq}`
    }
    turn.markerTail = openMarkerTail(turn.markerTail + text)
    this.safeEmit('assistant_text', { uuid: turn.textBlock, text, parentToolUseId: null })
    this.armTextFlush(turn)
  }

  /** 当前仍有后台命令、定时任务、子 Agent 或未收尾工具占着回合：模型说完过渡回复后 prompt 不会立即返回。 */
  private hasInFlightWork(turn: AgyTurn): boolean {
    if (this.backgroundCommands.size > 0 || this.activeSchedules.size > 0) return true
    if ([...this.subagents.values()].some(subagent => !subagent.settled)) return true
    return [...turn.tools.values()].some(tool => !tool.closed && !tool.hidden)
  }

  private clearTextFlush(turn: AgyTurn): void {
    if (turn.textFlushTimer) clearTimeout(turn.textFlushTimer)
    turn.textFlushTimer = null
  }

  private armTextFlush(turn: AgyTurn): void {
    this.clearTextFlush(turn)
    if (turn.settled || !turn.textBlock || turn.markerTail || (!turn.autonomous && !this.hasInFlightWork(turn))) return
    turn.textFlushTimer = setTimeout(() => {
      turn.textFlushTimer = null
      if (turn.settled || this.turn !== turn) return
      this.closeText(turn)
    }, this.timing.backgroundTextFlushMs)
    turn.textFlushTimer.unref?.()
  }

  private closeText(turn: AgyTurn): void {
    this.clearTextFlush(turn)
    if (!turn.textBlock) return
    const index = turn.textBlock
    turn.textBlock = null
    turn.markerTail = ''
    this.safeEmit('assistant_block_stop', { index, parentToolUseId: null })
  }

  private onThoughtChunk(turn: AgyTurn, update: Record<string, unknown>): void {
    const text = this.chunkText(update)
    if (!text) return
    this.closeText(turn)
    if (!turn.thinking) {
      this.markBatchEnd(turn)
      turn.thinking = true
      turn.thoughtChars = 0
    }
    turn.thoughtChars += text.length
    this.safeEmit('thinking_progress', { estimatedTokens: Math.ceil(turn.thoughtChars / 4) })
  }

  private onToolCall(turn: AgyTurn, update: Record<string, unknown>): void {
    const id = typeof update.toolCallId === 'string' && update.toolCallId.trim() ? update.toolCallId.trim() : ''
    if (!id) {
      logDiagnostic('agy-process: tool call without id')
      return
    }
    const name = (typeof update.name === 'string' && update.name.trim()) ? update.name.trim() : 'MISS'
    const input = asRecord(update.rawInput) ?? asRecord(update.args) ?? undefined
    const status = typeof update.status === 'string' ? update.status : ''
    let tool = turn.tools.get(id)
    if (!tool) {
      tool = { id, name, hidden: name === 'ask_question', agent: AGY_SUBAGENT_TOOLS.has(name), steps: name === AGY_STEPS_TOOL,
        emitted: false, withInput: false, closed: false, input: undefined, detach: null }
      turn.tools.set(id, tool)
    }
    if (input) tool.input = input
    // 提问由 elicitation 面板呈现。
    if (tool.hidden) return
    if (tool.steps) {
      this.onStepsTool(turn, tool, status, update)
      return
    }
    if (!tool.emitted) {
      tool.emitted = true
      tool.withInput = input !== undefined
      this.closeText(turn)
      turn.thinking = false
      this.markBatchEnd(turn)
      if (tool.agent) {
        const agent = agySubagentInput(name, input, update.title)
        const requested = pickString(input ?? {}, ['Model', 'model'])?.trim()
        // The native slug includes its effort. Only split a known catalog
        // entry. An explicit inherit refers to the currently applied model.
        let model = requested === 'inherit' ? this.lastModel : requested
        let effort: AgyReasoningEffort | undefined
        if (requested === 'inherit') {
          if (this.confirmedModel?.model === model) effort = this.confirmedModel?.effort
        } else if (requested) {
          const suffix = agyEffortSuffix(requested)
          if (suffix) {
            const base = requested.slice(0, -suffix.length - 1)
            if (this.opts.isCatalogModel?.(base, suffix) && this.opts.resolveModelSlug(base, suffix) === requested) {
              model = base
              effort = suffix
            }
          }
        }
        this.safeEmit('tool_use', { id, name: 'Agent', input: agent, parentToolUseId: null })
        // 纯唤醒（没有 prompt）里启动的记下唤醒序号：ACP 不会让哪个 prompt 等它结束（见 finishTurn）。
        this.subagents.set(id, { settled: false, wakeSeq: turn.autonomous && !turn.prompts.length ? turn.seq : null })
        this.safeEmit('bg_task_started', { task_id: id, tool_use_id: id, task_type: 'agent', description: agent.description,
          ...(model ? { model } : {}), ...(effort ? { effort } : {}),
          ...(agent.prompt ? { prompt: agent.prompt } : {}), ...(agent.subagent_type ? { subagent_type: agent.subagent_type } : {}) })
      } else {
        const normalized = normalizeAgyTool(name, input)
        this.safeEmit('tool_use', { id, name: normalized.name, input: normalized.input, parentToolUseId: null })
        if (status !== 'completed' && status !== 'failed') this.armDetach(tool)
      }
    }
    if (tool.closed || (status !== 'completed' && status !== 'failed')) return
    tool.closed = true
    this.clearDetach(tool)
    this.rememberTool(id, 'done')
    const failed = status === 'failed'
    const output = agyToolOutput(update)
    // 子 Agent 的启动失败由 Session 结算为失败；成功的启动回执不是子 Agent 的结果。
    if (tool.agent && failed) {
      const subagent = this.subagents.get(id)
      if (subagent) subagent.settled = true
    }
    this.safeEmit('tool_result', {
      tool_use_id: id,
      content: failed ? output || (turn.interrupted ? '已中断' : '工具执行失败') : output,
      is_error: failed,
      parentToolUseId: null,
      ...(!tool.withInput && input && !tool.agent ? { input: normalizeAgyTool(name, input).input } : {}),
    })
  }

  /**
   * update_steps：完成时把整份清单发成计划更新（Session 的「📋 当前计划」实时面板与过程快照，与 Codex update_plan、
   * DSH todo 同一条路），不显示为工具。agy 拒绝的调用（参数无效等）没有更新它自己的清单：如实显示为一条失败的工具。
   */
  private onStepsTool(turn: AgyTurn, tool: AgyTool, status: string, update: Record<string, unknown>): void {
    if (tool.closed || (status !== 'completed' && status !== 'failed')) return
    tool.closed = true
    this.rememberTool(tool.id, 'done')
    if (status === 'completed') {
      const plan = agyStepsPlan(tool.input)
      if (!plan?.length) {
        logDiagnostic('agy-process: update_steps without steps')
        return
      }
      this.emitPlan(turn, plan)
      return
    }
    this.closeText(turn)
    turn.thinking = false
    this.markBatchEnd(turn)
    this.safeEmit('tool_use', { id: tool.id, name: tool.name, input: tool.input ?? {}, parentToolUseId: null })
    this.safeEmit('tool_result', { tool_use_id: tool.id, content: agyToolOutput(update) || (turn.interrupted ? '已中断' : '工具执行失败'),
      is_error: true, parentToolUseId: null })
  }

  /** ACP 标准的 plan 更新（agy 目前不发，步骤清单走 update_steps）：同样转成计划面板。 */
  private onPlan(turn: AgyTurn, update: Record<string, unknown>): void {
    if (!Array.isArray(update.entries)) return
    const plan = update.entries.map(asRecord).filter((entry): entry is Record<string, unknown> => !!entry)
      .map(entry => ({
        step: typeof entry.content === 'string' ? entry.content.trim() : '',
        status: entry.status === 'in_progress' ? 'inProgress' : entry.status === 'completed' ? 'completed' : 'pending',
      }))
      .filter(step => step.step)
    if (!plan.length) return
    this.emitPlan(turn, plan)
  }

  /** 计划更新也是本轮的一个新条目：之前的正文段收尾，之后的正文另起一段（计划快照插在两段之间）。 */
  private emitPlan(turn: AgyTurn, plan: TurnPlanStep[]): void {
    this.closeText(turn)
    turn.thinking = false
    this.markBatchEnd(turn)
    this.safeEmit('turn_plan_updated', { threadId: this.sessionId ?? undefined, turnId: `agy:${turn.seq}`, explanation: null, plan })
  }

  // ── server requests ────────────────────────────────────────────────

  private onServerRequest(child: AgyChild, id: AcpId, method: string, params: unknown): void {
    if (method === 'session/request_permission') {
      this.onPermissionRequest(child, id, params)
      return
    }
    if (method === 'elicitation/create') {
      this.onElicitation(child, id, params)
      return
    }
    // 没有声明 fs/terminal 等能力，agy 不该来要；如实回不支持。
    child.conn.respondError(id, -32601, 'Method not supported by Lodestar')
  }

  /**
   * 以 --dangerously-skip-permissions 运行，正常不会来要权限；万一来了（如 MCP 工具的 ask 规则）按 Lodestar 自动放行的
   * 方式只放行这一次（allow_once）。「总是允许」会写进 agy 的设置，Lodestar 不改 agy 的设置：没有「仅这一次」时
   * 只拒绝这一次（reject_once，按 ACP 规范只影响这次调用）；两者都没有才回 cancelled（规范里表示本轮被取消）。
   */
  private onPermissionRequest(child: AgyChild, id: AcpId, params: unknown): void {
    const options = Array.isArray(asRecord(params)?.options) ? (asRecord(params)!.options as unknown[]).map(asRecord) : []
    const once = (kind: string) => options.find(option => option?.kind === kind && typeof option.optionId === 'string')
    const allow = once('allow_once')
    if (allow) {
      logDiagnostic('agy-process: permission request auto-approved')
      child.conn.respond(id, { outcome: { outcome: 'selected', optionId: allow.optionId } })
      return
    }
    const reject = once('reject_once')
    if (reject) {
      logDiagnostic('agy-process: permission request without a one-time allow option rejected once')
      child.conn.respond(id, { outcome: { outcome: 'selected', optionId: reject.optionId } })
      return
    }
    logDiagnostic('agy-process: permission request without one-time options cancelled')
    child.conn.respond(id, { outcome: { outcome: 'cancelled' } })
  }

  /** ask_question → elicitation 表单 → 提问面板（AskUserQuestion，与 Claude、DSH 相同的流程）。 */
  private onElicitation(child: AgyChild, id: AcpId, params: unknown): void {
    const record = asRecord(params)
    if (this.opts.allowUserInput === false) {
      logDiagnostic('agy-process: question declined without user input')
      child.conn.respond(id, { action: 'decline' })
      return
    }
    if (record?.mode !== undefined && record.mode !== 'form') {
      logDiagnostic('agy-process: unsupported elicitation mode')
      child.conn.respond(id, { action: 'decline' })
      return
    }
    const turn = this.turn
    if (!turn || turn.child !== child || turn.settled || turn.interrupted || child !== this.child) {
      child.conn.respond(id, { action: 'cancel' })
      return
    }
    const questions = agyQuestionsFromSchema(record?.requestedSchema)
    if (!questions.length) {
      logDiagnostic('agy-process: unsupported question schema')
      child.conn.respond(id, { action: 'decline' })
      return
    }
    const key = `agy-ask-${++this.askSeq}`
    const toolCallId = typeof record?.toolCallId === 'string' && record.toolCallId.trim() ? record.toolCallId.trim() : null
    const used = [...this.asks.values()].some(ask => ask.toolUseId === toolCallId)
    const toolUseId = toolCallId && !used ? toolCallId : `${toolCallId ?? 'agy-ask'}:${key}`
    this.asks.set(key, { child, rpcId: id, toolUseId, turn, questions })
    this.closeText(turn)
    turn.thinking = false
    this.markBatchEnd(turn)
    const input = { questions: questions.map(question => ({
      id: question.key, question: question.question, multiSelect: question.multi,
      options: question.options.map(option => ({ label: option.label })),
    })) }
    this.safeEmit('tool_use', { id: toolUseId, name: 'AskUserQuestion', input, parentToolUseId: null })
    this.safeEmit('can_use_tool', { request_id: key, tool_use_id: toolUseId, tool_name: 'AskUserQuestion', input })
  }

  /** 本轮（或全部）还没回答的提问：告诉 agy 取消，并收起面板。 */
  private cancelAsks(turn: AgyTurn | null): void {
    for (const [key, ask] of this.asks) {
      if (turn && ask.turn !== turn) continue
      this.asks.delete(key)
      if (!ask.child.conn.closed) ask.child.conn.respond(ask.rpcId, { action: 'cancel' })
      this.safeEmit('tool_result', { tool_use_id: ask.toolUseId, content: 'Question cancelled', is_error: true, parentToolUseId: null })
    }
  }

  /** 宿主监听器抛错只记录这一事件，不影响后续事件与子进程。 */
  private safeEmit(event: string, ...args: unknown[]): void {
    try { this.emit(event, ...args) }
    catch (error) { logError('agy-process: event dispatch failed', error) }
  }
}

function stopReasonText(reason: string | null): string {
  switch (reason) {
    case 'max_tokens': return 'Antigravity CLI 本轮输出达到上限（max_tokens）'
    case 'max_turn_requests': return 'Antigravity CLI 本轮模型请求次数达到上限（max_turn_requests）'
    case 'refusal': return 'Antigravity CLI 模型拒绝继续（refusal）'
    case null: return 'Antigravity CLI 本轮没有返回结束原因'
    default: return `Antigravity CLI 本轮以 ${reason} 结束`
  }
}
