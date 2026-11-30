/**
 * Antigravity CLI（`agy`）额度：只读运行本机 `agy -p /usage --output-format json`（`/quota` 是同一命令）。
 * agy 1.5.x 起无头模式直接回答这类只读斜杠命令：不启动 Agent 回合、不耗额度、不留下会话。
 * G1 积分另经 `agy -p /credits --output-format json` 读取（免费账号报 `no credits info found`，不显示；积分为 0 同样不显示）。
 * 账号档位只有 ACP 的 `session/new` 才报告，而它即使不发 prompt 也会留下一个会话，所以额度路径不读档位。
 * 登录与凭据仍归 agy 自己管理：Lodestar 只运行命令、解析输出，不读取凭据文件或 agy 设置。
 *
 * 实测（1.5.20，Google AI Ultra 订阅账号，2026-11-29）的 `command.data`：
 *   { description, groups: [
 *     { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon,
 *         Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon), Gemini 3.8 Flash',
 *       buckets: [{ id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction, reset_time },
 *                 { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction, reset_time }] },
 *     { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B',
 *       buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
 *                 { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] }] }
 * 同组模型共用周额度与 5 小时额度（免费账号的 Gemini 组只有周额度）。窗口在首次使用时才开始计时：没用过的窗口报满额、
 * reset_time 为 1970-01-01（epoch 0）；实测首次使用后变为「首次使用时间 + 5h / 7d」。
 */
import { agyExitText, agyFailureText, agyStderrTail, runAgyCommand, type AgyCommandResult } from './agy'
import type { CodexCredits } from './codex-credits'
import { logDiagnostic } from './log'
import type { UsageSnapshotUnified, UsageWindowUnified } from './token-source'

/** 一次额度或积分查询（含 agy 自己访问 googleapis 的时间）的上限；实测经代理约 7 秒。 */
export const AGY_USAGE_TIMEOUT_MS = 30_000
/** 积分很少变化：确定结果（含免费账号的「没有积分」）按命令路径缓存这么久，不随每次额度刷新再起进程。 */
export const AGY_CREDITS_TTL_MS = 30 * 60_000
/** 窗口 kind：`agy:<周期>:<组序号>:<桶 ID>`。不用 `fiveHour`/`weekly`，免得额度面板把它改名成「5h」「周」
 * 并把各组的周额度统统挪到最后；周期仍写在 kind 里，footer 据此取当前模型所在组的 5h 与周窗口。 */
const KIND_PREFIX = 'agy:'

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)

/** stdout 里最后一个 JSON 对象行（一次性调用的结果）。 */
function lastJsonObject(text: string): Json | null {
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (!line.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isRecord(parsed)) return parsed
    } catch {}
  }
  return null
}

/** 结果里的 `error` 可能是字符串或 `{type, message}`。 */
function nativeErrorText(error: unknown): string {
  if (typeof error === 'string') return error.trim()
  if (!isRecord(error)) return ''
  return [error.type, error.message].filter((part): part is string => typeof part === 'string' && !!part.trim()).join(': ')
}

const statusOf = (result: Json | null): string => typeof result?.status === 'string' ? result.status.toUpperCase() : ''

/** 只读的一次性 `agy -p <斜杠命令> --output-format json`：经共用的 `runAgyCommand`，超时一定结算并停掉子进程。 */
function runAgyPrint(bin: string, slash: '/usage' | '/credits', env: NodeJS.ProcessEnv, cwd: string, timeoutMs: number): Promise<AgyCommandResult> {
  return runAgyCommand(bin, ['-p', slash, '--output-format', 'json'], { env, cwd, timeoutMs })
}

/** `agy -p /usage` 的 `command.data`（含 `groups`）。失败如实报错：附原生错误与 stderr 末尾，识别登录、地区问题时附提示。 */
export async function readAgyUsageData(bin: string, env: NodeJS.ProcessEnv, cwd: string, timeoutMs = AGY_USAGE_TIMEOUT_MS): Promise<Json> {
  const out = await runAgyPrint(bin, '/usage', env, cwd, timeoutMs)
  const stderr = agyStderrTail(out.stderr)
  if (out.failure) throw new Error(agyFailureText(`agy /usage 额度查询失败（${out.failure}）`, stderr))
  const result = lastJsonObject(out.stdout)
  const command = isRecord(result?.command) ? result.command : null
  const data = isRecord(command?.data) ? command.data : null
  if (statusOf(result) === 'SUCCESS' && command?.name === 'usage' && data && Array.isArray(data.groups)) return data
  const why = out.exitCode !== 0 || out.signal ? agyExitText(out)
    : !result ? '输出无法识别'
    : statusOf(result) !== 'SUCCESS' ? `状态 ${statusOf(result) || 'MISS'}`
    : '输出缺少额度分组'
  throw new Error(agyFailureText(`agy /usage 额度查询失败（${why}）`, [nativeErrorText(result?.error), ...stderr].filter(Boolean)))
}

/** 积分数值：数字或纯数字字符串（也接受只含一个数值的对象或单元素数组）；其余格式不猜，按无法识别处理。 */
function creditAmount(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 && raw <= Number.MAX_SAFE_INTEGER ? raw : null
  if (typeof raw === 'string') return /^\d+(?:\.\d+)?$/.test(raw.trim()) ? creditAmount(Number(raw.trim())) : null
  if (Array.isArray(raw)) return raw.length === 1 ? creditAmount(raw[0]) : null
  if (isRecord(raw)) {
    const keys = ['amount', 'value', 'balance', 'remaining', 'credits'].filter(key => raw[key] !== undefined)
    return keys.length === 1 ? creditAmount(raw[keys[0]!]) : null
  }
  return null
}

/**
 * `agy -p /credits` 的 G1 积分：成功为积分快照；免费账号原生报 `no credits info found`，返回 undefined（不显示）；
 * 其他失败或无法识别为 null（显示「积分 MISS」），不影响额度本身。
 */
export async function readAgyCreditsData(bin: string, env: NodeJS.ProcessEnv, cwd: string, timeoutMs = AGY_USAGE_TIMEOUT_MS): Promise<CodexCredits | null | undefined> {
  const out = await runAgyPrint(bin, '/credits', env, cwd, timeoutMs)
  if (out.failure) {
    logDiagnostic('agy credits read failed')
    return null
  }
  const result = lastJsonObject(out.stdout)
  if (/no credits info found/i.test(`${nativeErrorText(result?.error)}\n${out.stderr}`)) return undefined
  const command = isRecord(result?.command) ? result.command : null
  if (statusOf(result) === 'SUCCESS' && command?.name === 'credits' && isRecord(command.data)) {
    const balance = creditAmount(command.data.remaining_credits)
    if (balance !== null) return { hasCredits: balance > 0, unlimited: false, balance }
  }
  logDiagnostic('agy credits read failed')
  return null
}

/** 组名的短写：去掉结尾的 models，` and ` 改成 `/`（`Gemini Models` → `Gemini`，`Claude and GPT models` → `Claude/GPT`）。 */
export function agyGroupLabel(name: string): string {
  const short = name.replace(/\s+models?\s*$/i, '').replace(/\s+and\s+/gi, '/').replace(/\s+/g, ' ').trim()
  return short || name.trim()
}

/** 组说明里列出的模型显示名（`Models within this group: A, B, C`）；说明缺失或格式不同返回空列表。 */
export function agyGroupModels(description: unknown): string[] {
  if (typeof description !== 'string') return []
  const match = /models?\s+within\s+this\s+group\s*:\s*([^\r\n]+)/i.exec(description)
  if (!match) return []
  return match[1]!.split(',').map(name => name.trim().replace(/[.。]+$/, '').trim()).filter(Boolean)
}

/** 比较模型名用：小写、合并空白、去掉结尾括注（`Claude Sonnet 4.6 (Thinking)` → `claude sonnet 4.6`）。 */
export function normalizeAgyModelName(name: string): string {
  let text = name.toLowerCase().replace(/\s+/g, ' ').trim()
  for (let previous = ''; previous !== text;) {
    previous = text
    text = text.replace(/\s*\([^()]*\)$/, '').trim()
  }
  return text
}

function bucketPeriod(bucket: Json): string {
  const raw = typeof bucket.window === 'string' ? bucket.window.trim().toLowerCase() : ''
  if (raw === '5h' || raw === 'five_hour' || raw === 'fivehour') return '5h'
  if (raw === 'weekly' || raw === 'week' || raw === '7d') return 'weekly'
  return raw.replace(/[^a-z0-9_-]/g, '') || 'other'
}

function windowFromBucket(bucket: Json, group: { index: number; label: string; models: string[] }, bucketIndex: number): UsageWindowUnified {
  const period = bucketPeriod(bucket)
  const remainingRaw = bucket.remaining_fraction
  const remaining = typeof remainingRaw === 'number' && Number.isFinite(remainingRaw) && remainingRaw >= 0 && remainingRaw <= 1 ? remainingRaw : null
  if (remaining === null) logDiagnostic('agy usage bucket without remaining fraction')
  const resetMs = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : Number.NaN
  const resetsAt = Number.isFinite(resetMs) && resetMs > 0 ? new Date(resetMs) : null
  // 满额且没有重置时间（1970-01-01）= 窗口还没开始计时：实测首次使用时才开始，重置于首次使用后 5h / 7d，
  // 所以既不估算重置时间，也不当 MISS；已用却没有重置时间的窗口仍是「重置时间 MISS」。
  const notStarted = resetsAt === null && remaining === 1
  const bucketName = typeof bucket.name === 'string' && bucket.name.trim() ? bucket.name.trim() : '额度'
  const id = typeof bucket.id === 'string' && bucket.id.trim() ? bucket.id.trim() : String(bucketIndex)
  return {
    kind: `${KIND_PREFIX}${period}:${group.index}:${id}`,
    label: `${group.label} ${period === '5h' ? '5h' : period === 'weekly' ? '周' : bucketName}`,
    // agy 自己的 `/usage` 显示取整后的剩余百分比（实测 0.99637 → 100%、0.91448 → 91%）；已用取 100 − 该值，
    // 与 agy 显示的剩余加起来恰好 100%，不会因两边各自取整差 1%。
    percent: remaining === null ? null : 100 - Math.round(remaining * 100),
    resetsAt,
    ...(notStarted ? { notStarted: true } : {}),
    ...(group.models.length ? { models: [...group.models] } : {}),
  }
}

const PERIOD_ORDER = (period: string): number => period === '5h' ? 0 : period === 'weekly' ? 1 : 2

/** `agy -p /usage` 的 data → 统一额度快照：一个桶一个窗口，组按接口顺序，组内 5h 在周之前。 */
export function agyUsageSnapshot(data: unknown, fetchedAt: number, credits?: CodexCredits | null): UsageSnapshotUnified {
  if (!isRecord(data) || !Array.isArray(data.groups)) throw new Error('agy /usage 输出缺少额度分组')
  const windows: UsageWindowUnified[] = []
  data.groups.forEach((raw, index) => {
    if (!isRecord(raw) || !Array.isArray(raw.buckets)) {
      logDiagnostic('agy usage group skipped')
      return
    }
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : `组 ${index + 1}`
    const group = { index, label: agyGroupLabel(name), models: agyGroupModels(raw.description) }
    const rows = raw.buckets.flatMap((bucket, bucketIndex) => {
      if (isRecord(bucket)) return [windowFromBucket(bucket, group, bucketIndex)]
      logDiagnostic('agy usage bucket skipped')
      return []
    })
    windows.push(...rows.map((window, order) => ({ window, order }))
      .sort((a, b) => PERIOD_ORDER(agyWindowPeriod(a.window.kind)!) - PERIOD_ORDER(agyWindowPeriod(b.window.kind)!) || a.order - b.order)
      .map(row => row.window))
  })
  return { state: 'ok', windows, fetchedAt, ...(credits !== undefined ? { credits } : {}) }
}

/** agy 窗口的周期（`5h`、`weekly` 或原生其他取值）；不是 agy 窗口时为 null。 */
export function agyWindowPeriod(kind: unknown): string | null {
  if (typeof kind !== 'string' || !kind.startsWith(KIND_PREFIX)) return null
  return kind.slice(KIND_PREFIX.length).split(':')[0] || null
}

function agyWindowGroup(kind: string): string | null {
  const parts = kind.slice(KIND_PREFIX.length).split(':')
  return parts.length >= 3 ? parts[1]! : null
}

/** 组名里可用来认模型的词（`Claude/GPT 5h` → claude、gpt）。 */
function groupKeywords(window: UsageWindowUnified): string[] {
  return window.label.toLowerCase().split(/[\s/,&+]+/)
    .filter(word => word.length >= 3 && !['models', 'model', 'and', '额度'].includes(word) && !/^\d/.test(word))
}

export interface AgyModelWindows {
  fiveHour: UsageWindowUnified | null
  weekly: UsageWindowUnified | null
}

/**
 * 当前模型所在组的 5h 与周窗口（同组模型共用额度）。依次按：组说明列出的模型名（规范化后与模型显示名或 ID 相同）、
 * 只有一个组时就是它、组名关键词（gemini / claude / gpt 等）出现在模型 ID 或显示名里且只命中一个组；都认不出为 null（MISS），不猜。
 */
export function agyModelUsageWindows(snapshot: UsageSnapshotUnified, model: { id: string; display?: string | null }): AgyModelWindows | null {
  const groups = new Map<string, UsageWindowUnified[]>()
  for (const window of snapshot.windows) {
    if (!window || typeof window !== 'object') continue
    const kind = (window as { kind?: unknown }).kind
    if (agyWindowPeriod(kind) === null) continue
    const group = agyWindowGroup(kind as string)
    if (group === null) continue
    groups.set(group, [...groups.get(group) ?? [], window])
  }
  if (!groups.size) return null
  const names = new Set([model.display, model.id, model.id.replace(/[-_]+/g, ' ')]
    .filter((name): name is string => typeof name === 'string' && !!name.trim()).map(normalizeAgyModelName))
  const all = [...groups.values()]
  const pick = (windows: UsageWindowUnified[]): AgyModelWindows => ({
    fiveHour: windows.find(window => agyWindowPeriod(window.kind) === '5h') ?? null,
    weekly: windows.find(window => agyWindowPeriod(window.kind) === 'weekly') ?? null,
  })
  const listed = all.find(windows => windows.some(window => window.models?.some(name => names.has(normalizeAgyModelName(name)))))
  if (listed) return pick(listed)
  if (all.length === 1) return pick(all[0]!)
  const haystack = [model.id, model.display ?? ''].join(' ').toLowerCase()
  const byKeyword = all.filter(windows => groupKeywords(windows[0]!).some(word => haystack.includes(word)))
  return byKeyword.length === 1 ? pick(byKeyword[0]!) : null
}

interface CreditsEntry { value: CodexCredits | null | undefined; at: number }
const creditsCache = new Map<string, CreditsEntry>()

/** 仅供测试：清掉按命令路径缓存的积分结果。 */
export function resetAgyCreditsCache(): void { creditsCache.clear() }

/**
 * 读取一次 agy 额度（含按需的积分）：额度失败即报错；积分只在缓存过期时与额度并行读取，确定结果缓存
 * `AGY_CREDITS_TTL_MS`，读取失败不缓存（下次额度刷新再试），也不让额度失败（积分记为 null，显示 MISS）。
 * 只运行不留下会话的只读斜杠命令；不经 `agy acp` 的 `session/new` 读档位——实测即使不发 prompt，agy 也会写下一个
 * 「(untitled)」会话，定期读取会弄乱用户的会话列表。
 */
export async function readAgyQuota(bin: string, env: NodeJS.ProcessEnv, cwd: string, timeoutMs = AGY_USAGE_TIMEOUT_MS): Promise<UsageSnapshotUnified> {
  const cached = creditsCache.get(bin)
  const creditsRead = cached && Date.now() - cached.at < AGY_CREDITS_TTL_MS ? Promise.resolve(cached.value)
    : readAgyCreditsData(bin, env, cwd, timeoutMs).then(value => {
      if (value !== null) creditsCache.set(bin, { value, at: Date.now() })
      return value
    }, () => null)
  // 额度失败时积分照常读完并缓存，它自己不会拒绝。
  const [data, credits] = await Promise.all([readAgyUsageData(bin, env, cwd, timeoutMs), creditsRead])
  const tier = tiers.get(bin)
  return { ...agyUsageSnapshot(data, Date.now(), credits), ...(tier ? { tier } : {}) }
}

/**
 * 账号档位（如 `Google AI Ultra`）只有 ACP 的 session/new、session/resume 报告（`_meta.antigravity.tier.name`）。额度路径
 * 自己不启动 `agy acp`——不发 prompt 的 session/new 也会在 agy 里留下空会话——而是记下主会话进程握手时看到的档位，
 * 按命令路径保存，下一次读额度时随快照带出（`hi` 与单聊面板显示在账号名后）。还没有进程打开过会话时不显示。
 */
const tiers = new Map<string, string>()

export function rememberAgyTier(command: string, tier: string): void {
  const name = tier.trim()
  if (name) tiers.set(command, name)
}

export function rememberedAgyTier(command: string): string | undefined { return tiers.get(command) }

/**
 * 读额度时 agy 报未登录：记下的档位与缓存的积分属于登出的账号，一并丢掉（`/usage` 不报账号身份，换号后旧值无从比对）。
 * 重新登录后积分照常重读，档位等下一次打开会话（session/new、session/resume）再报。
 */
export function forgetAgyAccount(command: string): void {
  tiers.delete(command)
  creditsCache.delete(command)
}

/** 仅供测试：清掉记下的档位。 */
export function resetAgyTiers(): void { tiers.clear() }
