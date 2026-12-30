/**
 * Antigravity CLI（`agy`）：定位本机命令、读取并解析 `agy models` 目录、把模型与档位换回原生 slug，
 * 以及经官方 ACP 服务（`agy acp`）列出历史会话。
 * 登录（OAuth）或 API Key 由用户在 agy 里自行配置；Lodestar 只调用本机命令，不读写 agy 的凭据或设置。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { AGY_REASONING_EFFORTS, type AgentReasoningEffort, type AgyReasoningEffort } from './agent-process'
import { AgyAcpConnection, AgyAcpRpcError } from './agy-acp'
import type { ConversationSummary } from './conversation'
import { logDiagnostic } from './log'
import { terminateProcessTree } from './process-tree'
import { tokenSourceRuntimeModel, type TokenSource, type TokenSourceModel } from './token-source'

export const AGY_DISPLAY = 'Antigravity'
export const AGY_MODELS_TIMEOUT_MS = 30_000
/** 自主唤醒没有 end_turn。一轮模型调用可能超过一分钟，首段汇报和相邻步骤都留出同样的时间。 */
export const AGY_WAKE_GRACE_MS = 120_000
/** `agy acp` 列会话（启动、初始化与全部分页）的总时限。 */
export const AGY_ACP_TIMEOUT_MS = 20_000
/** 作为参数传给 agy 的值（slug、会话 ID）：经 argv 数组传递、不经 shell，仍拒绝以 `-` 开头或含空白的值。 */
export const AGY_SAFE_ARG = /^[A-Za-z0-9][\w./:@+-]*$/
/** 旧版 Lodestar（stream-json 后端）把宿主约定块放进新会话的第一条输入；现在约定经 ACP 的系统提示追加下发，
 * 这个标签只用来识别旧会话的标题。 */
export const AGY_HOST_INSTRUCTIONS_TAG = '<lodestar-host-instructions>'
/** agy 以第一条用户消息作会话标题；更早的版本把宿主约定放在第一条输入开头，这类会话的标题只剩约定块的标签。 */
export const AGY_HOST_INSTRUCTIONS_TITLE = '（Lodestar 会话，开头为宿主约定）'

/** 认证失败时 agy 的报错（官方：未认证的无头运行以 `authentication required` 失败）。 */
const AUTH_FAILURE = /authentication required|not authenticated|unauthenticated|login required|not logged in|please (?:log ?in|sign in)/i
export const AGY_LOGIN_HINT = '请在运行 Lodestar 的本机执行一次 agy 完成登录，或在 agy 设置中配置 API Key 模式（GEMINI_API_KEY 须对 Lodestar 服务进程可见）'
/** 出口地区不受支持（实测：`not eligible … not currently available in your location`，403）。 */
const LOCATION_FAILURE = /not (?:currently )?available in your (?:location|country|region)|unsupported (?:location|country|region)/i
export const AGY_LOCATION_HINT = '谷歌按出口 IP 判断地区：请把 agy 访问 googleapis.com 的代理出口换到谷歌 AI 支持的地区（如美国），香港、中国内地等地区不可用'

type Lookup = {
  pathEnv?: string
  homeDir?: string
  localAppData?: string
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
}

/** 显式配置的路径必须存在；未配置时依次查 PATH 和官方安装器的默认目录
 * （macOS/Linux `~/.local/bin/agy`，Windows `%LOCALAPPDATA%\agy\bin\agy.exe`）。 */
export function findAgy(configured: string | undefined, lookup: Lookup = {}): string | null {
  const exists = lookup.exists ?? existsSync
  const home = lookup.homeDir ?? homedir()
  const bin = configured?.trim()
  if (bin) {
    const path = bin === '~' || bin.startsWith('~/') ? join(home, bin.slice(1)) : bin
    if (!exists(path)) throw new Error(`[token_source.agy].bin 指向的文件不存在: ${bin}`)
    return path
  }
  const windows = (lookup.platform ?? process.platform) === 'win32'
  const name = windows ? 'agy.exe' : 'agy'
  const localAppData = lookup.localAppData ?? process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
  const directories = [
    ...(lookup.pathEnv ?? process.env.PATH ?? '').split(windows ? ';' : delimiter),
    windows ? join(localAppData, 'agy', 'bin') : join(home, '.local', 'bin'),
  ].filter(Boolean)
  for (const directory of directories) {
    const candidate = join(directory, name)
    if (exists(candidate)) return candidate
  }
  return null
}

export interface AgyCatalogEntry {
  slug: string
  display: string
}

/** 官方示例中 slug 全小写并带连字符（`gemini-4-neon-xhigh`）；首列不像 slug 的行（表头、提示、空行）一律跳过。 */
const SLUG = /^[a-z0-9][a-z0-9._-]*$/
/** 列表项可能带的前导标记（`* `、`- `、`• `）。 */
const BULLET = /^[*•>-]\s+/

/** 解析 `agy models` 输出：每行「slug + 空白 + 显示名」，没有 JSON 模式。 */
export function parseAgyModels(stdout: string): AgyCatalogEntry[] {
  const entries: AgyCatalogEntry[] = []
  const seen = new Set<string>()
  for (const raw of stdout.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n/)) {
    const line = raw.trim().replace(BULLET, '')
    const match = /^(\S+)(?:\s+(.*))?$/.exec(line)
    if (!match) continue
    const slug = match[1]!
    if (!SLUG.test(slug) || !slug.includes('-') || seen.has(slug)) continue
    seen.add(slug)
    entries.push({ slug, display: match[2]?.trim() || slug })
  }
  return entries
}

/** 显示名末尾的档位括注（`Gemini 4 Neon (XHigh)` → `Gemini 4 Neon`）；其他括注保留。 */
function displayWithoutEffort(display: string): string {
  return display.replace(/\s*\((?:low|medium|high|x-?high|max)\)\s*$/i, '').trim()
}

export function agyEffortSuffix(slug: string): Exclude<AgyReasoningEffort, 'default'> | null {
  const at = slug.lastIndexOf('-')
  if (at <= 0) return null
  const suffix = slug.slice(at + 1)
  return (AGY_REASONING_EFFORTS as readonly string[]).includes(suffix) ? suffix as Exclude<AgyReasoningEffort, 'default'> : null
}

/**
 * 末段是档位（low/medium/high/xhigh/max）的 slug 合并为一个模型（去掉该段），档位按 low→max 排列；
 * 没有档位后缀的 slug 自成一个模型，档位只有 `default`（不选档位）。默认档位：有 high 用 high，
 * 否则取最高一档；配置的 effort 在该模型支持时优先。每个档位记住目录里的原 slug，启动时原样使用。
 */
export function groupAgyModels(entries: AgyCatalogEntry[], configuredEffort?: string): TokenSourceModel[] {
  const groups = new Map<string, { display: string; slugs: Map<AgyReasoningEffort, string> }>()
  for (const { slug, display } of entries) {
    const suffix = agyEffortSuffix(slug)
    const model = suffix ? slug.slice(0, slug.length - suffix.length - 1) : slug
    const group = groups.get(model) ?? { display: displayWithoutEffort(display) || model, slugs: new Map() }
    const effort: AgyReasoningEffort = suffix ?? 'default'
    if (!group.slugs.has(effort)) group.slugs.set(effort, slug)
    groups.set(model, group)
  }
  const order: AgyReasoningEffort[] = ['default', ...AGY_REASONING_EFFORTS]
  return [...groups].map(([model, group]) => {
    const efforts = order.filter(effort => group.slugs.has(effort))
    const native = efforts.filter(effort => effort !== 'default')
    const fallback: AgyReasoningEffort = native.includes('high') ? 'high' : native.at(-1) ?? 'default'
    const defaultEffort = configuredEffort && (efforts as string[]).includes(configuredEffort)
      ? configuredEffort as AgyReasoningEffort : fallback
    return { model, display: group.display, efforts, defaultEffort,
      effortModelIds: Object.fromEntries(group.slugs) as Partial<Record<AgentReasoningEffort, string>> }
  })
}

/** 模型 + 档位 → 传给 `--model` 的原生 slug：只用目录里记下的 slug；补录模型只有 default 档，原样使用补录的 ID。 */
export function agyLaunchModel(source: TokenSource, model: string, effort: AgentReasoningEffort): string | undefined {
  const entry = tokenSourceRuntimeModel(source, model)
  if (!entry || !entry.efforts.includes(effort)) return undefined
  return entry.effortModelIds?.[effort] ?? (effort === 'default' ? entry.model : undefined)
}

/** 这一档来自 `agy models` 目录（逐档记下了原生 slug）。补录模型没有 `effortModelIds`：agy 认不认要等它确认。 */
export function agyCatalogModel(source: TokenSource, model: string, effort: AgentReasoningEffort): boolean {
  return !!tokenSourceRuntimeModel(source, model)?.effortModelIds?.[effort]
}

/** stderr 只保留最后几行，供失败提示展示给用户，不写日志。 */
export function agyStderrTail(text: string, lines = 3): string[] {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    .map(agyErrorLine).filter((line, index, all) => all.indexOf(line) === index)
    .slice(-lines).map(line => line.length > 300 ? `${line.slice(0, 300)}…` : line)
}

/** agy 在 stderr 附一行 `AGY_ERROR: {...}`（实测 1.5.19：short_error、status、error_code 等）；只展示 short_error。 */
function agyErrorLine(line: string): string {
  if (!line.startsWith('AGY_ERROR:')) return line
  try {
    const parsed = JSON.parse(line.slice('AGY_ERROR:'.length)) as { short_error?: unknown }
    return typeof parsed.short_error === 'string' && parsed.short_error.trim() ? parsed.short_error.trim() : line
  } catch { return line }
}

/** 用户可见的失败说明：摘要 + stderr 末尾几行；识别到认证失败时附登录提示。 */
export function agyFailureText(summary: string, details: string[] = []): string {
  const detail = details.filter(Boolean).join('；')
  const text = detail ? `${summary}：${detail}` : summary
  const all = `${summary}\n${detail}`
  if (AUTH_FAILURE.test(all)) return `${text}。${AGY_LOGIN_HINT}`
  return LOCATION_FAILURE.test(all) ? `${text}。${AGY_LOCATION_HINT}` : text
}

/** spawn 失败（同步抛出或异步 error 事件）的用户可见说明。 */
export function agySpawnFailureText(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' ? '找不到 agy 命令'
    : `无法启动（${typeof code === 'string' ? code : error instanceof Error ? error.message : String(error)}）`
}

/**
 * 比较目录用：存在的部分取 realpath（macOS 把 `/var/...` 报成 `/private/var/...`，软链接也归一），
 * 不存在的尾段原样接在后面，目录已删除时仍能比较。
 */
export function canonicalDir(path: string): string {
  const missing: string[] = []
  let current = resolve(path)
  for (;;) {
    try {
      const real = realpathSync(current)
      return missing.length ? join(real, ...missing.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(path)
      missing.push(basename(current))
      current = parent
    }
  }
}

/** rs 列表展示的会话标题：以宿主约定块开头的（旧版 Lodestar 建的会话）换成中性占位，不显示原始标签。 */
export function agySessionTitle(title: string): string {
  // agy 按字节截断长标题再加 `..`，会把汉字切成替换字符（实测 `有哪些？��..`）：去掉这些残字。
  const trimmed = title.replace(/�+/g, '').trim()
  return trimmed.startsWith(AGY_HOST_INSTRUCTIONS_TAG) ? AGY_HOST_INSTRUCTIONS_TITLE : trimmed
}

interface AgyAcpSession {
  sessionId: string
  cwd: string
  title: string
  updatedAt: number
}

/** 分页上限：每页都要一次往返，防止游标异常时无休止地请求。 */
const ACP_MAX_PAGES = 200

/** 一行 `session/list` 结果；缺会话 ID、绝对 cwd 或可解析的 updatedAt 的行不展示（不编造时间或目录）。 */
function parseAcpSession(raw: unknown): AgyAcpSession | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const row = raw as Record<string, unknown>
  const sessionId = typeof row.sessionId === 'string' ? row.sessionId.trim() : ''
  if (!AGY_SAFE_ARG.test(sessionId)) return null
  if (typeof row.cwd !== 'string' || !isAbsolute(row.cwd)) return null
  const updatedAt = typeof row.updatedAt === 'string' ? Date.parse(row.updatedAt) : Number.NaN
  if (!Number.isFinite(updatedAt)) return null
  return { sessionId, cwd: row.cwd, title: typeof row.title === 'string' ? row.title : '', updatedAt }
}

function acpPage(result: unknown): { sessions: AgyAcpSession[]; nextCursor: string | null } {
  const record = result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : null
  if (!record || !Array.isArray(record.sessions)) throw new Error('agy acp 的 session/list 返回格式无法识别（缺少 sessions 列表）')
  const sessions: AgyAcpSession[] = []
  for (const raw of record.sessions) {
    const session = parseAcpSession(raw)
    if (session) sessions.push(session)
    else logDiagnostic('agy: acp session row skipped')
  }
  const cursor = record.nextCursor
  return { sessions, nextCursor: typeof cursor === 'string' && cursor ? cursor : null }
}

/** `agy acp`（换行分隔的 JSON-RPC 2.0）：initialize 后逐页 `session/list`。失败、超时如实报错，不返回部分结果。
 * 查完关闭 stdin 让它退出；1 秒内没退出就 SIGTERM，再 2 秒还没退出就 SIGKILL，不会留下仍在运行的 `agy acp`。 */
function readAgyAcpSessions(command: string, env: Record<string, string | undefined>, cwd: string, timeoutMs: number): Promise<AgyAcpSession[]> {
  return new Promise((resolvePromise, reject) => {
    if (!existsSync(cwd)) {
      reject(new Error('工作目录不存在，无法查询 Antigravity CLI 会话列表'))
      return
    }
    let settled = false
    const sessions: AgyAcpSession[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    // 列会话用不到 agy 发来的请求（权限、读文件等）：连接默认回 Method not found，免得它一直等。
    let connection: AgyAcpConnection
    const finish = (error: Error | null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      void connection.stop({ stdinMs: 1_000, termMs: 2_000, killMs: 1_000 }).then(() => {
        if (error) reject(error)
        else resolvePromise(sessions)
      })
    }
    try {
      connection = new AgyAcpConnection({
        command, args: ['acp'], cwd, env,
        // 列表返回前就退出：等 stderr 排空（close）再报告；后台孙进程占着管道时最多再等 1 秒。
        closeAfterExitMs: 1_000,
        handlers: {
          onClose: () => {
            const stderr = agyStderrTail(connection.stderr)
            if (connection.spawnError) {
              finish(new Error(agyFailureText(`agy acp 会话列表查询失败（${agySpawnFailureText(connection.spawnError)}）`, stderr)))
              return
            }
            const signal = connection.exitSignal
            finish(new Error(agyFailureText(
              `agy acp 在会话列表返回前已退出（${signal ? `被信号 ${signal} 终止` : `退出码 ${connection.exitCode ?? 'MISS'}`}）`, stderr)))
          },
        },
      })
    } catch (error) {
      reject(new Error(agyFailureText(`agy acp 会话列表查询失败（${agySpawnFailureText(error)}）`)))
      return
    }
    timer = setTimeout(() => finish(new Error(agyFailureText(
      `agy acp 会话列表查询超时（${Math.round(timeoutMs / 1000)}s）`, agyStderrTail(connection.stderr)))), timeoutMs)
    timer.unref?.()
    const request = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      try { return await connection.request(method, params) }
      catch (error) {
        if (error instanceof AgyAcpRpcError) {
          throw new Error(agyFailureText(`agy acp ${method} 失败`, [error.message, ...agyStderrTail(connection.stderr)]))
        }
        throw error
      }
    }
    const run = async () => {
      await request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      })
      const seen = new Set<string>()
      let cursor: string | null = null
      for (let page = 0; ; page++) {
        if (page >= ACP_MAX_PAGES) throw new Error(`agy acp 会话列表超过 ${ACP_MAX_PAGES} 页，已停止读取`)
        // 实测 agy 忽略 cwd 参数、返回本机全部会话：仍按协议传入，结果由调用方按目录过滤。
        const result = await request('session/list', { cwd, ...(cursor ? { cursor } : {}) })
        const { sessions: rows, nextCursor } = acpPage(result)
        sessions.push(...rows)
        if (!nextCursor) return
        if (seen.has(nextCursor)) throw new Error('agy acp 会话列表的分页游标重复，已停止读取')
        seen.add(nextCursor)
        cursor = nextCursor
      }
    }
    run().then(() => finish(null), error => finish(error instanceof Error ? error : new Error(String(error))))
  })
}

/**
 * 列出与 workDir 同目录的 Antigravity 会话（经官方 `agy acp` 的 `session/list`），按更新时间倒序。
 * agy 返回本机全部会话，这里按目录过滤：两侧都取 realpath 后比较。行里的 cwd 统一写成 workDir，
 * 与 Session 的工作目录一致（续接时据此校验）。查询失败如实报错，不返回编造或部分的列表。
 */
/**
 * `session/list` 报告的工作目录可能按 URI 转义：实测 agy 1.5.20 把 WT 目录 `test-mac[gemini]` 报成 `test-mac%5Bgemini%5D`
 * （空格、中文等同理）。比较时原样路径与解码后的路径都试；解码失败（不成对的 `%`）只用原样路径。
 */
export function agyCwdCandidates(cwd: string): string[] {
  if (!cwd.includes('%')) return [cwd]
  try {
    const decoded = decodeURIComponent(cwd)
    return decoded === cwd ? [cwd] : [cwd, decoded]
  } catch { return [cwd] }
}

export async function listAgyConversations(
  command: string, env: Record<string, string | undefined>, workDir: string, timeoutMs = AGY_ACP_TIMEOUT_MS,
): Promise<ConversationSummary[]> {
  const sessions = await readAgyAcpSessions(command, env, workDir, timeoutMs)
  const target = canonicalDir(workDir)
  const canonical = new Map<string, string>()
  const canonicalOf = (path: string): string => {
    let dir = canonical.get(path)
    if (dir === undefined) {
      dir = canonicalDir(path)
      canonical.set(path, dir)
    }
    return dir
  }
  const rows: ConversationSummary[] = []
  const seen = new Set<string>()
  for (const session of sessions) {
    if (!agyCwdCandidates(session.cwd).some(candidate => canonicalOf(candidate) === target) || seen.has(session.sessionId)) continue
    seen.add(session.sessionId)
    rows.push({ provider: 'agy', sessionId: session.sessionId, cwd: workDir, preview: agySessionTitle(session.title), ts: session.updatedAt })
  }
  return rows.sort((a, b) => b.ts - a.ts)
}

/** 一次性 agy 子命令超时后，SIGTERM 到 SIGKILL 的宽限。 */
export const AGY_KILL_GRACE_MS = 2_000
/** 子进程退出后等输出排空（close）的上限：它的孙进程可能一直占着管道。 */
const AGY_DRAIN_AFTER_EXIT_MS = 2_000
const AGY_STDOUT_CAP = 4 * 1024 * 1024
const AGY_STDERR_TAIL = 64 * 1024

export interface AgyCommandResult {
  stdout: string
  /** 只保留末尾一段，供失败提示使用。 */
  stderr: string
  /** 退出码；被信号终止时为 null。 */
  exitCode: number | null
  signal: string | null
  /** 没能运行、输出超限或超时（`命令不存在`、`命令无法执行（EACCES）`、`超时（30s）`）：此时不看退出码与输出。 */
  failure: string | null
}

export interface AgyCommandOptions {
  env: NodeJS.ProcessEnv
  cwd: string
  timeoutMs: number
  killGraceMs?: number
  drainMs?: number
  maxBuffer?: number
}

function commandSpawnFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code as unknown
  return code === 'ENOENT' ? '命令不存在'
    : `命令无法执行（${typeof code === 'string' ? code : error instanceof Error ? error.message : String(error)}）`
}

/** 字节流末尾至多 `max` 字节，起点挪到 UTF-8 字符边界：不把截断处的多字节字符解成替换字符。 */
export function utf8Tail<T extends ArrayBufferLike>(bytes: Buffer<T>, max: number): Buffer<T> {
  let start = Math.max(0, bytes.length - max)
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++
  return bytes.subarray(start)
}

/** 退出状态的说明：`退出码 N` 或 `被信号 SIGKILL 终止`。 */
export function agyExitText(result: Pick<AgyCommandResult, 'exitCode' | 'signal'>): string {
  return result.signal ? `被信号 ${result.signal} 终止` : `退出码 ${result.exitCode ?? 'MISS'}`
}

/**
 * 一次性只读运行本机 agy 子命令（`agy models`、`agy -p /usage` 等）：argv 数组、不经 shell、隐藏窗口，stdin 接空，
 * stdout 有上限、stderr 只留末尾。总是结算：超时那一刻就以超时结束，同时 SIGTERM（Windows 结束整个进程树），
 * 宽限后 SIGKILL；不等子进程关闭——Bun 的 execFile 在子进程忽略 SIGTERM 时永远不回调，后台刷新会一直挂着。
 * 子进程退出后最多再等 `drainMs` 排空输出，占着管道的孙进程不会让读取悬着。只返回结果，不抛错。
 */
export function runAgyCommand(bin: string, args: readonly string[], options: AgyCommandOptions): Promise<AgyCommandResult> {
  return new Promise(resolvePromise => {
    let child: ChildProcess
    try {
      child = spawn(bin, [...args], { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true })
    } catch (error) {
      resolvePromise({ stdout: '', stderr: '', exitCode: null, signal: null, failure: commandSpawnFailure(error) })
      return
    }
    const maxBuffer = options.maxBuffer ?? AGY_STDOUT_CAP
    const stdout: Buffer[] = []
    let stdoutBytes = 0
    let stderr = Buffer.alloc(0)
    let exitCode: number | null = null
    let signal: string | null = null
    let exited = false
    let settled = false
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const send = (value: NodeJS.Signals) => {
      // 没能启动的子进程没有 pid：kill 可能落到 daemon 自己的进程组上，什么也不发。
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
      if (terminateProcessTree(child, value)) return
      try { child.kill(value) } catch {}
    }
    const stop = () => {
      send('SIGTERM')
      // 结算之后仍要确保它退出；这个计时不拖住事件循环。
      const kill = setTimeout(() => send('SIGKILL'), options.killGraceMs ?? AGY_KILL_GRACE_MS)
      kill.unref?.()
    }
    const finish = (failure: string | null) => {
      if (settled) return
      settled = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      // 不再读取：子进程或占着管道的孙进程都不能让这次读取悬着。
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolvePromise({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: stderr.toString('utf8'), exitCode, signal, failure })
    }
    const after = (ms: number, run: () => void) => {
      const timer = setTimeout(() => { timers.delete(timer); run() }, Math.max(0, ms))
      timers.add(timer)
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > maxBuffer) {
        stop()
        finish(`输出超过 ${Math.round(maxBuffer / 1024)}KB 上限`)
        return
      }
      stdout.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk])
      if (stderr.length > AGY_STDERR_TAIL * 2) stderr = utf8Tail(stderr, AGY_STDERR_TAIL)
    })
    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})
    child.on('error', error => {
      // 启动失败（ENOENT、EACCES）不一定再有 exit/close；运行中的 error（如发信号失败）等退出或超时。
      if (child.pid === undefined) finish(commandSpawnFailure(error))
    })
    child.on('exit', (code, value) => {
      exited = true
      exitCode = code
      signal = value
      after(options.drainMs ?? AGY_DRAIN_AFTER_EXIT_MS, () => finish(null))
    })
    child.on('close', (code, value) => {
      if (!exited) { exitCode = code; signal = value }
      finish(null)
    })
    after(options.timeoutMs, () => {
      // 已经退出、只是在等输出排空：按退出结算，不算超时。
      if (exited) { finish(null); return }
      stop()
      finish(`超时（${options.timeoutMs / 1000}s）`)
    })
  })
}

/** 只读查询本机目录：经清洗的环境、中性工作目录、有界超时；失败如实报错，不猜测模型。 */
export async function readAgyModels(bin: string, env: NodeJS.ProcessEnv, cwd: string, timeoutMs = AGY_MODELS_TIMEOUT_MS): Promise<AgyCatalogEntry[]> {
  const result = await runAgyCommand(bin, ['models'], { env, cwd, timeoutMs })
  const stderr = agyStderrTail(result.stderr)
  const reason = result.failure ?? (result.exitCode !== 0 || result.signal ? agyExitText(result) : null)
  if (reason) throw new Error(agyFailureText(`agy models 查询失败（${reason}）`, stderr))
  const entries = parseAgyModels(result.stdout)
  if (!entries.length) throw new Error(agyFailureText('agy models 没有列出任何模型（输出为空或格式无法识别）', stderr))
  return entries
}
