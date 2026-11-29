/**
 * Antigravity CLI（`agy`）：定位本机命令、读取并解析 `agy models` 目录、把模型与档位换回原生 slug，
 * 以及经官方 ACP 服务（`agy acp`）列出历史会话。
 * 登录（OAuth）或 API Key 由用户在 agy 里自行配置；Lodestar 只调用本机命令，不读写 agy 的凭据或设置。
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { AGY_REASONING_EFFORTS, type AgentReasoningEffort, type AgyReasoningEffort } from './agent-process'
import type { ConversationSummary } from './conversation'
import { logDiagnostic } from './log'
import { terminateProcessTree } from './process-tree'
import { tokenSourceRuntimeModel, type TokenSource, type TokenSourceModel } from './token-source'

export const AGY_DISPLAY = 'Antigravity'
export const AGY_MODELS_TIMEOUT_MS = 30_000
/** `agy acp` 列会话（启动、初始化与全部分页）的总时限。 */
export const AGY_ACP_TIMEOUT_MS = 20_000
/** 作为参数传给 agy 的值（slug、会话 ID）：经 argv 数组传递、不经 shell，仍拒绝以 `-` 开头或含空白的值。 */
export const AGY_SAFE_ARG = /^[A-Za-z0-9][\w./:@+-]*$/
/** 宿主约定块的开头标签：AgyProcess 把它附在新会话第一条输入里。 */
export const AGY_HOST_INSTRUCTIONS_TAG = '<lodestar-host-instructions>'
/** agy 以第一条用户消息作会话标题；旧版 Lodestar 把宿主约定放在第一条输入开头，这类会话的标题只剩约定块的标签。 */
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

function effortSuffix(slug: string): Exclude<AgyReasoningEffort, 'default'> | null {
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
    const suffix = effortSuffix(slug)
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
  const trimmed = title.trim()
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

function acpErrorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>
    const message = typeof record.message === 'string' ? record.message.trim() : ''
    const code = typeof record.code === 'number' ? ` (code ${record.code})` : ''
    if (message || code) return `${message || 'MISS'}${code}`
  }
  return typeof error === 'string' && error.trim() ? error.trim() : 'MISS'
}

/** 关闭 stdin 让它自行退出；1 秒内没退出就 SIGTERM，再 2 秒还没退出就 SIGKILL。不会留下仍在运行的 `agy acp`。 */
async function stopAcpChild(child: ChildProcess, closed: Promise<void>, isClosed: () => boolean): Promise<void> {
  // 没能启动（没有 pid）的进程不会再有 close 事件，也没有可结束的对象。
  if (isClosed() || child.pid === undefined) return
  const within = (ms: number) => new Promise<boolean>(done => {
    const timer = setTimeout(() => done(false), ms)
    timer.unref?.()
    void closed.then(() => { clearTimeout(timer); done(true) })
  })
  const signal = (value: NodeJS.Signals) => {
    if (terminateProcessTree(child, value)) return
    try { child.kill(value) } catch {}
  }
  try { child.stdin?.end() } catch {}
  if (await within(1_000)) return
  signal('SIGTERM')
  if (await within(2_000)) return
  signal('SIGKILL')
  await within(1_000)
}

/** `agy acp`（换行分隔的 JSON-RPC 2.0）：initialize 后逐页 `session/list`。失败、超时如实报错，不返回部分结果。 */
function readAgyAcpSessions(command: string, env: Record<string, string | undefined>, cwd: string, timeoutMs: number): Promise<AgyAcpSession[]> {
  return new Promise((resolvePromise, reject) => {
    if (!existsSync(cwd)) {
      reject(new Error('工作目录不存在，无法查询 Antigravity CLI 会话列表'))
      return
    }
    let child: ChildProcess
    try {
      child = spawn(command, ['acp'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true })
    } catch (error) {
      reject(new Error(agyFailureText(`agy acp 会话列表查询失败（${agySpawnFailureText(error)}）`)))
      return
    }
    let stderr = ''
    let closed = false
    let settled = false
    let nextId = 0
    const waiting = new Map<number, (message: Record<string, unknown>) => void>()
    const sessions: AgyAcpSession[] = []
    const closedPromise = new Promise<void>(done => child.once('close', () => { closed = true; done() }))
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (error: Error | null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      waiting.clear()
      void stopAcpChild(child, closedPromise, () => closed).then(() => {
        if (error) reject(error)
        else resolvePromise(sessions)
      })
    }
    timer = setTimeout(() => finish(new Error(agyFailureText(
      `agy acp 会话列表查询超时（${Math.round(timeoutMs / 1000)}s）`, agyStderrTail(stderr)))), timeoutMs)
    timer.unref?.()
    child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-8192) })
    child.stdin?.on('error', () => {}) // EPIPE after an early exit; the exit itself reports the failure
    child.on('error', error => finish(new Error(agyFailureText(`agy acp 会话列表查询失败（${agySpawnFailureText(error)}）`,
      agyStderrTail(stderr)))))
    child.on('exit', (code, signal) => {
      // 列表返回前就退出：等 stderr 排空（close）再报告；后台孙进程占着管道时最多再等 1 秒。
      const report = () => finish(new Error(agyFailureText(
        `agy acp 在会话列表返回前已退出（${signal ? `被信号 ${signal} 终止` : `退出码 ${code ?? 'MISS'}`}）`, agyStderrTail(stderr))))
      const fallback = setTimeout(report, 1_000)
      fallback.unref?.()
      void closedPromise.then(() => { clearTimeout(fallback); report() })
    })
    const send = (message: Record<string, unknown>) => {
      try { child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n') }
      catch (error) { finish(new Error(`agy acp 无法写入请求：${error instanceof Error ? error.message : String(error)}`)) }
    }
    if (child.stdout) {
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
        if (settled || !line.trim()) return
        let message: Record<string, unknown>
        try {
          const parsed = JSON.parse(line)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
          message = parsed
        } catch {
          logDiagnostic('agy: acp non-JSON line')
          return
        }
        const hasMethod = typeof message.method === 'string'
        if (!hasMethod && typeof message.id === 'number' && waiting.has(message.id)) {
          waiting.get(message.id)!(message)
          return
        }
        // agy 发来的请求（权限、读文件等）：列会话用不到，回 Method not found，免得它一直等。
        if (hasMethod && message.id !== undefined && message.id !== null) {
          send({ id: message.id, error: { code: -32601, message: 'Method not supported by Lodestar session listing' } })
        }
      })
    }
    const request = (method: string, params: Record<string, unknown>) => new Promise<unknown>((resolveRequest, rejectRequest) => {
      const id = ++nextId
      waiting.set(id, message => {
        waiting.delete(id)
        if (message.error !== undefined && message.error !== null) {
          rejectRequest(new Error(agyFailureText(`agy acp ${method} 失败`, [acpErrorText(message.error), ...agyStderrTail(stderr)])))
        } else resolveRequest(message.result)
      })
      send({ id, method, params })
    })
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
export async function listAgyConversations(
  command: string, env: Record<string, string | undefined>, workDir: string, timeoutMs = AGY_ACP_TIMEOUT_MS,
): Promise<ConversationSummary[]> {
  const sessions = await readAgyAcpSessions(command, env, workDir, timeoutMs)
  const target = canonicalDir(workDir)
  const canonical = new Map<string, string>()
  const rows: ConversationSummary[] = []
  const seen = new Set<string>()
  for (const session of sessions) {
    let dir = canonical.get(session.cwd)
    if (dir === undefined) {
      dir = canonicalDir(session.cwd)
      canonical.set(session.cwd, dir)
    }
    if (dir !== target || seen.has(session.sessionId)) continue
    seen.add(session.sessionId)
    rows.push({ provider: 'agy', sessionId: session.sessionId, cwd: workDir, preview: agySessionTitle(session.title), ts: session.updatedAt })
  }
  return rows.sort((a, b) => b.ts - a.ts)
}

/** 只读查询本机目录：经清洗的环境、中性工作目录、有界超时；失败如实报错，不猜测模型。 */
export function readAgyModels(bin: string, env: NodeJS.ProcessEnv, cwd: string, timeoutMs = AGY_MODELS_TIMEOUT_MS): Promise<AgyCatalogEntry[]> {
  return new Promise((resolve, reject) => {
    execFile(bin, ['models'], { env, cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code as unknown
          const reason = code === 'ENOENT' ? '命令不存在'
            : typeof code === 'string' ? `命令无法执行（${code}）`
            : error.killed ? `超时（${timeoutMs / 1000}s）`
            : `退出码 ${typeof code === 'number' ? code : 'MISS'}`
          reject(new Error(agyFailureText(`agy models 查询失败（${reason}）`, agyStderrTail(String(stderr)))))
          return
        }
        const entries = parseAgyModels(String(stdout))
        if (!entries.length) {
          reject(new Error(agyFailureText('agy models 没有列出任何模型（输出为空或格式无法识别）', agyStderrTail(String(stderr)))))
          return
        }
        resolve(entries)
      })
  })
}
