/**
 * Antigravity CLI（`agy`）：定位本机命令、读取并解析 `agy models` 目录、把模型与档位换回原生 slug。
 * 登录（OAuth）或 API Key 由用户在 agy 里自行配置；Lodestar 只调用本机命令，不读写 agy 的凭据或设置。
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { AGY_REASONING_EFFORTS, type AgentReasoningEffort, type AgyReasoningEffort } from './agent-process'
import { tokenSourceRuntimeModel, type TokenSource, type TokenSourceModel } from './token-source'

export const AGY_DISPLAY = 'Antigravity'
export const AGY_MODELS_TIMEOUT_MS = 30_000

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
