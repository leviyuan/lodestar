import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { spawn as crossSpawn } from 'cross-spawn'
import { join } from 'node:path'
import { buildClaudeSpawnPath } from './claude-spawn-path'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import {
  type AccountInfo,
  type EffortLevel,
  type HookCallback,
  type McpServerConfig,
  type ModelInfo,
  type Query,
  type SDKControlGetUsageResponse,
  type SDKMessage,
  type SDKUserMessage,
  type SettingSource,
  type Settings,
  type SpawnOptions as ClaudeSdkSpawnOptions,
  type SpawnedProcess,
  type PermissionResult,
} from '@anthropic-ai/claude-agent-sdk'
import { agentPackagePath, loadClaudeSdk } from './agent-updates'
import { ProgressUpdates, USER_MESSAGE_TOOL, userMessageServer } from './claude-user-message'
import { config, type ProjectProfile } from './config'
import { scrubAgentHostEnv } from './agent-env'
import { logError, logDiagnostic } from './log'
import {
  CLAUDE_EFFORT,
  isClaudeReasoningEffort,
  NothingToCompactError,
  ModelSettingsUpdateError,
  type AgentReasoningEffort,
  type AgentTurnTrigger,
  type ClaudeReasoningEffort,
  type ModelRefusalNotice,
} from './agent-process'
import {
  claudeModelKey,
  resolveClaudeSdkModel,
} from './claude-models'
import type {
  CanUseToolRequest,
  CodexModel,
  CodexResultMeta,
  CodexUsage,
  SpawnOpts,
} from './codex-process'
import { cacheWriteTokens, usageFromTokenUsagePayload } from './codex-usage'
import { bgTaskTypeOf } from './cards/background'
import { observeContextWindow } from './context-window-observe'
import { acquireClaudeSessionLease, type ClaudeSessionLease } from './claude-session-lease'
import { LauncherDiagnostics, spawnThroughLauncher, type ClaudeLauncher } from './claude-launcher'
import { claudeTranscriptDir, claudeTranscriptPath, readClaudeChildSettings, readClaudeNotificationBatch, type ClaudeTranscriptOptions } from './claude-transcript'

/** 空闲进程结束输入后自行退出的等待上限；实测几毫秒，SessionEnd hook 等会更久。 */
const IDLE_EXIT_GRACE_MS = 1_000
/** 收到关闭请求后自行退出的等待上限；实测空闲约半秒，有任务或命令在跑约 2.6 秒。 */
const NATIVE_SHUTDOWN_GRACE_MS = 4_000

type QueueWaiter<T> = (value: IteratorResult<T>) => void

class AsyncQueue<T> implements AsyncIterableIterator<T> {
  private items: T[] = []
  private waiters: QueueWaiter<T>[] = []
  private closed = false

  constructor(private readonly onTake: () => void = () => {}) {}

  get size(): number { return this.items.length }

  push(item: T): void {
    if (this.closed) throw new Error('input stream is closed')
    const waiter = this.waiters.shift()
    if (waiter) {
      this.onTake()
      waiter({ value: item, done: false })
    } else this.items.push(item)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length) this.waiters.shift()?.({ value: undefined, done: true })
  }

  abort(): void {
    this.clear()
    this.close()
  }

  clear(): void { this.items = [] }

  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return this
  }

  next(): Promise<IteratorResult<T>> {
    if (this.items.length > 0) {
      this.onTake()
      return Promise.resolve({ value: this.items.shift()!, done: false })
    }
    if (this.closed) return Promise.resolve({ value: undefined, done: true })
    return new Promise(resolve => this.waiters.push(resolve))
  }
}

type PendingUserDialog = {
  kind: 'dialog'
  resolve: (value: PermissionResult) => void
  request: CanUseToolRequest
  cleanup?: () => void
}

type PendingControl = PendingUserDialog

type PendingServerToolInput = {
  name: string
  input: unknown
}

export interface ClaudeSpawnOpts extends Omit<SpawnOpts, 'effort'> {
  model?: string
  effort: ClaudeReasoningEffort
  /** Claude SDK conversation id to resume before optional forkSession. */
  resumeSessionId?: string
  /** SDK resumeSessionAt:只 resume 到该 assistant 消息 uuid 为止(回到历史某点)。
   *  这是 Claude 的 checkpoint 形态；Codex 对应使用 canonical turn id。 */
  resumeSessionAt?: string
  /** SDK forkSession:true = resume 时派生新 session id,原 transcript 不动。
   *  fk/bk 都用它(避免破坏/污染原会话)。 */
  forkSession?: boolean
  /** Optional per-project launch profile from `[projects.<name>].*` in
   * config.toml. When present, overrides setting sources / tool set /
   * strict-mcp / project-mcp loading for an isolated session. Absent ⇒
   * Lodestar defaults (user sources, claude_code preset, no project MCP). */
  profile?: ProjectProfile
  /** 覆盖 settingSources(优先于 profile / DEFAULT_SETTING_SOURCES)。
   *  注入 env 的 token source(glm/deepseek)不传 → DEFAULT(['project','local'],不读 user settings env,spawnEnv 权威);
   *  Claude 订阅传 ['user','project','local']，配合进程级 settings 和原生账号验证隔离认证。 */
  settingSources?: readonly string[]
  settings?: Settings
  validateAccount?: (account: AccountInfo) => void | Promise<void>
  /** Native account/model/usage probes cannot submit user turns or own a writer lease. */
  controlOnly?: boolean
  /** 只问一句话（起群名备注）：不给工具、不读设置与 MCP、关掉思考、不留会话记录，`appendSystemPrompt` 就是全部系统提示。 */
  textOnly?: boolean
  /** 给模型 `send_to_user` 工具：任务中途要用户原样看到的话由它发（见 `claude-user-message.ts`）。 */
  userMessageTool?: boolean
  /** 该进程 spawn 时绑定的 token source id;stopIdleMismatchedProcess 据此判跨 source 重启。 */
  tokenSourceId?: string | null
  /** Start Claude Code through this wrapper (reclaude) instead of directly. */
  launcher?: ClaudeLauncher
  /** Daemon-owned local plugin containing shared Skills. Loaded only when the
   * effective settingSources omit `user`. */
  managedSkillPluginPath?: string
}

export function claudeManagedSkillOptions(
  settingSources: readonly string[],
  pluginPath: string | undefined,
): Record<string, unknown> {
  if (!pluginPath || settingSources.includes('user')) return {}
  return {
    plugins: [{ type: 'local', path: pluginPath, skipMcpDiscovery: true }],
    skills: 'all',
  }
}

type ClaudePathLookup = {
  platform?: NodeJS.Platform
  pathEnv?: string
  homeDir?: string
  exists?: (path: string) => boolean
  /** undefined = 读 config.claude.bin;显式 null = 视为未配置(测试隔离 config 用)。 */
  configuredBin?: string | null
}

type ClaudeExecutableConfig = {
  pathToClaudeCodeExecutable?: string
  spawnClaudeCodeProcess?: (options: ClaudeSdkSpawnOptions) => SpawnedProcess
  description: string
}

function windowsShellShim(path: string): boolean {
  const lower = path.toLowerCase()
  return lower.endsWith('.cmd') || lower.endsWith('.bat')
}

function spawnWindowsShellShim(options: ClaudeSdkSpawnOptions): SpawnedProcess {
  const child = crossSpawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env as NodeJS.ProcessEnv,
    shell: false,
    signal: options.signal,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  })
  if (!child.stdin || !child.stdout) {
    child.kill()
    throw new Error('failed to open stdio for Claude Code Windows shell shim')
  }
  return child as unknown as SpawnedProcess
}

export function assertClaudeCodeAvailable(): void {
  resolveClaudeExecutableConfig()
  agentPackagePath('claude', '@anthropic-ai/claude-agent-sdk')
}

export function resolveClaudeExecutableConfig(lookup: ClaudePathLookup = {}): ClaudeExecutableConfig {
  const platform = lookup.platform ?? process.platform
  const configured = lookup.configuredBin === undefined ? config.claude.bin : lookup.configuredBin
  if (configured) {
    const exists = lookup.exists ?? existsSync
    // [claude].bin 配错时必须明确报错，避免改用其他入口或凭据。
    if (!exists(configured)) {
      throw new Error(`lodestar: [claude].bin not found: ${configured} (config.toml)`)
    }
    if (platform === 'win32' && windowsShellShim(configured)) {
      return {
        pathToClaudeCodeExecutable: configured,
        spawnClaudeCodeProcess: spawnWindowsShellShim,
        description: `windows-shell-shim:${configured}`,
      }
    }
    return { pathToClaudeCodeExecutable: configured, description: `config:${configured}` }
  }
  // 未配 [claude].bin:使用自动更新的 SDK 自带程序。显式指定会让
  // claude 走 CLI 二进制的 stream-json 模式,该模式不下发 AskUserQuestion 等 dialog
  // 工具;SDK 默认入口才会下发。需要显式指定时用 [claude].bin(走 configured 分支)。
  return { description: 'sdk-default' }
}

export { buildClaudeSpawnPath }


function usageFromSdk(raw: any): CodexUsage | null {
  const out = usageFromTokenUsagePayload(raw)
  if (!out) return null
  const summedTotal = (out.input_tokens ?? 0)
    + (out.output_tokens ?? 0)
    + (out.cache_creation_input_tokens ?? 0)
    + (out.cache_read_input_tokens ?? 0)
  const effectiveTotal = out.total_tokens ?? summedTotal
  if (effectiveTotal <= 0) return null
  if (out.total_tokens == null) out.total_tokens = summedTotal
  return out
}

/** Claude 路径上下文占用 = 输入侧 token(喂进模型的全部 input:未缓存新输入
 * + 缓存命中复读 + 本轮新建缓存),不含 output。与 Claude Code 底栏(omc hud)
 * 同口径 = input_tokens + cache_read_input_tokens + cache_creation_input_tokens。
 * 调用方传 result.usage(单 turn query = 当前上下文);modelUsage 是会话累计、
 * assistant.message.usage 在 stream-json 下恒 0/0,都不能用。 */
function contextOccupancyFromUsage(usage: CodexUsage | null | undefined): number | null {
  if (!usage) return null
  const occ = (usage.input_tokens ?? 0)
    + (usage.cache_read_input_tokens ?? 0)
    + (usage.cache_creation_input_tokens ?? 0)
  return occ > 0 ? occ : null
}

export { claudeTranscriptDir, claudeTranscriptPath, type ClaudeTranscriptOptions } from './claude-transcript'

/** 读 transcript jsonl,取最后一条 assistant message 的 usage —— 这是最后一次 API
 * call 的真实 per-call usage(transcript 是 claude CLI 写的,assistant 行带 finalize
 * 后的 usage;不像 stream-json 的 assistant event 恒 0/0)。= session 当前上下文快照,
 * 与 Claude Code 底栏(omc hud)的 context_window.current_usage 同口径。失败/空 → null。 */
export function readLastCallUsageFromTranscript(path: string, blockBytes = TRANSCRIPT_TAIL_BLOCK_BYTES): CodexUsage | null {
  // Runs on the event loop for every turn result, and the answer sits at the end of a
  // transcript that grows to tens of megabytes: read backwards one block at a time and
  // stop at the first match instead of loading and splitting the whole file.
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    let end = fstatSync(fd).size
    // Later parts, in file order, of the line whose beginning lies in an earlier block.
    let pending: Buffer[] = []
    while (end > 0) {
      const start = Math.max(0, end - blockBytes)
      let chunk = Buffer.alloc(end - start)
      let read = 0
      while (read < chunk.length) {
        const n = readSync(fd, chunk, read, chunk.length - read, start + read)
        if (n <= 0) break
        read += n
      }
      if (read === 0) return null
      chunk = chunk.subarray(0, read)
      // Unless the block begins the file, its first line started in an earlier block.
      // Lines are cut at the newline byte, which never occurs inside a UTF-8 sequence.
      const firstNewline = start === 0 ? -1 : chunk.indexOf(0x0a)
      if (start !== 0 && firstNewline < 0) {
        pending.unshift(chunk)
        end = start
        continue
      }
      const usage = lastCallUsageInLines(Buffer.concat([chunk.subarray(firstNewline + 1), ...pending]).toString('utf8'))
      if (usage) return usage
      pending = start === 0 ? [] : [chunk.subarray(0, firstNewline)]
      end = start
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== null) try { closeSync(fd) } catch {}
  }
}

const TRANSCRIPT_TAIL_BLOCK_BYTES = 256 * 1024

function lastCallUsageInLines(text: string): CodexUsage | null {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const m = JSON.parse(line)
      if (m?.type === 'assistant' && m?.message?.usage) {
        const u = m.message.usage as CodexUsage
        // 跳过 synthetic 占位(SDK 对部分 turn 写 model='<synthetic>' usage 0/0,非真实 API call)
        const occ = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0)
        if (occ > 0) return u
      }
    } catch { /* skip malformed line */ }
  }
  return null
}

/** Latest SDK contextWindow per source/model route. A fresh smaller value is
 * authoritative too; smoothing the denominator must not hide a limit change. */
const contextWindowByRoute = new Map<string, number>()

function claudeRouteKey(model: string | null | undefined, tokenSourceId?: string | null): string {
  // opts.model 形如 'claude:glm' / 'claude:default';null 归一到 default。
  const source = tokenSourceId?.trim() || 'no-source'
  const route = model && model.trim() ? model : 'claude:default'
  return `${source}:${route}`
}

/** 仅供测试重置全局缓存,保证用例隔离。 */
export function resetClaudeContextWindowCache(): void {
  contextWindowByRoute.clear()
}

/** 安全拦截降级后判断主线程回复是否回到原模型：回复带日期后缀
 * （`claude-opus-5-5-20261101`）、原模型带 `claude:` 前缀或 `[1m]` 后缀时仍是同一个模型。 */
function sameClaudeModel(a: string, b: string): boolean {
  const normalize = (model: string) => model.trim().replace(/^claude:/, '').replace(/\[1m\]$/i, '').replace(/[-@]\d{8}$/, '')
  return normalize(a) === normalize(b)
}

function totalUsageFromModelUsage(modelUsage: any): { usage: CodexUsage | null; contextWindow: number | null } {
  if (!modelUsage || typeof modelUsage !== 'object') return { usage: null, contextWindow: null }
  const usage: CodexUsage = {}
  let contextWindow: number | null = null
  for (const value of Object.values(modelUsage)) {
    if (!value || typeof value !== 'object') continue
    const item = value as Record<string, unknown>
    usage.input_tokens = (usage.input_tokens ?? 0) + numberField(item.inputTokens ?? item.input_tokens)
    usage.output_tokens = (usage.output_tokens ?? 0) + numberField(item.outputTokens ?? item.output_tokens)
    usage.reasoning_output_tokens = (usage.reasoning_output_tokens ?? 0) + numberField(
      item.reasoningOutputTokens ?? item.reasoning_output_tokens ?? item.thinkingTokens,
    )
    usage.cache_read_input_tokens = (usage.cache_read_input_tokens ?? 0) + numberField(
      item.cacheReadInputTokens ?? item.cache_read_input_tokens,
    )
    usage.cache_creation_input_tokens = (usage.cache_creation_input_tokens ?? 0) + (cacheWriteTokens(item) ?? 0)
    const ctx = numberField(item.contextWindow ?? item.context_window)
    if (ctx > 0) contextWindow = Math.max(contextWindow ?? 0, ctx)
  }
  const total = (usage.input_tokens ?? 0)
    + (usage.output_tokens ?? 0)
    + (usage.cache_creation_input_tokens ?? 0)
    + (usage.cache_read_input_tokens ?? 0)
  if (total <= 0) return { usage: null, contextWindow }
  usage.total_tokens = total
  return { usage, contextWindow }
}

function cloneUsage(usage: CodexUsage): CodexUsage {
  return { ...usage }
}

function addUsageTotals(total: CodexUsage | null, delta: CodexUsage): CodexUsage {
  const out: CodexUsage = total ? { ...total } : {}
  const add = (key: keyof CodexUsage) => {
    const v = delta[key]
    if (typeof v !== 'number' || !Number.isFinite(v)) return
    out[key] = (out[key] ?? 0) + v
  }
  add('total_tokens')
  add('input_tokens')
  add('output_tokens')
  add('reasoning_output_tokens')
  add('cache_creation_input_tokens')
  add('cache_read_input_tokens')
  return out
}

function numberField(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function textFromToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(item => {
      if (typeof item === 'string') return item
      if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
        return (item as { text: string }).text
      }
      return JSON.stringify(item)
    }).join('\n')
  }
  return content == null ? '' : JSON.stringify(content, null, 2)
}

function textFromServerToolResultContent(content: unknown): string {
  const text = textFromToolResultContent(content)
  try {
    const parsed = JSON.parse(text)
    if (Array.isArray(parsed)) {
      const parts = parsed.map(item => {
        if (typeof item === 'string') return item
        if (item && typeof item === 'object' && typeof item.text === 'string') return item.text
        return JSON.stringify(item)
      }).filter(Boolean)
      if (parts.length > 0) return parts.join('\n')
    }
  } catch {
    // Provider server-tool output is often a JSON string array, but plain
    // text is valid too. Keep the original text when it is not JSON.
  }
  return text
}

function serverToolName(name: string): string {
  return `server_tool:${name}`
}

function serverToolInputFromScaffoldText(text: string): PendingServerToolInput | null {
  const name = text.match(/Built-in Tool:\s*([A-Za-z0-9_.:-]+)/)?.[1]
  if (!name) return null
  const inputText = text.match(/\*\*Input:\*\*\s*```(?:json)?\s*([\s\S]*?)```/)?.[1]?.trim()
  if (!inputText) return { name, input: {} }
  try {
    return { name, input: JSON.parse(inputText) }
  } catch {
    return { name, input: { raw: inputText } }
  }
}

function isServerToolScaffoldText(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.includes('Built-in Tool:')
    || (trimmed.startsWith('**Output:**') && trimmed.includes('_result'))
}

function mapModelInfo(info: ModelInfo): CodexModel {
  const efforts = info.supportedEffortLevels && info.supportedEffortLevels.length > 0
    ? info.supportedEffortLevels
    : [CLAUDE_EFFORT]
  return {
    id: claudeModelKey(info.value),
    model: claudeModelKey(info.value),
    displayName: info.displayName || claudeModelKey(info.value),
    description: info.description || 'Claude Agent SDK backend',
    hidden: false,
    isDefault: false,
    supportedReasoningEfforts: efforts.map(effort => ({
      reasoningEffort: effort as any,
      description: '',
    })),
    defaultReasoningEffort: efforts.includes(CLAUDE_EFFORT) ? CLAUDE_EFFORT as any : efforts[0] as any,
  }
}

// default 模式保留 canUseTool 回调，使 AskUserQuestion 能等待用户回答。
export const CLAUDE_PERMISSION_MODE = 'default' as const

/** 未指定来源时读取项目配置。Token Source 可覆盖；注入凭据的来源不读 user，
 * 避免本机 settings 中的 Anthropic env 覆盖所选账号。 */
const DEFAULT_SETTING_SOURCES: readonly string[] = ['project', 'local']

/** Resolve SDK `settingSources` from a project profile's comma-separated
 * string (e.g. `"project"`), falling back to project+local. */
export function settingSourcesFromProfile(profile: ProjectProfile | undefined): string[] {
  if (!profile?.settingSources) return [...DEFAULT_SETTING_SOURCES]
  const list = profile.settingSources.split(',').map(s => s.trim()).filter(Boolean)
  return list.length ? list : [...DEFAULT_SETTING_SOURCES]
}

/** Resolve SDK `tools` from a project profile's comma-separated built-in
 * tool allow-list (e.g. `"Read,Write,Edit,Bash,Glob,Grep"`), falling back
 * to the `claude_code` preset. MCP tools are NOT listed here — they are
 * enabled separately via `mcpServers` and auto-join the tool set. */
export function toolsFromProfile(
  profile: ProjectProfile | undefined,
): string[] | { type: 'preset'; preset: 'claude_code' } {
  if (!profile?.tools) return { type: 'preset', preset: 'claude_code' }
  const list = profile.tools.split(',').map(s => s.trim()).filter(Boolean)
  return list.length ? list : { type: 'preset', preset: 'claude_code' }
}

/** Read `<workDir>/.mcp.json`, allowing an absent optional file. An existing
 * configuration that cannot be loaded must fail startup instead of silently
 * launching the Agent without the project's MCP tools. */
export function readProjectMcpServers(workDir: string): Record<string, McpServerConfig> | undefined {
  const mcpPath = join(workDir, '.mcp.json')
  let raw: string
  try {
    raw = readFileSync(mcpPath, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`project .mcp.json not readable at ${mcpPath}: ${e}`, { cause: e })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw new Error(`project .mcp.json parse failed at ${mcpPath}: ${e}`, { cause: e })
  }
  const servers = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>).mcpServers : undefined
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error(`project .mcp.json has no valid mcpServers object at ${mcpPath}`)
  }
  return servers as Record<string, McpServerConfig>
}

function normalizeDialogQuestions(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const rawQuestions = payload.questions
  const items = Array.isArray(rawQuestions)
    ? rawQuestions
    : rawQuestions && typeof rawQuestions === 'object'
      ? [rawQuestions]
      : [payload]
  return items
    .map(item => normalizeDialogQuestion(item))
    .filter((item): item is Record<string, unknown> => item !== null)
}

function normalizeDialogQuestion(raw: unknown): Record<string, unknown> | null {
  const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : { question: raw }
  const question = firstString(item.question, item.prompt, item.title, item.message, item.text, item.label)
  if (!question) return null
  if (!question.trim()) return null
  const options = normalizeDialogOptions(item.options ?? item.choices ?? item.suggestions)
  return {
    ...item,
    question,
    options,
    ...(typeof item.header === 'string' ? { header: item.header } : {}),
    ...(typeof item.multiSelect === 'boolean' ? { multiSelect: item.multiSelect } : {}),
  }
}

function normalizeDialogOptions(raw: unknown): Array<Record<string, string>> {
  if (!Array.isArray(raw)) return []
  const options: Array<Record<string, string>> = []
  for (const item of raw) {
    if (typeof item === 'string') {
      options.push({ label: item })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const label = firstString(obj.label, obj.value, obj.text, obj.title)
    if (!label?.trim()) continue
    const description = firstString(obj.description, obj.detail, obj.preview)
    options.push(description ? { label, description } : { label })
  }
  return options
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string') return value
  }
  return undefined
}

// ── 后台任务 / 子 agent 生命周期事件 payload ─────────────────────────
// 对应 SDK 的 task_started / task_progress / task_updated / task_notification
// 四个 system subtype(见 handleSystemMessage 的 case 分支)。session 据此维护
// backgroundTasks 状态并驱动主卡上的后台任务列表。

export type BgTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'killed' | 'paused'

export interface BgTaskUsage {
  total_tokens: number
  tool_uses: number
  duration_ms: number
}

export interface BgTaskStartedEvent {
  task_id: string
  tool_use_id?: string
  parent_task_id?: string
  task_type?: string
  description: string
  subagent_type?: string
  /** 子 Agent 使用的模型。启动时未知，可在子线程首次回复时补齐。 */
  model?: string
  /** Only a reasoning level reported for this child, never the parent setting. */
  effort?: string
  /** Only an explicit launch request, separate from the applied setting. */
  requestedEffort?: string
  command?: string
  workflow_name?: string
  prompt?: string
  is_backgrounded?: boolean
  /** 常驻后台进程（如 Antigravity IsDaemon=true 命令）：不预期随本轮工作结束退出，没有人在等它。 */
  daemon?: boolean
}

export interface BgTaskProgressEvent {
  task_id: string
  description?: string
  subagent_type?: string
  usage?: BgTaskUsage
  last_tool_name?: string
  summary?: string
}

export interface BgTaskUpdatedEvent {
  task_id: string
  /** The SDK can first link a child to its launch on a forwarded message. */
  tool_use_id?: string
  patch: {
    status?: BgTaskStatus
    description?: string
    /** Durable task title learned after the row started (e.g. DSH's
     * `subagent/descriptor` label); only ever fills/replaces the header. */
    title?: string
    model?: string
    effort?: string
    requestedEffort?: string
    command?: string
    reply?: string
    usage?: BgTaskUsage
    /** Task input can arrive after the native child has started. */
    prompt?: string
    /** A late Monitor tool can identify a shell task after task_started. */
    monitor?: boolean
    end_time?: number
    total_paused_ms?: number
    error?: string
    is_backgrounded?: boolean
    daemon?: boolean
    /** 子 Agent 结束了一轮、在等它自己启动的后台工作或它启动的 Agent：任务没有结束。 */
    waiting?: boolean
  }
}

export interface BgTaskSettledEvent {
  task_id: string
  tool_use_id?: string
  /** Claude's opaque run identifier for matching a queued notification. */
  run_id?: string
  status: 'completed' | 'failed' | 'stopped'
  summary?: string
  usage?: BgTaskUsage
  /** 恢复会话时由 CLI 清扫遗留任务产生的终态记录（worker_restart / unfinished_at_resume），不会触发恢复轮。 */
  no_resume_turn?: boolean
}

/** Claude Code 自己的内务任务（记忆整理、自动模式扫描等）：不是谁派出的工作。 */
function isHousekeepingSdkTask(raw: any): boolean {
  if (!raw || typeof raw !== 'object') return false
  if (raw.ambient === true || raw.skip_transcript === true) return true
  return raw.task_type === 'post_turn_memory' || raw.task_type === 'dream' || raw.task_type === 'auto_mode_scan'
}

function isIgnoredSdkTask(raw: any): boolean {
  if (!raw || typeof raw !== 'object') return false
  if (isHousekeepingSdkTask(raw) || raw.owned_by_subagent === true) return true
  const taskType = typeof raw.task_type === 'string' ? raw.task_type : ''
  if (
    typeof raw.parent_task_id === 'string'
    && raw.parent_task_id.length > 0
    && raw.is_backgrounded === false
    && bgTaskTypeOf(taskType, typeof raw.subagent_type === 'string' ? raw.subagent_type : undefined) === 'shell'
  ) {
    return true
  }
  return false
}

/** Tool ids are deduplicated only against recent ones: a days-long process must not grow without bound. */
const EMITTED_ID_LIMIT = 4096

function rememberEmittedId(ids: Set<string>, id: string): boolean {
  if (ids.has(id)) return false
  ids.add(id)
  if (ids.size > EMITTED_ID_LIMIT) ids.delete(ids.values().next().value!)
  return true
}

/** Fixed native /compact outputs meaning there is nothing to compact
 * (too few message groups, or an empty history after filtering). */
const NOTHING_TO_COMPACT_TEXTS = ['Not enough messages to compact', 'No messages to compact']

export class ClaudeAgentProcess extends EventEmitter {
  readonly provider = 'claude' as const
  readonly tokenSourceId: string | null
  readonly userMessageTool: string | null

  private opts: ClaudeSpawnOpts
  private input = new AsyncQueue<SDKUserMessage>(() => { this.nativeInputTaken = true })
  private query: Query | null = null
  private readonly abortController = new AbortController()
  private alive = true
  private expectedExit = false
  private readonly exitPromise: Promise<void>
  private resolveExit!: () => void
  private started = false
  private queryStart?: Promise<void>
  private initializationError: Error | null = null
  private sessionLease: ClaudeSessionLease | null = null
  private nativeSessionId: string | null = null
  private transcriptOptions?: ClaudeTranscriptOptions
  private pendingPermissions = new Map<string, PendingControl>()
  private requestCounter = 0
  private cumulativeUsageFromResults: CodexUsage | null = null
  private turnActive = false
  /** Headless SDK streams do not always emit session_state_changed. A
   * submitted prompt also owns the task until its authoritative result. */
  private inputTurnPending = false
  /** Headless background reports and cron prompts may have neither a host
   * input nor a running event. An init alone must not mark the writer busy. */
  private sdkTurnOpen = false
  /** Native turn submitted or running; shared session leases observe this. */
  private nativeTurnPending = false
  /** An interrupt was sent and no native result has arrived since. */
  private interruptUnanswered = false
  private compactionPending = false
  private steeringInputs = new Set<string>()
  /** A native result can beat a streaming-input write. Keep that native
   * continuation in the same visible task, and retain all result metadata. */
  private steeringResults: Array<{ usage: CodexUsage | null; duration: number | null; turns: number; error: string | null }> = []
  private steeringFailures: string[] = []
  private deferredSteeringResult: { raw: any; subtype: string; error: string | null } | null = null
  private emittedToolUseIds = new Set<string>()
  private emittedToolResultIds = new Set<string>()
  private ignoredTaskIds = new Set<string>()
  /** Only a real Agent or Task invocation may register an SDK child via its
   * receipt. Remember the call time because the first request can predate it. */
  private readonly agentLaunches = new Map<string, number>()
  private readonly retiredAgentTools = new Set<string>()
  /** SendMessage resumes reuse task_id. The SDK orders run_id strings within
   * one task, so a late update from a prior run cannot close the new run. */
  private readonly latestTaskRuns = new Map<string, {
    runId?: string; toolId?: string; receiptOnly?: boolean
    subagent?: boolean; model?: string; effort?: ClaudeReasoningEffort
    startedAt: number; assistantUuid?: string; readingSettings?: Promise<void>
  }>()
  /** Set when the SDK takes an input from the local queue; reset at each result. */
  private nativeInputTaken = false
  private pendingServerToolInputs: PendingServerToolInput[] = []
  private readonly progressUpdates = new ProgressUpdates()
  private readonly launcherDiagnostics = new LauncherDiagnostics()

  /** Latest SDK `background_tasks_changed` level: every live background task,
   * replaced as a whole on each change. The level is per process and nothing is
   * sent at startup, so null means no level yet; `invalid` is an unreadable payload. */
  private backgroundTaskLevel: Array<{ subagent: boolean; ambient: boolean }> | 'invalid' | null = null
  /** Background work that subagents started themselves, from the latest level: child task id →
   * the subagent's task id. A subagent that ends a turn while such work still runs has not ended:
   * Claude Code wakes it when the work finishes and the same task id reports again. */
  private ownedBackgroundWork = new Map<string, string>()

  sessionId: string | null = null
  lastAssistantUuid: string | null = null
  lastModel: string | null = null
  lastEffort: ClaudeReasoningEffort | null = null
  refusalFallback: { originalModel: string | null; fallbackModel: string } | null = null
  lastThinkingTokens: number | null = null
  lastUsage: CodexUsage | null = null
  lastTotalUsage: CodexUsage | null = null
  lastResult: CodexResultMeta = {
    cost_usd: null, cost_delta_usd: null, duration_ms: null, num_turns: null,
    usage: null, subtype: null, is_error: false,
  }
  lastContextWindow: number | null = null
  lastContextTokens: number | null = null

  constructor(opts: ClaudeSpawnOpts) {
    super()
    this.on('error', () => {})
    this.exitPromise = new Promise(resolve => { this.resolveExit = resolve })
    this.opts = opts
    this.tokenSourceId = opts.tokenSourceId ?? null
    this.userMessageTool = opts.userMessageTool ? USER_MESSAGE_TOOL : null
    this.lastEffort = opts.effort
    this.lastModel = opts.model ? claudeModelKey(opts.model) : null
  }

  /** Known at launch, unlike `sessionId`, which arrives with the first native message. */
  get resumedSessionId(): string | null {
    return this.opts.resumeSessionId && !this.opts.forkSession ? this.opts.resumeSessionId : null
  }

  sendInitialize(): void {
    if (this.started) return
    this.started = true
    this.queryStart = this.initializeQuery().catch(error => {
      this.initializationError = error instanceof Error ? error : new Error(String(error))
      this.emit('error', this.initializationError)
      // 已启动的 query 由 readLoop 确认退出；清理失败时不能伪造进程已退出。
      if (!this.query) this.finishExit(1, null)
    })
  }

  async initializationPromise(): Promise<void> {
    if (!this.started) this.sendInitialize()
    await this.queryStart
    if (this.initializationError) throw this.initializationError
    if (!this.alive) throw new Error('Claude 进程在初始化完成前已退出')
  }

  private async *validatedInput(): AsyncIterableIterator<SDKUserMessage> {
    await this.queryStart
    if (this.initializationError || !this.alive) return
    yield* this.input
  }

  private async initializeQuery(): Promise<void> {
    // 已停止（包括还没初始化就被 kill）的进程不再初始化：先于取会话租约检查，否则租约取到后无人释放，
    // 这个原生会话在本 daemon 里再也续接不了。
    if (!this.alive || this.abortController.signal.aborted) return
    const model = resolveClaudeSdkModel(this.opts.model)
    const profile = this.opts.profile
    const textOnly = this.opts.textOnly === true
    const settingSources = textOnly ? [] : this.opts.settingSources ?? settingSourcesFromProfile(profile)
    const managedSkillOptions = claudeManagedSkillOptions(
      settingSources,
      this.opts.managedSkillPluginPath,
    )
    const toolsOption = toolsFromProfile(profile)
    const disallowedTools = [
      ...(this.opts.allowUserInput === false ? ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'] : []),
    ]
    const strictMcpConfig = textOnly || profile?.strictMcp === true
    // Default true (CLI parity): discover <cwd>/.mcp.json like bare `claude`.
    // readProjectMcpServers returns undefined when no .mcp.json is present, so
    // this is a no-op for projects without one. Opt out: load_project_mcp = "false".
    const mcpServers = !textOnly && profile?.loadProjectMcp !== false ? readProjectMcpServers(this.opts.workDir) : undefined
    try {
      const executable = resolveClaudeExecutableConfig()
      const baseEnv: Record<string, string | undefined> = scrubAgentHostEnv({ ...(process.env as Record<string, string>), PATH: buildClaudeSpawnPath(),
        ...config.claude.env, ...(this.opts.hostEnv ?? {}) })
      const env = this.opts.transformEnv ? this.opts.transformEnv(baseEnv) : baseEnv
      this.transcriptOptions = {
        configDir: env.CLAUDE_CONFIG_DIR ?? '',
        projectDirName: env.CLAUDE_CODE_PROJECT_DIR_NAME ?? '',
      }
      if (!this.opts.controlOnly && !textOnly) {
        this.nativeSessionId = this.opts.resumeSessionId && !this.opts.forkSession ? this.opts.resumeSessionId : randomUUID()
        this.sessionLease = acquireClaudeSessionLease({
          historyRoot: join((env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')).normalize('NFC'), 'projects'),
          sessionId: this.nativeSessionId,
          isActive: () => this.isBusy(),
          ...(this.opts.forkSession && this.opts.resumeSessionId ? { sourceSessionId: this.opts.resumeSessionId } : {}),
          ...(this.opts.forkSession && this.opts.resumeSessionAt ? { sourceCheckpointId: this.opts.resumeSessionAt } : {}),
        })
      }
      // resolveClaudeExecutableConfig 在 [claude].bin 配错路径时同步抛出;
      // 必须在 try 内调用,确保错误走 error/exit 事件而非穿透到调用方。
      const sdk = await loadClaudeSdk()
      if (!this.alive || this.abortController.signal.aborted) return
      const servers = { ...mcpServers, ...(this.userMessageTool ? userMessageServer(sdk) : {}) }
      // Claude Code 2.1.268+ hides task tracking on newer/unknown models unless
      // the host opts in. The session card consumes these Task tool events.
      env.CLAUDE_CODE_ENABLE_TODO_TOOLS = '1'
      if (this.opts.effort === 'default') env.CLAUDE_CODE_EFFORT_LEVEL = 'unset'
      this.query = sdk.query({
        prompt: this.opts.validateAccount ? this.validatedInput() : this.input,
        options: {
          cwd: this.opts.workDir,
          abortController: this.abortController,
          ...(model ? { model } : {}),
          // 显式启动档位解除 CLI 的 Fable alias 启动固定档位；default 模式由真实
          // 子进程环境中的 unset 阻止发送 effort，不能只省略选项（CLI 会补 high）。
          effort: (this.opts.effort === 'default' ? 'high' : this.opts.effort) as EffortLevel,
          resume: this.opts.resumeSessionId,
          ...(this.nativeSessionId && (!this.opts.resumeSessionId || this.opts.forkSession)
            ? { sessionId: this.nativeSessionId } : {}),
          ...(textOnly ? { thinking: { type: 'disabled' as const }, persistSession: false } : {}),
          ...(this.opts.resumeSessionAt ? { resumeSessionAt: this.opts.resumeSessionAt } : {}),
          ...(this.opts.forkSession ? { forkSession: true } : {}),
          ...(executable.pathToClaudeCodeExecutable
            ? { pathToClaudeCodeExecutable: executable.pathToClaudeCodeExecutable }
            : {}),
          ...(this.opts.launcher
            ? { spawnClaudeCodeProcess: spawnThroughLauncher(this.opts.launcher, this.launcherDiagnostics) }
            : executable.spawnClaudeCodeProcess
              ? { spawnClaudeCodeProcess: executable.spawnClaudeCodeProcess }
              : {}),
          permissionMode: CLAUDE_PERMISSION_MODE,
          env,
          settingSources: [...settingSources] as SettingSource[],
          ...(this.opts.settings ? { settings: this.opts.settings } : {}),
          ...managedSkillOptions,
          tools: textOnly ? [] : toolsOption,
          ...(disallowedTools.length ? { disallowedTools } : {}),
          ...(strictMcpConfig ? { strictMcpConfig: true } : {}),
          ...(Object.keys(servers).length ? { mcpServers: servers } : {}),
          toolConfig: {
            askUserQuestion: { previewFormat: 'markdown' },
          },
          ...(!this.opts.controlOnly && !textOnly ? {
            forwardSubagentText: true,
            hooks: {
              PreToolUse: [{ hooks: [this.observeSubagent] }],
              SubagentStop: [{ hooks: [this.observeSubagent] }],
            },
          } : {}),
          canUseTool: (toolName, input, opts) => this.canUseTool(toolName, input, opts),
          includePartialMessages: false,
          systemPrompt: textOnly ? this.opts.appendSystemPrompt ?? '' : {
            type: 'preset',
            preset: 'claude_code',
            // Native prompt snapshots otherwise keep an earlier host's append
            // verbatim on resume, including a different invocation's input policy.
            ...(this.opts.appendSystemPrompt ? { append: this.opts.appendSystemPrompt, snapshot: false } : {}),
          },
          // Native stderr can contain prompts, paths and account details.
          stderr: () => {},
        },
      })
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e))
      this.initializationError = err
      this.emit('error', err)
      this.finishExit(1, null)
      return
    }
    void this.readLoop(this.query)
    if (this.opts.validateAccount) {
      try {
        await this.opts.validateAccount(await this.query.accountInfo())
      } catch (error) {
        this.initializationError = error instanceof Error ? error : new Error(String(error))
        this.emit('error', this.initializationError)
        // The validation failure stays authoritative; kill() has already logged its own failure.
        await this.kill().catch(() => {})
      }
    }
  }

  sendUserText(text: string, files: string[] = [], metadata?: { contextPrefix?: string }): void {
    if (this.opts.controlOnly) {
      this.emit('error', new Error('Claude 控制查询不允许提交会话输入'))
      return
    }
    if (!this.alive) {
      return
    }
    if (!this.started) this.sendInitialize()
    const fileHints = (metadata?.contextPrefix ?? '') + (files.length ? files.map(f => `[file: ${f}]`).join(' ') + '\n\n' : '')
    try {
      this.inputTurnPending = true
      this.input.push({
        type: 'user',
        session_id: this.sessionId ?? '',
        message: {
          role: 'user',
          content: [{ type: 'text', text: fileHints + text }],
        },
        parent_tool_use_id: null,
        priority: 'now',
      } as SDKUserMessage)
      this.nativeTurnPending = true
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e))
      logError('claude-agent-process: sendUserText failed', err)
      this.failTurnStart(err)
    }
  }

  async steerUserText(text: string, files: string[] = [], inputId = randomUUID(), trigger: AgentTurnTrigger = 'user_message'): Promise<boolean> {
    if (!this.alive || this.expectedExit) throw new Error('Claude 进程已关闭')
    if (this.opts.controlOnly) return false
    // Session has to recognize the autonomous turn too. Its card can still
    // be visible after a native result, e.g. while a card switch is pending.
    const autonomous = trigger !== 'user_message' && this.hasAutonomousTurn()
    // An input still waiting for its turn keeps the task open: a second one joins it.
    if (!this.turnActive && !this.inputTurnPending && !autonomous && !this.steeringInputs.size
      && this.steeringResults.length === 0) return false
    const uuid = inputId
    const fileHints = files.length ? files.map(f => `[file: ${f}]`).join(' ') + '\n\n' : ''
    this.steeringInputs.add(uuid)
    try {
      this.input.push({ type: 'user', uuid, session_id: this.sessionId ?? '',
        message: { role: 'user', content: [{ type: 'text', text: fileHints + text }] },
        // `now` aborts the current native request. `next` is folded in at
        // a tool boundary, or starts the next native turn if this one ended.
        parent_tool_use_id: null, priority: 'next' })
      this.nativeTurnPending = true
    } catch (error) {
      this.steeringInputs.delete(uuid)
      throw error
    }
    return true
  }

  hasAutonomousTurn(): boolean {
    return this.sdkTurnOpen && !this.inputTurnPending && !this.compactionPending
  }

  sendInterrupt(): void {
    this.interruptUnanswered = true
    const dropped = this.input.size
    this.input.clear()
    // Inputs that never left the local queue started no native turn, so no
    // result will arrive to clear the shared session lease's busy state.
    if (dropped > 0 && !this.nativeInputTaken) this.nativeTurnPending = false
    this.inputTurnPending = false
    this.sdkTurnOpen = false
    this.steeringInputs.clear()
    this.steeringResults = []
    this.steeringFailures = []
    this.deferredSteeringResult = null
    this.requestNativeInterrupt()
  }

  /** 请原生进程结束它启动的命令、写完对话记录再退出；要在输入关闭之前发出。记录里写的是“关闭时被中断”，不像 `interrupt()`
   * 记成用户拒绝，让续接后的模型停下来等用户。SDK 的公开声明里没有这个方法；没有时返回 null，请求失败时得到 false。 */
  private requestNativeShutdown(): Promise<false> | null {
    const query = this.query as (Query & { shutDownForHostClosing?(): Promise<void> }) | null
    if (!query?.shutDownForHostClosing) return null
    const request = query.shutDownForHostClosing()
    return new Promise(resolve => { request.catch(() => resolve(false)) })
  }

  private requestNativeInterrupt(): void {
    // The runtime supports cancel_queued, while the SDK public declaration
    // still omits the options argument. Cancel both already-written messages
    // and the local stream backlog so stop cannot wake another user turn.
    const query = this.query as (Query & { interrupt(options: { cancelQueued: true }): ReturnType<Query['interrupt']> }) | null
    void query?.interrupt({ cancelQueued: true }).then(receipt => {
      if (!receipt || !Array.isArray(receipt.still_queued) || receipt.still_queued.length > 0) {
        throw new Error('停止请求未确认全部追加消息已取消')
      }
    }).catch(e => {
      logError('claude-agent-process: interrupt failed', e)
      this.emit('turn_input_error', { error: `停止请求失败：${e instanceof Error ? e.message : String(e)}` })
    })
  }

  sendPermissionResponse(
    requestId: string | number,
    decision: 'allow' | 'deny',
    payload?: { updatedInput?: Record<string, unknown>; updatedPermissions?: unknown; denyMessage?: string },
  ): void {
    // default 模式下 canUseTool 是唯一权限入口;此方法同时服务于两条路:
    // AskUserQuestion(allow 回填 answers / deny 取消)和普通工具审批卡片。
    const pending = this.pendingPermissions.get(String(requestId))
    if (!pending) {
      logDiagnostic('claude-agent-process: permission response for unknown request')
      return
    }
    this.pendingPermissions.delete(String(requestId))
    pending.cleanup?.()
    if (decision === 'allow') {
      // allow 的 updatedInput 运行时必填(SDK Zod 校验,比 .d.ts 可选更严):给空=不改。
      pending.resolve({
        behavior: 'allow',
        updatedInput: payload?.updatedInput ?? {},
      })
    } else {
      // deny 的 message 同样必填;空字符串=无附加说明。
      pending.resolve({ behavior: 'deny', message: payload?.denyMessage ?? '' })
    }
  }

  sendHookResponse(_requestId: string, _output: object = {}): void {
  }

  isAlive(): boolean {
    return this.alive
  }

  private isBusy(): boolean {
    return this.turnActive || this.inputTurnPending || this.nativeTurnPending
      || this.compactionPending || this.steeringInputs.size > 0
  }

  async kill(timeoutMs = 5000): Promise<void> {
    if (!this.alive) return
    // 先请原生进程自己退出，等不到才用 SDK close()：它立即停止读取，退出前的最后一条消息（对话记录没写进磁盘）会丢；
    // 有任务或命令在跑时，它 2 秒就报告已退出，Windows 上旧进程其实还会再干 5 秒活，它启动的命令之后也一直留着。
    // SDK 没有关闭请求时只能结束输入，空闲的才会自己退出；还没跑过一轮的没有新记录，SDK 又为它的首个 result 保留输入，不等。
    const drain = this.lastResult.subtype !== null && !this.isBusy()
    this.expectedExit = true
    this.denyPendingPermissions('claude process is stopping')
    const refused = this.requestNativeShutdown()
    // Hard process stop: queued user turns belong to the discarded process
    // generation and must never drain during the SDK abort window.
    this.input.abort()
    if (!this.started || !this.query) {
      this.finishExit(null, null)
      return
    }
    const grace = Math.min(refused ? NATIVE_SHUTDOWN_GRACE_MS : drain ? IDLE_EXIT_GRACE_MS : 0, timeoutMs)
    if (grace > 0 && await Promise.race([this.waitForExit(grace), ...(refused ? [refused] : [])])) return
    if (refused) logDiagnostic('claude-agent-process: native shutdown incomplete; closing')

    let closeError: Error | null = null
    try {
      this.query.close()
    } catch (e) {
      closeError = e instanceof Error ? e : new Error(String(e))
    }
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(closeError ?? new Error('claude process shutdown requested'))
    }

    if (!await this.waitForExit(timeoutMs)) {
      const error = new Error(
        `claude Agent SDK query did not exit within ${timeoutMs}ms after close/abort`,
        closeError ? { cause: closeError } : undefined,
      )
      logError('claude-agent-process: kill failed', error)
      throw error
    }
    if (closeError) {
      const error = new Error(`claude Agent SDK close failed: ${closeError.message}`, { cause: closeError })
      logError('claude-agent-process: kill failed', error)
      throw error
    }
  }

  async listModels(): Promise<CodexModel[]> {
    if (!this.started) this.sendInitialize()
    await this.queryStart
    if (this.initializationError) throw this.initializationError
    if (!this.query) throw new Error('claude-agent-process: SDK query not initialized (sendInitialize failed or not called)')
    let models: ModelInfo[]
    try { models = await this.query.supportedModels() }
    catch (error) { throw await this.launcherDiagnostics.describe(error) }
    return models.map(mapModelInfo)
  }

  async readAccountInfo(): Promise<AccountInfo> {
    if (!this.started) this.sendInitialize()
    await this.queryStart
    if (this.initializationError) throw this.initializationError
    if (!this.query || !this.alive) throw new Error('Claude 账号查询连接未就绪或已退出')
    return this.query.accountInfo()
  }

  /** 原生 /usage 控制查询；不发送对话，也不扫描本机历史用量。 */
  async readSubscriptionUsage(): Promise<SDKControlGetUsageResponse> {
    if (!this.started) this.sendInitialize()
    await this.queryStart
    if (this.initializationError) throw this.initializationError
    if (!this.query || !this.alive) throw new Error('Claude 订阅额度查询连接未就绪或已退出')
    const readUsage = this.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET
    if (typeof readUsage !== 'function') {
      throw new Error('当前 Claude SDK 不支持原生订阅额度查询，需更新 Agent 或适配其接口')
    }
    return readUsage.call(this.query, { skipBehaviors: true })
  }

  async setModelSettings(model: string, effort: AgentReasoningEffort): Promise<void> {
    const claudeModel = resolveClaudeSdkModel(model)
    if (!isClaudeReasoningEffort(effort)) throw new Error(`invalid Claude effort: ${String(effort)}`)
    if ((this.opts.effort === 'default') !== (effort === 'default')) {
      throw new Error('effort 参数模式改变，需要使用新的启动环境恢复会话')
    }
    if (!this.started) this.sendInitialize()
    await this.queryStart
    if (this.initializationError) throw this.initializationError
    if (!this.query) throw new Error('claude-agent-process: SDK query not initialized (sendInitialize failed or not called)')
    try {
      await this.query.setModel(claudeModel)
    } catch (cause) {
      this.lastModel = null
      this.lastEffort = null
      throw new ModelSettingsUpdateError(`模型设置未确认：${cause instanceof Error ? cause.message : String(cause)}`, null, { cause })
    }
    this.opts.model = model
    this.lastModel = claudeModel ? claudeModelKey(model) : 'claude:default'
    // 显式设置模型后原生会话不再停在安全拦截换上的降级模型。
    this.refusalFallback = null
    this.lastEffort = null
    try {
      await this.query.applyFlagSettings({ effortLevel: effort === 'default' ? null : effort, ultracode: null })
    } catch (cause) {
      throw new ModelSettingsUpdateError(`模型已切换为 ${model}，但思考档位未确认：${cause instanceof Error ? cause.message : String(cause)}`, model, { cause })
    }
    this.opts.effort = effort
    this.lastEffort = effort
  }

  /** Live background processes for hi/bl: the SDK level minus subagents and
   * `ambient` housekeeping tasks, which the SDK says activity indicators exclude.
   * Undefined until the CLI has sent a level. */
  async backgroundProcessCount(): Promise<number | undefined> {
    const level = this.backgroundTaskLevel
    if (level === 'invalid') throw new Error('Claude 后台任务列表无法识别')
    return level?.filter(task => !task.subagent && !task.ambient).length
  }

  private recordBackgroundTaskLevel(raw: any): void {
    const entries = Array.isArray(raw.tasks) ? raw.tasks : null
    if (!entries?.every((task: any) => typeof task?.task_id === 'string' && typeof task.task_type === 'string')) {
      this.backgroundTaskLevel = 'invalid'
      logDiagnostic('claude-agent-process: malformed background task level')
      return
    }
    const typeOf = (task: any) => bgTaskTypeOf(task.task_type, typeof task.subagent_type === 'string' ? task.subagent_type : undefined)
    this.backgroundTaskLevel = entries.map((task: any) => ({
      subagent: typeOf(task) === 'subagent',
      ambient: task.ambient === true || isIgnoredSdkTask(task) || this.ignoredTaskIds.has(task.task_id),
    }))
    // 子 Agent 自己启动、仍在跑的后台工作。它启动的子 Agent 另有自己的任务行；监控是不预期结束的常驻任务。
    const owned = new Map<string, string>()
    for (const task of entries) {
      if (isHousekeepingSdkTask(task) || typeof task.parent_task_id !== 'string' || !task.parent_task_id) continue
      const type = typeOf(task)
      if (type !== 'subagent' && type !== 'monitor') owned.set(task.task_id, task.parent_task_id)
    }
    this.ownedBackgroundWork = owned
    const active = new Set<string>(entries
      .filter((task: any) => task.ambient !== true && !isIgnoredSdkTask(task) && !this.ignoredTaskIds.has(task.task_id))
      .map((task: any) => task.task_id))
    // 停下一轮、还在等的子 Agent 不在 tasks 里：原生另用 waiting_task_ids 列出，它名下仍在跑的后台工作也说明它没结束。
    for (const owner of owned.values()) active.add(owner)
    if (Array.isArray(raw.waiting_task_ids)) {
      for (const id of raw.waiting_task_ids) if (typeof id === 'string' && id) active.add(id)
    }
    this.safeEmit('bg_tasks_level', { activeTaskIds: [...active] })
  }

  /** 该子 Agent 名下是否还有它自己启动、仍在跑的后台工作（以最近一次电平为准）。 */
  private hasOwnedBackgroundWork(taskId: string): boolean {
    for (const owner of this.ownedBackgroundWork.values()) if (owner === taskId) return true
    return false
  }

  async compactThread(): Promise<void> {
    if (this.opts.controlOnly) throw new Error('Claude 控制查询不允许压缩会话')
    // /compact 通过 streaming input 执行，以 compact_boundary 为完成信号。
    // 不设固定时限；成功的 result 可能先于 boundary 到达，不能据此提前结束等待。
    // 原生 /compact 的其他终态都以本地命令输出（失败时另有 error result）结束：
    // 无需压缩、取消、跳过和压缩失败；成功路径不产生本地命令输出。
    if (!this.alive || this.expectedExit) throw new Error('Claude 进程已退出，无法压缩上下文')
    // A turn stopped just before `cm` still owes its (error) result; that result ends the
    // earlier turn, not this compaction.
    let earlierTurnResults = this.turnActive || this.nativeTurnPending ? 1 : 0
    this.compactionPending = true
    try { this.input.push({
      type: 'user',
      session_id: this.sessionId ?? '',
      message: { role: 'user', content: [{ type: 'text', text: '/compact' }] },
      parent_tool_use_id: null,
      priority: 'now',
    } as SDKUserMessage) } catch (error) { this.compactionPending = false; throw error }
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        this.compactionPending = false
        this.off('context_compacted', onCompacted)
        this.off('assistant_text', onAssistantText)
        this.off('local_command_output', onLocalCommandOutput)
        this.off('result', onResult)
        this.off('exit', onExit)
        this.off('error', onError)
      }
      const onCompacted = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      const failWithNativeText = (text: string) => {
        if (settled) return
        settled = true
        cleanup()
        reject(NOTHING_TO_COMPACT_TEXTS.some(fixed => text.includes(fixed))
          ? new NothingToCompactError()
          : new Error(text.trim() || 'Claude /compact 未完成，原生未返回原因'))
      }
      const onAssistantText = (e: { text?: string; parentToolUseId?: string | null } | undefined) => {
        if (e?.parentToolUseId) return
        // 不带本地命令标记的旧原生输出：只认固定的无需压缩文案。
        const text = e?.text ?? ''
        if (NOTHING_TO_COMPACT_TEXTS.some(fixed => text.includes(fixed))) failWithNativeText(text)
      }
      const onLocalCommandOutput = (e: { text: string }) => failWithNativeText(e.text)
      const onResult = (e: { is_error?: boolean; error?: string; subtype?: string | null }) => {
        if (earlierTurnResults > 0) { earlierTurnResults--; return }
        if (e.is_error) failWithNativeText(e.error ?? e.subtype ?? '')
      }
      const onExit = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error('claude thread exited during /compact'))
      }
      const onError = (e: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(e instanceof Error ? e : new Error(String(e)))
      }
      this.on('context_compacted', onCompacted)
      this.on('assistant_text', onAssistantText)
      this.on('local_command_output', onLocalCommandOutput)
      this.on('result', onResult)
      this.once('exit', onExit)
      this.once('error', onError)
    })
  }

  private canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    options: { signal: AbortSignal; toolUseID: string },
  ): Promise<PermissionResult> {
    // 非 AskUserQuestion:秒放,复刻旧 bypassPermissions「不弹审批」语义。
    // default 模式下 canUseTool 对每个需权限的工具都会被调,这里只拦 AskUserQuestion。
    if (toolName !== 'AskUserQuestion') {
      return Promise.resolve({ behavior: 'allow', updatedInput: input })
    }
    // AskUserQuestion:SDK 把它当权限工具经 canUseTool 下发。host 渲染卡片、等用户
    // 点选,再以 allow + updatedInput.answers 回送,模型据此续跑。
    const questions = normalizeDialogQuestions(input)
    if (questions.length === 0) {
      return Promise.resolve({ behavior: 'allow', updatedInput: input })
    }
    const normalizedInput = { ...input, questions }
    return this.beginDialog(normalizedInput, options)
  }

  private beginDialog(
    normalizedInput: Record<string, unknown>,
    options: { signal: AbortSignal; toolUseID: string },
  ): Promise<PermissionResult> {
    const requestId = `claude_perm_${++this.requestCounter}`
    const toolUseId = options.toolUseID || requestId
    const req: CanUseToolRequest = {
      request_id: requestId,
      tool_name: 'AskUserQuestion',
      input: normalizedInput,
      tool_use_id: toolUseId,
    }
    const pending = new Promise<PermissionResult>(resolve => {
      const finish = (value: PermissionResult) => {
        options.signal.removeEventListener('abort', abort)
        resolve(value)
      }
      const abort = () => {
        if (!this.pendingPermissions.delete(requestId)) return
        finish({ behavior: 'deny', message: 'aborted' })
      }
      options.signal.addEventListener('abort', abort, { once: true })
      this.pendingPermissions.set(requestId, { kind: 'dialog', resolve: finish, request: req })
    })
    this.emitToolUseOnce(toolUseId, 'AskUserQuestion', normalizedInput, null)
    this.emit('can_use_tool', req)
    return pending
  }

  private async readLoop(q: Query): Promise<void> {
    try {
      for await (const message of q) {
        // A host listener (session card/render) throwing is a dispatch bug, not
        // an SDK/transport failure: Codex isolates the same case. Keep the
        // process and the turn alive; only the iterator itself may end it.
        // Listeners are isolated per event (safeEmit); this guard only catches
        // a bug in the handler code itself.
        try { this.handleMessage(message) }
        catch (error) { logError('claude-agent-process: message dispatch failed', error) }
      }
      this.finishExit(null, null)
    } catch (e) {
      if (this.expectedExit) {
        this.finishExit(null, null)
        return
      }
      const err = await this.launcherDiagnostics.describe(e)
      logError('claude-agent-process: read loop failed', err)
      this.emit('error', err)
      this.finishExit(1, null)
    }
  }

  /** SDK 消息派生的事件逐个隔离宿主监听器异常:一个监听器抛错只记录这一个事件,
   * 同一条消息里后面的块(token_usage 之后的 result、本地命令输出之后的 tool_use 等)
   * 照常分发,回合不会因此静默卡住。 */
  private safeEmit(event: string, ...args: unknown[]): void {
    try { this.emit(event, ...args) }
    catch (error) { logError('claude-agent-process: message dispatch failed', error) }
  }

  private finishExit(code: number | null, signal: string | null): void {
    if (!this.alive) return
    this.alive = false
    this.sessionLease?.release()
    this.sessionLease = null
    this.turnActive = false
    this.nativeTurnPending = false
    this.compactionPending = false
    this.inputTurnPending = false
    this.sdkTurnOpen = false
    this.steeringInputs.clear()
    this.steeringResults = []
    this.steeringFailures = []
    this.deferredSteeringResult = null
    this.denyPendingPermissions('claude process exited')
    this.resolveExit()
    if (!this.expectedExit) logDiagnostic('claude-agent-process: unexpected process exit')
    // 与 Codex/DSH 一致：exit 监听器抛错只记录，不冒充读循环失败或逃出回调。
    try { this.emit('exit', { code, signal, expected: this.expectedExit }) }
    catch (error) { logError('claude-agent-process: exit dispatch failed', error) }
  }

  private denyPendingPermissions(message: string): void {
    for (const [id, pending] of this.pendingPermissions) {
      pending.cleanup?.()
      pending.resolve({ behavior: 'deny', message })
      this.pendingPermissions.delete(id)
    }
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    if (!this.alive) return true
    return new Promise(resolve => {
      let settled = false
      const finish = (exited: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        resolve(exited)
      }
      const timeout = setTimeout(() => finish(!this.alive), Math.max(0, timeoutMs))
      void this.exitPromise.then(() => finish(true))
    })
  }

  private resultErrorText(raw: any): string | null {
    const subtype = typeof raw.subtype === 'string' ? raw.subtype : raw.is_error ? 'error' : 'success'
    return raw.is_error === true || subtype !== 'success'
      ? Array.isArray(raw.errors) && raw.errors.length ? raw.errors.map(String).join('\n')
        : String(raw.result ?? raw.error ?? raw.api_error_message ?? subtype)
      : null
  }

  private handleMessage(message: SDKMessage): void {
    const raw = message as any
    if (raw.type === 'assistant' || raw.type === 'user') {
      // Check before dispatching any model, command, reply or result. A
      // resumed agent may see late messages from more than one previous run.
      const parent = raw.parent_tool_use_id
      const run = this.latestTaskRuns.get(raw.agent_id)
      if (this.ignoredTaskIds.has(raw.agent_id) || this.retiredAgentTools.has(parent)
        || parent && run?.toolId && parent !== run.toolId) return
      if (run?.subagent && !run.toolId && parent && this.agentLaunches.has(parent)) {
        run.toolId = parent
        this.safeEmit('bg_task_updated', {
          task_id: raw.agent_id, tool_use_id: parent, patch: {},
        } satisfies BgTaskUpdatedEvent)
      }
    }
    if (typeof raw.session_id === 'string' && raw.session_id) this.sessionId = raw.session_id
    switch (raw.type) {
      case 'system':
        this.handleSystemMessage(raw)
        return
      case 'assistant':
        this.handleAssistantMessage(raw)
        return
      case 'user':
        this.handleUserMessage(raw)
        return
      case 'result':
        this.handleResultMessage(raw)
        return
      case 'command_lifecycle':
        if (typeof raw.command_uuid !== 'string' || !['queued', 'started', 'completed', 'cancelled'].includes(raw.state)) {
          logDiagnostic('claude-agent-process: malformed command lifecycle')
          return
        }
        // 定时任务触发（CronCreate、动态 /loop 的 ScheduleWakeup、错过任务的提示）：原生开始处理这条命令时
        // 用 wakeup_source 标出，随后是一轮没有宿主输入的 init，提示词本身不出现在流里（init 的
        // `lifecycle_wakeup_source_v1` 能力）。旧版 CLI 用 user 行表示，见 handleUserMessage。
        if (raw.state === 'started' && typeof raw.wakeup_source === 'string' && raw.wakeup_source) {
          this.sdkTurnOpen = !this.compactionPending
          this.safeEmit('scheduled_turn_input', { text: '', promptId: raw.command_uuid })
        }
        if (raw.state === 'started' || raw.state === 'completed') {
          if (this.steeringInputs.delete(raw.command_uuid)) {
            this.inputTurnPending = true
            if (raw.state === 'started') this.nativeTurnPending = true
            if (raw.state === 'started') this.safeEmit('user_input_consumed', { inputId: raw.command_uuid })
          }
        }
        if (raw.state === 'cancelled' && this.steeringInputs.delete(raw.command_uuid)) {
          const error = '原生 Claude 取消了一条尚未处理的追加消息，请重新发送。'
          this.steeringFailures.push(error)
          this.safeEmit('turn_input_error', { error })
          // Cancellation outside our own stop path must not leave an already
          // completed native turn waiting forever for the discarded input.
          if (!this.steeringInputs.size && !this.inputTurnPending && !this.turnActive && this.deferredSteeringResult) {
            const deferred = this.deferredSteeringResult
            this.finishInputResult(deferred.raw, deferred.subtype, deferred.error)
          }
        }
        return
      case 'rate_limit_event':
        this.safeEmit('rate_limits_updated', raw.rate_limit_info)
        return
      case 'stream_event':
      case 'tool_progress':
        return
      default:
        logDiagnostic('claude-agent-process: unknown message')
    }
  }

  private isLateTaskEvent(raw: any): boolean {
    const id = raw.task_id
    if (typeof id !== 'string' || !id) return false
    const latest = this.latestTaskRuns.get(id)
    const runId = typeof raw.run_id === 'string' ? raw.run_id : undefined
    if (runId && latest?.runId && runId < latest.runId) return true
    if (raw.subtype === 'task_started') {
      const toolId = typeof raw.tool_use_id === 'string' && raw.tool_use_id ? raw.tool_use_id : undefined
      if (latest?.receiptOnly && (!toolId || latest.toolId === toolId)) {
        // A launch receipt can arrive before the SDK's first start event.
        latest.runId = runId
        latest.receiptOnly = false
        return false
      }
      if (latest?.subagent && latest.toolId && latest.toolId !== toolId) rememberEmittedId(this.retiredAgentTools, latest.toolId)
      if (toolId) this.retiredAgentTools.delete(toolId)
      const written = typeof raw.written_at === 'string' ? Date.parse(raw.written_at) : NaN
      this.rememberTaskRun(id, toolId, Number.isFinite(written) ? written : Date.now(), runId)
    }
    return raw.subtype === 'task_notification' && !runId && this.retiredAgentTools.has(raw.tool_use_id)
  }

  private rememberTaskRun(id: string, toolId: string | undefined, startedAt: number, runId?: string): void {
    this.latestTaskRuns.delete(id)
    this.latestTaskRuns.set(id, { runId, toolId, startedAt })
    if (this.latestTaskRuns.size > EMITTED_ID_LIMIT) this.latestTaskRuns.delete(this.latestTaskRuns.keys().next().value!)
  }

  private registerAgentReceipt(toolId: string, startedAt: number, taskId: string): void {
    if (this.ignoredTaskIds.has(taskId) || this.retiredAgentTools.has(toolId)) return
    const run = this.latestTaskRuns.get(taskId)
    if (!run) this.rememberTaskRun(taskId, toolId, startedAt)
    else if (run.toolId && run.toolId !== toolId) return
    const child = this.latestTaskRuns.get(taskId)!
    if (!run) child.receiptOnly = true
    child.toolId = toolId
    child.subagent = true
    this.observeChildRequest(taskId)
  }

  private handleSystemMessage(raw: any): void {
    if (this.isLateTaskEvent(raw)) {
      logDiagnostic('claude-agent-process: ignored event from earlier task run')
      return
    }
    switch (raw.subtype) {
      case 'background_tasks_changed':
        this.recordBackgroundTaskLevel(raw)
        return
      case 'vcs_state_changed':
      case 'hook_started':
      case 'hook_response':
      // 原生横幅文字（如“安全分类器拦下了上面的回复，带着说明再试一次”）；结论性的
      // 降级 / 未降级由下面的 model_refusal_* 事件给出。
      case 'informational':
        return
      case 'model_refusal_fallback':
      case 'model_refusal_no_fallback':
        this.handleModelRefusal(raw)
        return
      case 'init':
        if (!raw.parent_tool_use_id) this.sdkTurnOpen = !this.compactionPending
        if (this.opts.forkSession && raw.session_id === this.nativeSessionId) this.sessionLease?.releaseSource()
        if (typeof raw.model === 'string' && raw.model) this.lastModel = claudeModelKey(raw.model)
        this.lastEffort = this.opts.effort
        this.safeEmit('init', { session_id: this.sessionId, raw })
        return
      case 'session_state_changed':
        if (raw.state === 'running') this.nativeTurnPending = true
        if (raw.state === 'running' && !this.turnActive) {
          this.turnActive = true
          this.lastThinkingTokens = null
          // A checkpoint belongs to exactly one clean turn. Clear the prior
          // assistant UUID at the authoritative SDK turn boundary.
          this.lastAssistantUuid = null
          this.safeEmit('turn_started', { turn_id: raw.uuid, thread_id: this.sessionId,
            ...(this.steeringResults.length ? { retry: true } : {}) })
        } else if (raw.state === 'idle') {
          this.turnActive = false
          this.sdkTurnOpen = false
        }
        return
      case 'compact_boundary':
        this.safeEmit('context_compacted', {
          threadId: raw.session_id ?? this.sessionId ?? undefined,
          sessionId: raw.session_id ?? this.sessionId ?? undefined,
          itemId: raw.uuid,
          phase: 'event',
          sourceMethod: 'claude_agent_sdk',
          sourceType: 'compact_boundary',
          preTokens: raw.compact_metadata?.pre_tokens,
          trigger: raw.compact_metadata?.trigger,
        })
        return
      case 'api_retry':
        logError('claude-agent-process: native request retry', raw.error)
        return
      case 'thinking_tokens':
        if (typeof raw.estimated_tokens !== 'number' || !Number.isFinite(raw.estimated_tokens) || raw.estimated_tokens < 0) {
          logDiagnostic('claude-agent-process: invalid thinking token estimate')
          return
        }
        this.lastThinkingTokens = raw.estimated_tokens
        this.safeEmit('thinking_progress', { estimatedTokens: raw.estimated_tokens })
        return
      case 'permission_denied':
        logDiagnostic('claude-agent-process: permission denied')
        return
      case 'session_writes_lost':
        logDiagnostic('claude-agent-process: native session writes lost')
        // `global_config` 只是 ~/.claude.json 的改动，与对话内容无关。
        if (Array.isArray(raw.lost) && raw.lost.includes('transcript')) {
          this.safeEmit('session_writes_lost', { errorCode: typeof raw.error_code === 'string' ? raw.error_code : null })
        }
        return
      case 'local_command_output':
        if (typeof raw.content === 'string') this.safeEmit('local_command_output', { text: raw.content })
        return
      // ── 后台任务 / 子 agent 生命周期(SDK 的 task_* 消息族,统一 type:'system')
      // 交给 Session 维护主卡的后台任务列表。
      case 'task_started': {
        const taskId = String(raw.task_id ?? '')
        if (isIgnoredSdkTask(raw)) {
          if (taskId) rememberEmittedId(this.ignoredTaskIds, taskId)
          return
        }
        if (taskId) this.ignoredTaskIds.delete(taskId)
        const run = this.latestTaskRuns.get(taskId)
        if (run) {
          run.subagent ||= bgTaskTypeOf(raw.task_type, raw.subagent_type) === 'subagent'
          if (run.subagent) this.observeChildRequest(taskId)
        }
        this.safeEmit('bg_task_started', {
          task_id: taskId,
          tool_use_id: run?.toolId,
          ...(typeof raw.parent_task_id === 'string' ? { parent_task_id: raw.parent_task_id } : {}),
          task_type: typeof raw.task_type === 'string' ? raw.task_type : undefined,
          description: String(raw.description ?? ''),
          subagent_type: typeof raw.subagent_type === 'string' ? raw.subagent_type : undefined,
          workflow_name: typeof raw.workflow_name === 'string' ? raw.workflow_name : undefined,
          prompt: typeof raw.prompt === 'string' ? raw.prompt : undefined,
          ...(typeof raw.is_backgrounded === 'boolean' ? { is_backgrounded: raw.is_backgrounded } : {}),
        })
        return
      }
      case 'task_progress': {
        const taskId = String(raw.task_id ?? '')
        if (this.ignoredTaskIds.has(taskId)) return
        this.safeEmit('bg_task_progress', {
          task_id: taskId,
          description: typeof raw.description === 'string' ? raw.description : undefined,
          subagent_type: typeof raw.subagent_type === 'string' ? raw.subagent_type : undefined,
          usage: raw.usage,
          last_tool_name: typeof raw.last_tool_name === 'string' ? raw.last_tool_name : undefined,
          summary: typeof raw.summary === 'string' ? raw.summary : undefined,
        })
        return
      }
      case 'task_updated': {
        const taskId = String(raw.task_id ?? '')
        if (this.ignoredTaskIds.has(taskId)) return
        const patch = raw.patch && typeof raw.patch === 'object' ? raw.patch : {}
        // 子 Agent 结束了一轮，但它自己启动的后台工作还在跑：原生之后会唤醒它、同一任务再次汇报，
        // 这里的 completed 只是这一轮的结束，不是任务结束。
        if (patch.status === 'completed' && this.hasOwnedBackgroundWork(taskId)) {
          const { status: _status, end_time: _endTime, ...rest } = patch
          this.safeEmit('bg_task_updated', { task_id: taskId, patch: { ...rest, waiting: true, is_backgrounded: true } })
          return
        }
        this.safeEmit('bg_task_updated', { task_id: taskId, patch })
        return
      }
      case 'task_notification':
        // task_notification 是任务结算的权威信号:带终态 status + 最终 usage。
        if (typeof raw.task_id !== 'string' || !raw.task_id) {
          logDiagnostic('claude-agent-process: malformed task notification')
          return
        }
        if (this.ignoredTaskIds.has(raw.task_id) || isIgnoredSdkTask(raw)) {
          this.ignoredTaskIds.delete(raw.task_id)
          return
        }
        if (raw.status !== 'completed' && raw.status !== 'failed' && raw.status !== 'stopped') {
          logDiagnostic('claude-agent-process: unknown task status')
          return
        }
        // 这条通知不是任务的结束：子 Agent 在等它自己的后台工作，或在等它启动/唤醒的 Agent
        // （原生标记 waiting_on_agents / summary_ends_in_waiting_note）。等待以该任务的下一次
        // task_started、下一条通知或 task_updated(killed) 结束；摘要只是中途的话，按进度显示。
        if (raw.status === 'completed' && (raw.waiting_on_agents === true || raw.summary_ends_in_waiting_note === true
          || this.hasOwnedBackgroundWork(raw.task_id))) {
          logDiagnostic('claude-agent-process: subagent turn ended with work still pending')
          this.safeEmit('bg_task_updated', {
            task_id: raw.task_id,
            patch: { status: 'running', waiting: true, is_backgrounded: true },
          })
          if (typeof raw.summary === 'string' && raw.summary.trim()) {
            this.safeEmit('bg_task_progress', { task_id: raw.task_id, summary: raw.summary })
          }
          return
        }
        const currentRun = this.latestTaskRuns.get(raw.task_id)
        const reportRunId = typeof raw.run_id === 'string' && raw.run_id ? raw.run_id
          : currentRun && raw.tool_use_id && currentRun.toolId === raw.tool_use_id ? currentRun.runId : undefined
        this.safeEmit('bg_task_settled', {
          task_id: raw.task_id,
          ...(reportRunId ? { run_id: reportRunId } : {}),
          tool_use_id: typeof raw.tool_use_id === 'string' ? raw.tool_use_id : undefined,
          status: raw.status,
          summary: typeof raw.summary === 'string' ? raw.summary : undefined,
          usage: raw.usage,
          ...(raw.reason === 'worker_restart' || raw.reason === 'unfinished_at_resume' ? { no_resume_turn: true } : {}),
        })
        return
      default:
        logDiagnostic('claude-agent-process: unknown system event')
        return
    }
  }

  /** SDK `model_refusal_fallback` / `model_refusal_no_fallback`：原生安全分类器拦截了
   * 一次回复。`scope` 缺省按旧版 CLI 的会话级处理；会话级降级把 `lastModel` 改成
   * 降级模型，直到重新设置模型（`setModelSettings`）才回到原模型。 */
  private handleModelRefusal(raw: any): void {
    const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null
    const fallback = raw.subtype === 'model_refusal_fallback'
    const notice: ModelRefusalNotice = {
      kind: fallback ? 'fallback' : 'no_fallback',
      scope: raw.scope === 'local' ? 'local' : 'session',
      originalModel: text(raw.original_model),
      fallbackModel: fallback ? text(raw.fallback_model) : null,
      category: text(raw.api_refusal_category),
      explanation: text(raw.api_refusal_explanation),
      uuid: text(raw.uuid),
      retracted: Array.isArray(raw.retracted_message_uuids)
        ? raw.retracted_message_uuids.filter((id: unknown): id is string => typeof id === 'string' && !!id)
        : [],
    }
    if (!notice.originalModel || fallback && !notice.fallbackModel) {
      logDiagnostic('claude-agent-process: malformed model refusal')
    }
    if (fallback && notice.scope === 'session' && notice.fallbackModel) {
      this.refusalFallback = { originalModel: notice.originalModel, fallbackModel: notice.fallbackModel }
      this.lastModel = claudeModelKey(notice.fallbackModel)
    }
    logDiagnostic(fallback ? 'claude-agent-process: model refusal fallback' : 'claude-agent-process: model refusal without fallback')
    this.safeEmit('model_refusal', notice)
  }

  async notificationBatch(runId: string): Promise<string[]> {
    if (!this.sessionId || !this.transcriptOptions) return []
    const dir = claudeTranscriptDir(this.opts.workDir, this.transcriptOptions)
    return readClaudeNotificationBatch(dir, this.sessionId, runId)
  }

  pendingChildSettings(taskId: string, toolUseId?: string): Promise<void> | undefined {
    const run = this.latestTaskRuns.get(taskId)
    if (!run?.subagent || run.effort || (toolUseId && run.toolId && run.toolId !== toolUseId)) return
    return run.readingSettings
  }

  /** No tool call is required. The request may reach disk shortly after
   * task_started. Retry just that append window, then try again on the first
   * child response. A native tool/stop hook supersedes an in-flight read. */
  private observeChildRequest(taskId: string): void {
    const run = this.latestTaskRuns.get(taskId)
    const sessionId = this.sessionId ?? this.nativeSessionId
    if (!run?.subagent || run.effort || run.readingSettings || !sessionId || !this.transcriptOptions) return
    const dir = claudeTranscriptDir(this.opts.workDir, this.transcriptOptions)
    const current = () => this.alive && !this.expectedExit && !run.effort
      && this.latestTaskRuns.get(taskId) === run && sessionId === (this.sessionId ?? this.nativeSessionId)
    const read = async () => {
      for (const delay of [40, 120, 350, 1_000, 3_000]) {
        await new Promise<void>(resolve => setTimeout(resolve, delay).unref?.())
        if (!current()) return
        try {
          const settings = await readClaudeChildSettings(dir, sessionId, taskId, run.startedAt, run.assistantUuid)
          if (!current()) return
          if (!settings) continue
          run.effort = settings.effort
          const patch: BgTaskUpdatedEvent['patch'] = { effort: settings.effort }
          if (settings.model && !run.model) patch.model = run.model = settings.model
          this.safeEmit('bg_task_updated', { task_id: taskId, patch } satisfies BgTaskUpdatedEvent)
          return
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
    }
    run.readingSettings = read()
      .catch(error => logError('claude-agent-process: subagent settings read failed', error))
      .finally(() => { run.readingSettings = undefined })
  }

  /** A tool hook can report the applied effort while the child is still working.
   * The stop hook covers children with no tools and supplies their actual report.
   * Neither hook changes a tool/stop decision or waits for a card write. */
  private readonly observeSubagent: HookCallback = async input => {
    if ((input.hook_event_name !== 'PreToolUse' && input.hook_event_name !== 'SubagentStop')
      || !input.agent_id || !this.alive || this.expectedExit) return {}
    const run = this.latestTaskRuns.get(input.agent_id)
    if (!run?.subagent) return {}
    const model = typeof input.model === 'string' ? input.model.trim() : ''
    const level = input.effort?.level
    const patch: BgTaskUpdatedEvent['patch'] = {}
    if (!run.model && model && model !== '<synthetic>') patch.model = run.model = model
    // In default mode we pass a placeholder 'high' to the CLI alongside
    // CLAUDE_CODE_EFFORT_LEVEL=unset. Hooks echo it even when no effort went
    // over the wire. Only the actual child request can settle that case.
    if (this.opts.effort !== 'default' && isClaudeReasoningEffort(level) && level !== 'default' && level !== run.effort) {
      patch.effort = run.effort = level
    }
    if (input.hook_event_name === 'SubagentStop' && typeof input.last_assistant_message === 'string'
      && input.last_assistant_message.trim()) patch.reply = input.last_assistant_message
    if (patch.model || patch.effort || patch.reply) {
      this.safeEmit('bg_task_updated', { task_id: input.agent_id, patch } satisfies BgTaskUpdatedEvent)
    }
    return {}
  }

  /** SDK assistant.agent_id 就是 task_id。老版本只给 parent_tool_use_id，
   * 用本轮的工具关联找回任务，分块回复只在实际模型变更时刷新一次。 */
  private observeSubagentModel(agentId: string | undefined, parent: string | null, model: string): void {
    if (!agentId && parent) {
      for (const [id, run] of this.latestTaskRuns) {
        if (run.toolId === parent) { agentId = id; break }
      }
    }
    // A forwarded assistant can beat both task_started and the receipt.
    // In that window only the exact launch tool has a visible row.
    const taskId = parent && this.agentLaunches.has(parent) && (!agentId || !this.latestTaskRuns.has(agentId))
      ? parent : agentId || parent
    if (!taskId || this.ignoredTaskIds.has(taskId)) return
    const run = this.latestTaskRuns.get(taskId)
    if (run) {
      if (run.model === model) return
      run.model = model
    }
    this.safeEmit('bg_task_updated', { task_id: taskId, patch: { model } } satisfies BgTaskUpdatedEvent)
  }

  private messageParent(raw: any): string | null {
    if (typeof raw.parent_tool_use_id === 'string' && raw.parent_tool_use_id) return raw.parent_tool_use_id
    if (typeof raw.agent_id !== 'string' || !raw.agent_id) return null
    return this.latestTaskRuns.get(raw.agent_id)?.toolId || raw.agent_id
  }

  private handleAssistantMessage(raw: any): void {
    const message = raw.message
    const agentId = typeof raw.agent_id === 'string' ? raw.agent_id : undefined
    const parentToolUseId = this.messageParent(raw)
    if (agentId) {
      const run = this.latestTaskRuns.get(agentId)
      if (run?.subagent && !run.effort && !run.assistantUuid && typeof raw.uuid === 'string') {
        run.assistantUuid = raw.uuid
        this.observeChildRequest(agentId)
      }
    }
    if (!parentToolUseId) {
      this.confirmSteeringInputs(raw)
      this.lastThinkingTokens = null
    }
    // SDK/CLI 在开启子 Agent 文本转发或部分兼容路由上会把子 Agent assistant
    // 消息送进主 query() stream。只有主线程 UUID 才是本会话可 fork 的
    // checkpoint；子 Agent UUID 属于另一份 transcript，不能污染 rs/fk 锚点。
    if (!parentToolUseId && typeof raw.uuid === 'string') this.lastAssistantUuid = raw.uuid
    // footer/hi 显示主 Agent 实际在用的模型：子 Agent 的回复可能来自别的模型，
    // 本地命令输出等占位消息的 model 是 `<synthetic>`，都不能顶掉它。
    const model = typeof message?.model === 'string' ? message.model.trim() : ''
    if (model && model !== '<synthetic>') {
      if (parentToolUseId || agentId) this.observeSubagentModel(agentId, parentToolUseId, model)
      else {
        this.lastModel = claudeModelKey(model)
        // 原生自己回到了原模型（主线程回复又来自它），降级状态随之结束。
        const original = this.refusalFallback?.originalModel
        if (original && sameClaudeModel(model, original)) this.refusalFallback = null
      }
    }
    const content = Array.isArray(message?.content) ? message.content : []
    if (!parentToolUseId && typeof raw.local_command_source === 'string') {
      this.safeEmit('local_command_output', {
        text: content.flatMap((block: any) => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n'),
      })
    }
    const say = (text: string) => {
      const uuid = raw.uuid ?? message?.id
      this.safeEmit('assistant_text', { uuid, text, parentToolUseId })
      this.safeEmit('assistant_block_stop', { index: uuid, parentToolUseId })
    }
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      // forwardSubagentText also carries thinking blocks. Only explicit child
      // text belongs in details. Keep the main turn's progress parser isolated.
      const update = parentToolUseId ? null : this.progressUpdates.read(raw, block)
      if (update) {
        say(update)
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        if (!parentToolUseId) this.rememberServerToolInput(block.text)
        if (isServerToolScaffoldText(block.text)) continue
        say(block.text)
      } else if (block.type === 'tool_use' && block.name === USER_MESSAGE_TOOL && typeof block.id === 'string') {
        // 内容按正文上卡，工具调用和它的回执都不显示。
        if (!rememberEmittedId(this.emittedToolUseIds, block.id)) continue
        rememberEmittedId(this.emittedToolResultIds, block.id)
        if (typeof block.input?.text === 'string' && block.input.text.trim()) say(block.input.text)
      } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        this.emitToolUseOnce(block.id, block.name, block.input ?? {}, parentToolUseId, raw.written_at)
      } else if (block.type === 'server_tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        this.emitToolUseOnce(block.id, serverToolName(block.name), {
          tool: block.name,
          input: parentToolUseId ? block.input ?? {} : this.serverToolInput(block.name, block.input ?? {}),
        }, parentToolUseId)
      } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        this.emitToolResultOnce(
          block.tool_use_id,
          textFromServerToolResultContent(block.content),
          block.is_error === true,
          parentToolUseId,
        )
      }
    }
  }

  private emitToolUseOnce(id: string, name: string, input: any, parentToolUseId: string | null, writtenAt?: string): void {
    if (!rememberEmittedId(this.emittedToolUseIds, id)) return
    if (name === 'Agent' || name === 'Task') {
      const written = typeof writtenAt === 'string' ? Date.parse(writtenAt) : NaN
      this.agentLaunches.set(id, Number.isFinite(written) ? written : Date.now())
      if (this.agentLaunches.size > EMITTED_ID_LIMIT) this.agentLaunches.delete(this.agentLaunches.keys().next().value!)
    }
    if (!name.trim()) {
      logDiagnostic('claude-agent-process: tool name missing')
      name = 'MISS'
    }
    // parentToolUseId:子 agent 内的工具调用 = 触发它的 Task tool_use id;主线程为 null。
    // session 据此把子 agent 的逐步过程累积进对应后台 task 的 steps[]。
    this.safeEmit('tool_use', { id, name, input, parentToolUseId })
  }

  private rememberServerToolInput(text: string): void {
    const input = serverToolInputFromScaffoldText(text)
    if (!input) return
    this.pendingServerToolInputs.push(input)
    if (this.pendingServerToolInputs.length > 20) this.pendingServerToolInputs.shift()
  }

  private serverToolInput(name: string, rawInput: unknown): unknown {
    const structuredInput = rawInput
    if (
      structuredInput &&
      typeof structuredInput === 'object' &&
      !Array.isArray(structuredInput) &&
      Object.keys(structuredInput as Record<string, unknown>).length > 0
    ) {
      return structuredInput
    }
    const idx = this.pendingServerToolInputs.findIndex(item => item.name === name)
    if (idx >= 0) {
      const [item] = this.pendingServerToolInputs.splice(idx, 1)
      return item.input
    }
    return structuredInput
  }

  private emitToolResultOnce(
    toolUseId: string,
    content: string,
    isError: boolean,
    parentToolUseId: string | null,
    structured?: unknown,
  ): void {
    if (!rememberEmittedId(this.emittedToolResultIds, toolUseId)) return
    const startedAt = this.agentLaunches.get(toolUseId)
    if (startedAt !== undefined) {
      this.agentLaunches.delete(toolUseId)
      if (!isError && structured && typeof structured === 'object' && 'status' in structured
        && structured.status === 'async_launched' && 'agentId' in structured
        && typeof structured.agentId === 'string' && structured.agentId) {
        this.registerAgentReceipt(toolUseId, startedAt, structured.agentId)
      }
    }
    this.safeEmit('tool_result', {
      tool_use_id: toolUseId,
      content,
      is_error: isError,
      parentToolUseId,
      ...(structured !== undefined ? { structured } : {}),
    })
  }

  private handleUserMessage(raw: any): void {
    const rawContent = raw.message?.content
    const parentToolUseId = this.messageParent(raw)
    // CronCreate 的 SDK 定时唤醒实测形状:user + isMeta=true +
    // promptSource='sdk' + string content。手动输入是 text block 数组；图片
    // 结果虽也是 meta string，但没有 promptSource=sdk；task-notification 则
    // isMeta 为空。只认完整组合，避免普通 internal user 消息误开定时卡。
    if (
      !parentToolUseId && raw.isMeta === true &&
      raw.promptSource === 'sdk' &&
      typeof rawContent === 'string' &&
      rawContent.trim()
    ) {
      this.sdkTurnOpen = !this.compactionPending
      this.safeEmit('scheduled_turn_input', {
        text: rawContent,
        promptId: typeof raw.promptId === 'string' && raw.promptId ? raw.promptId : null,
      })
    }
    const content = Array.isArray(rawContent) ? rawContent : []
    const toolResultBlocks = content.filter((block: any) =>
      block && typeof block === 'object' && block.type === 'tool_result' && typeof block.tool_use_id === 'string')
    for (const block of toolResultBlocks) {
      const toolResult = raw.tool_use_result
      // 优先 block.content(tool_result 的标准结果文本 —— Claude Code 把 Task/
      // Read/WebSearch 等工具结果放这里);为空时才回退 tool_use_result.stdout/stderr
      // (codex 风格命令输出)。之前只看 stdout/stderr,非命令工具 output 全丢:
      // TaskCreate 的 "Task #N created" 丢失 → id 解析失败 → 任务板永远卡在待办。
      const contentText = textFromToolResultContent(block.content)
      const stdoutStderr = toolResult && typeof toolResult === 'object'
        ? [
            typeof toolResult.stdout === 'string' ? toolResult.stdout : '',
            typeof toolResult.stderr === 'string' ? toolResult.stderr : '',
          ].filter(Boolean).join('\n')
        : ''
      const output = contentText || stdoutStderr
      // tool_use_result 是该工具的原生 Output 对象(Task 工具的 {task}/{tasks}/{success,…}),
      // 整条消息只对应一个 tool_result 时才能确定归属;子 Agent 的结果原生不带它。
      const structured = toolResultBlocks.length === 1 && toolResult !== undefined && toolResult !== null
        ? toolResult
        : undefined
      this.emitToolResultOnce(block.tool_use_id, output, block.is_error === true || toolResult?.interrupted === true,
        parentToolUseId, structured)
    }
  }

  private handleResultMessage(raw: any): void {
    if (typeof raw.session_id === 'string' && raw.session_id) this.sessionId = raw.session_id
    const interrupted = this.interruptUnanswered
    this.interruptUnanswered = false
    // 续接后原生先用一个不调模型的空轮报告上个进程没跑完的后台任务。已送入的消息还排在它后面：这条 result 不是
    // 那条消息的，放过去会让用户的卡空着收尾、回答另落一张。刚打断过则照常转发：排队时被取消的消息没有自己的
    // result，Session 要靠这一条结清打断，否则会吞掉下一条消息的 result。
    if (!interrupted && !raw.is_error && raw.num_turns === 0 && raw.origin?.kind === 'task-notification'
      && (this.inputTurnPending || this.steeringInputs.size)) return
    this.turnActive = false
    this.nativeTurnPending = false
    this.nativeInputTaken = false
    this.inputTurnPending = false
    this.sdkTurnOpen = false
    const usage = usageFromSdk(raw.usage)
    const modelUsageRaw = raw.modelUsage ?? raw.model_usage
    const total = totalUsageFromModelUsage(modelUsageRaw)
    if (!usage && !total.usage) {
      logDiagnostic('claude-agent-process: result usage missing')
    }
    this.lastUsage = usage
    if (total.usage) {
      this.cumulativeUsageFromResults = cloneUsage(total.usage)
      this.lastTotalUsage = cloneUsage(total.usage)
    } else if (usage) {
      this.cumulativeUsageFromResults = addUsageTotals(this.cumulativeUsageFromResults, usage)
      this.lastTotalUsage = cloneUsage(this.cumulativeUsageFromResults)
    } else {
      this.lastTotalUsage = this.cumulativeUsageFromResults ? cloneUsage(this.cumulativeUsageFromResults) : null
    }
    // Use the current report, including decreases; a prior larger context
    // window is not evidence that this turn has the same capacity.
    if (total.contextWindow != null) {
      const routeKey = claudeRouteKey(this.opts.model, this.tokenSourceId)
      contextWindowByRoute.set(routeKey, total.contextWindow)
      // 真实窗口观测落盘(纯被动):token source 模型名 → contextWindow,spawn 侧
      // resolveSpawnModel 据此决定 [1m] 后缀(观测 1M 加 / 200K 裸名)。per-model
      // 粒度(modelUsage 的 key 即模型名),比 routeKey 聚合更准。
      if (this.tokenSourceId) {
        for (const [model, entry] of Object.entries(modelUsageRaw ?? {})) {
          const ctx = (entry as any)?.contextWindow
          if (typeof ctx === 'number' && ctx > 0) {
            observeContextWindow(this.tokenSourceId, model, ctx)
          }
        }
      }
    }
    this.lastContextWindow = contextWindowByRoute.get(claudeRouteKey(this.opts.model, this.tokenSourceId)) ?? total.contextWindow ?? null
    // 上下文占用 = session 当前上下文 = 最后一次 API call 的输入侧 token。从 claude
    // session transcript 读最后一条 assistant 的 per-call usage(transcript 带 finalize
    // 后的真实值;stream-json 的 assistant event 恒 0/0、result.usage 是 turn 聚合、
    // modelUsage 是 session 累计,都不能代表当前上下文)。与 Claude Code 底栏(omc hud)
    // context_window.current_usage 同口径。transcript 不可读 → null → footer 显 MISS。
    // transcript 读最后真实 assistant usage(跳 synthetic);文件存在但全 synthetic(DeepSeek 前 turn
    // SDK 只写占位)→ fallback result.usage 单 turn input;文件不存在(test / 新 session 首次)→ null(MISS)。
    const transcriptPath = claudeTranscriptPath(this.opts.workDir, this.sessionId ?? '', this.transcriptOptions)
    const transcriptUsage = readLastCallUsageFromTranscript(transcriptPath)
    this.lastContextTokens = contextOccupancyFromUsage(transcriptUsage)
      ?? (existsSync(transcriptPath) ? contextOccupancyFromUsage(usage) : null)
    if (this.lastTotalUsage || this.lastUsage) {
      this.safeEmit('token_usage', {
        usage: this.lastUsage,
        totalUsage: this.lastTotalUsage,
        contextWindow: this.lastContextWindow,
        threadId: this.sessionId ?? undefined,
        turnId: raw.uuid,
      })
    }
    const subtype = typeof raw.subtype === 'string' ? raw.subtype : raw.is_error ? 'error' : 'success'
    this.confirmSteeringInputs(raw)
    const resultError = this.resultErrorText(raw)
    if (this.steeringInputs.size || this.steeringResults.length) {
      this.steeringResults.push({ usage, duration: typeof raw.duration_ms === 'number' ? raw.duration_ms : null,
        turns: typeof raw.num_turns === 'number' ? raw.num_turns : 1, error: resultError })
      if (this.steeringInputs.size) {
        this.deferredSteeringResult = { raw, subtype, error: resultError }
        if (resultError) this.safeEmit('turn_input_error', { error: resultError })
        logDiagnostic('claude-agent-process: additional input consumption unconfirmed')
        return
      }
    }
    this.finishInputResult(raw, subtype, resultError)
  }

  private finishInputResult(raw: any, subtype: string, resultError: string | null): void {
    this.deferredSteeringResult = null
    const continued = this.steeringResults.splice(0)
    const errors = continued.length ? continued.flatMap(r => r.error ? [r.error] : []) : resultError ? [resultError] : []
    errors.push(...this.steeringFailures.splice(0))
    if (continued.length) {
      this.lastUsage = continued.every(r => r.usage !== null)
        ? continued.reduce<CodexUsage | null>((total, r) => addUsageTotals(total, r.usage!), null) : null
    }
    // A context-length error proves this request was too large, not that the
    // endpoint has a 200K window. Keep the reported capacity and requested model.
    this.lastResult = {
      cost_usd: null,
      cost_delta_usd: null,
      duration_ms: continued.length ? continued.every(r => r.duration !== null)
        ? continued.reduce((total, r) => total + r.duration!, 0) : null
        : typeof raw.duration_ms === 'number' ? raw.duration_ms : null,
      num_turns: continued.length ? continued.reduce((total, r) => total + r.turns, 0)
        : typeof raw.num_turns === 'number' ? raw.num_turns : 1,
      usage: this.lastUsage,
      subtype: errors.length && subtype === 'success' ? 'claude_steering_failed' : subtype,
      is_error: errors.length > 0,
    }
    // The harness stamps senderTaskId on an in-process child message.
    // Pass only that association, never peer-supplied names, text or addresses.
    const senderTaskId = raw.origin?.kind === 'peer' || raw.origin?.kind === 'observer'
      ? raw.origin.senderTaskId : undefined
    const notificationRunId = raw.origin?.kind === 'task-notification' ? raw.origin.runId : undefined
    this.safeEmit('result', {
      ...(typeof senderTaskId === 'string' && senderTaskId ? { senderTaskId } : {}),
      ...(typeof notificationRunId === 'string' && notificationRunId ? { notificationRunId } : {}),
      subtype: this.lastResult.subtype,
      is_error: this.lastResult.is_error,
      ...(this.lastResult.is_error ? {
        error: errors.join('\n'),
      } : {}),
      duration_ms: this.lastResult.duration_ms,
      usage: this.lastUsage,
      checkpoint: !this.lastResult.is_error && this.lastAssistantUuid && this.sessionId
        ? {
            provider: 'claude',
            kind: 'assistant-message',
            id: this.lastAssistantUuid,
            source: { provider: 'claude', sessionId: this.sessionId, cwd: this.opts.workDir },
          }
        : null,
    })
  }

  private confirmSteeringInputs(raw: any): void {
    if (raw.parent_tool_use_id) return
    const ids = Array.isArray(raw.user_message_uuids) ? raw.user_message_uuids : []
    for (const id of [...ids, raw.user_message_uuid]) {
      if (typeof id === 'string' && this.steeringInputs.delete(id) && raw.type !== 'result') this.inputTurnPending = true
    }
  }

  private failTurnStart(e: Error): void {
    this.turnActive = false
    this.inputTurnPending = false
    this.sdkTurnOpen = false
    this.lastAssistantUuid = null
    this.lastResult = {
      cost_usd: null,
      cost_delta_usd: null,
      duration_ms: null,
      num_turns: null,
      usage: this.lastUsage,
      subtype: 'claude_turn_start_failed',
      is_error: true,
    }
    this.emit('result', {
      subtype: this.lastResult.subtype,
      is_error: true,
      duration_ms: null,
      usage: this.lastUsage,
      error: e.message,
    })
  }
}
