import { AGENT_PROVIDERS, type AgentProvider } from '../agent-process'
import { localDayKey } from '../log'
import { digest, modelKey, type ClaudeBalanceRow, type OpenClaude, type TokenArchive } from './archive'
import type { Catalog, CatalogStatus } from './openrouter'
import { modelPrice, type Price } from './pricing'
import { TPM_HISTORY_MS, TpsCounter } from './tpm'
import type { TpmClaims } from './tpm-claims'

export const TOKEN_DAYS = 30
export const TOKEN_KINDS = ['input', 'read', 'write', 'output'] as const

/** input、read、write、output 互斥。reasoning 是 output 的子集，longWrite 是 write 的子集。 */
export interface Tokens {
  input: number
  read: number
  write: number
  output: number
  reasoning: number | null
  longWrite: number
}

export interface TokenEvent extends Tokens {
  at: number
  /** 原生请求区间。日报继续使用原计量时刻 at，速率优先使用请求结束时刻。 */
  startedAt?: number
  endedAt?: number
  model: unknown
  /** 本地去重键。原文不落盘，不能写入报告或日志。 */
  key?: string
  /** Claude 复制消息可能丢失请求编号。只有模型、消息和帧 UUID 都相同时才能额外合并。 */
  frame?: string
  /** 缓存回放只带不可逆指纹，不能对指纹再次做摘要。 */
  keyDigest?: string
  frameDigest?: string
  catalogKey?: string
  /** 仅 Claude 增量读取需要，结算按原生型号对齐，不能拿合并后的展示名作键。 */
  settlementKey?: string | null
  interim?: boolean
  /** 仅用于 Claude 结算差额。归属区间跨过本群接手时间时不将整笔差额计入本群。 */
  adjustmentFrom?: number
}

export interface SourceStatus {
  found: boolean
  files: number
  failed: number
  skipped: number
}

export interface UsageRow extends Tokens {
  day: string
  provider: AgentProvider
  model: string
  price: Price | null
  requests: number
  reasoningReports: number
}

export interface TokenReport {
  days: string[]
  asOf: number
  zone: string
  sources: Record<AgentProvider, SourceStatus>
  rows: UsageRow[]
  earlier?: UsageRow[]
  archive?: ArchiveStatus
  cacheSaveFailed?: boolean
  catalog?: CatalogStatus
}

export interface ArchiveStatus {
  reused: number
  unreadable: boolean
  saveFailed: boolean
}

export function reportPeriod(asOf: number, length = TOKEN_DAYS) {
  const date = new Date(asOf)
  date.setHours(0, 0, 0, 0)
  date.setDate(date.getDate() - length + 1)
  const start = date.getTime()
  const days = Array.from({ length }, () => {
    const day = localDayKey(date)
    date.setDate(date.getDate() + 1)
    return day
  })
  return { start, days }
}

/** 卡片与报告共用三项口径。金额先按原费率逐项计算，再与数量一样归类。 */
export function usageCategories(parts: Pick<Tokens, 'input' | 'write' | 'output' | 'read'>) {
  return { input: parts.input + parts.write, output: parts.output, cache: parts.read }
}

/** 报告的新增用量包含普通输入、缓存写入和输出。 */
export function freshTokens(t: Pick<Tokens, 'input' | 'write' | 'output'>): number {
  return t.input + t.write + t.output
}

export function totalTokens(t: Pick<Tokens, 'input' | 'read' | 'write' | 'output'>): number {
  return freshTokens(t) + t.read
}

function validCount(n: number) { return Number.isSafeInteger(n) && n >= 0 }

/** 结算与统计共用，避免在每一条回放事件上反复分配数组。 */
export function validTokens(t: Tokens, total = totalTokens(t)): boolean {
  return Number.isSafeInteger(total) && validCount(t.input) && validCount(t.read) && validCount(t.write)
    && validCount(t.longWrite) && t.longWrite <= t.write && validCount(t.output)
}

/** 同一档位的请求可先合计再计价。每个分量均用原始个数，显示前不舍入。 */
export function costParts(row: UsageRow) {
  const p = row.price
  if (!p) return null
  return {
    input: row.input * p.input / 1e6,
    read: row.read * p.read / 1e6,
    write: ((row.write - row.longWrite) * p.write + row.longWrite * p.longWrite) / 1e6,
    output: row.output * p.output / 1e6,
  }
}

export function summarize(rows: UsageRow[]) {
  const tokens = { input: 0, read: 0, write: 0, output: 0 }
  const costs = { ...tokens }
  let unpriced = 0, reasoning = 0, requests = 0, reasoningReports = 0
  for (const row of rows) {
    const parts = costParts(row)
    for (const k of TOKEN_KINDS) {
      tokens[k] += row[k]
      if (parts) costs[k] += parts[k]
    }
    if (!parts) unpriced += totalTokens(row)
    reasoning += row.reasoning ?? 0
    reasoningReports += row.reasoningReports
    requests += row.requests
  }
  const total = totalTokens(tokens)
  const usd = total > unpriced ? costs.input + costs.read + costs.write + costs.output : null
  return { tokens, costs, total, fresh: freshTokens(tokens), unpriced, usd, requests, reasoningReports,
    reasoning: reasoningReports || reasoning > 0 ? reasoning : null }
}

export type Totals = ReturnType<typeof summarize>

export function eventDigests(provider: AgentProvider, event: TokenEvent) {
  const keyDigest = event.keyDigest ?? digest(provider + ':' +
    (event.key ?? [event.at, event.input, event.read, event.write, event.output].join(':')))
  const frameDigest = event.frameDigest ?? (event.frame ? digest(event.frame) : undefined)
  return { keyDigest, frameDigest }
}

/** 目录价格按读取时的快照匹配。tps 优先合并原厂同名模型，日报保留实际路由。 */
function eventPrice(event: TokenEvent, catalog?: Catalog, tpm = false) {
  const { model, at, catalogKey } = event
  const lookup = (prompt: number) => {
    const direct = modelPrice(model, at, prompt)
    if (!catalog || tpm && direct.price) return direct
    if (catalogKey) return catalog.byKey?.(catalogKey, at, prompt) ?? direct
    return modelPrice(model, at, prompt, catalog.lookup)
  }
  const quote = lookup(event.input + event.read + event.write)
  // 结算差额可能包含多次调用，不能拿累计输入给每一笔套长上下文档。
  if (event.adjustmentFrom != null && quote.price && quote.price.tier !== lookup(0).price?.tier) {
    return { model: quote.model, price: null }
  }
  return quote
}

/** 原生解析只提交单笔记录，是否同时投给本机与会话计数器由扫描器决定。 */
export type TokenSink = Pick<TokenCollector, 'start' | 'report' | 'deferred' | 'add'> & {
  subagent?(idDigest: string, parentDigest: string): void
}

/** 日报和 tps 共用同一套校验、公开模型解析与跨文件去重。 */
export class TokenCollector {
  readonly start: number
  readonly report: TokenReport
  private readonly seen = new Set<string>()
  private readonly frames: Set<string>
  private readonly openClaude: Map<string, OpenClaude>
  /** 仅在只读 tps 扫描中记住候选帧的时刻，不修改按日存储的归档格式。 */
  private readonly openTimes = new WeakMap<UsageRow, { at: number; startedAt?: number; since: number }>()
  /** 未公开的模型也分行。指纹只用于本次扫描内合并，同一行不暴露别名。 */
  private readonly unnamed = new Map<string, string>()
  private readonly tpmNames = new Map<string, string>()
  private readonly tpmCatalogNames = new Map<string, string>()
  private rebuilding?: Map<string, TokenEvent>
  private readonly groups = new Map<string, UsageRow>()
  private readonly archive?: TokenArchive
  private readonly tpm?: TpsCounter

  /** 源文件含截止时间之后的记录时，下次仍需打开。 */
  deferred = false
  /** 仅群面板使用，排除分叉复制的旧用量及本群接手之前的原生记录。 */
  fileStart = 0

  constructor(asOf: number, target?: TokenArchive | TpsCounter, private readonly catalog?: Catalog,
    private readonly claims?: TpmClaims) {
    // 日归档和滚动计数是互斥的输出，面板不能占用日归档的请求去重键。
    if (target instanceof TpsCounter) this.tpm = target
    else this.archive = target
    const { archive } = this
    const { start, days } = reportPeriod(asOf)
    this.start = this.tpm ? asOf - TPM_HISTORY_MS : archive ? 0 : start
    this.frames = archive?.frames ?? new Set()
    this.openClaude = archive?.openClaude ?? new Map()
    if (archive?.needsFrameRebuild) this.rebuilding = new Map()
    const sources = Object.fromEntries(AGENT_PROVIDERS.map(id =>
      [id, { found: false, files: 0, failed: 0, skipped: 0 }])) as TokenReport['sources']
    this.report = { days, asOf, zone: Intl.DateTimeFormat().resolvedOptions().timeZone, sources, rows: archive?.rows ?? [] }
    if (catalog) this.report.catalog = catalog.status
    for (const row of this.report.rows) this.groups.set(this.rowKey(row), row)
    archive?.reprice(catalog?.byKey, (entry, quote) => {
      this.aggregate(entry.provider, entry.day, quote.model, quote.price, entry)
    })
  }

  private rowKey(row: Pick<UsageRow, 'provider' | 'day' | 'model' | 'price'>): string {
    return [row.provider, row.day, row.model, row.price?.source, row.price?.tier, row.price?.input, row.price?.read,
      row.price?.write, row.price?.longWrite, row.price?.output].join('|')
  }

  /** 逐次明细已经入账。tps 仍经原有时间与会话过滤，日报把可修正的差额单独保留。 */
  settleClaude(session: string, members: string[], events: TokenEvent[], sink: TokenSink): void {
    if (!this.archive) {
      for (const event of events) sink.add('claude', event)
      return
    }
    if (events.some(event => event.at > this.report.asOf)) {
      this.deferred = true
      return
    }
    const rows: ClaudeBalanceRow[] = events.map(event => {
      const { at, model, input, read, write, longWrite, output, reasoning } = event
      const quote = eventPrice(event, this.catalog)
      const unpriced = quote.model === '未收录模型' && typeof model === 'string'
        ? { modelKey: event.catalogKey ?? modelKey(model), minute: Math.floor(at / 60000) } : undefined
      return { provider: 'claude', day: localDayKey(new Date(at)), ...quote, unpriced,
        input, read, write, longWrite, output, reasoning }
    })
    this.archive.replaceClaudeBalance(digest('claude:' + session), members, rows)
  }

  finish(): TokenReport {
    // 索引升级或丢失时，先从已入账的请求恢复帧指纹，避免先读到缺请求编号的副本就再次入账。
    const pending = this.rebuilding
    this.rebuilding = undefined
    if (pending) for (const event of pending.values()) this.add('claude', event)
    // 结束块可能藏在另一文件，或者在下次扫描时才出现。未结算的用量只进入报告视图。
    const visible = new Map<string, UsageRow>()
    for (const [key, entry] of this.openClaude) {
      if (this.accounted(key, entry.frame)) {
        this.openClaude.delete(key)
        continue
      }
      const id = entry.frame ?? key
      const old = visible.get(id)
      if (!old || totalTokens(entry.row) > totalTokens(old)) visible.set(id, entry.row)
    }
    this.archive?.save()
    for (const row of visible.values()) {
      if (this.tpm) {
        const { at, startedAt, since } = this.openTimes.get(row)!
        this.tpm.add(at, row.model, row.output, row.provider, startedAt, false, since)
      } else this.aggregate('claude', row.day, row.model, row.price, row)
    }
    if (this.archive) {
      this.report.archive = this.archive.status
      for (const row of this.archive.claudeBalanceRows()) {
        this.aggregate('claude', row.day, row.model, row.price, row, true)
      }
      // 未计价条目在磁盘上按请求保留，以便断网后补价；报告中只传按日合并的用量。
      for (const entry of this.archive.unpriced) {
        this.aggregate(entry.provider, entry.day, '未收录模型', null, entry)
      }
      const [first] = this.report.days
      this.report.earlier = this.archive.rows.filter(r => r.day < first)
      this.report.rows = this.archive.rows.filter(r => r.day >= first && r.day <= this.report.days.at(-1)!)
    }
    return this.report
  }

  private accounted(key: string, frame?: string): boolean {
    if (this.claims) return this.claims.has(key, frame)
    return (this.archive?.has(key) ?? this.seen.has(key)) || this.frames.has(key) || (!!frame && this.frames.has(frame))
  }

  /** 同一次 tps 扫描的公开目录固定，只用型号，不使用价格。日报仍按每次请求的时间和档位核价。 */
  private tpmModel(event: TokenEvent): string {
    if (typeof event.model !== 'string') return 'MISS'
    const names = event.catalogKey ? this.tpmCatalogNames : this.tpmNames
    const key = event.catalogKey ?? event.model
    const known = names.get(key)
    if (known !== undefined) return known
    let { model } = eventPrice(event, this.catalog, true)
    if (model === '未收录模型') {
      const id = event.catalogKey ?? modelKey(event.model)
      model = this.unnamed.get(id) ?? `未收录模型 ${this.unnamed.size + 1}`
      this.unnamed.set(id, model)
    }
    if (key.length <= 512 && names.size < 2048) names.set(key, model)
    return model
  }

  add(provider: AgentProvider, event: TokenEvent): void {
    const at = this.tpm ? event.endedAt ?? event.at : event.at
    if (event.at > this.report.asOf || at > this.report.asOf) { this.deferred = true; return }
    if (at < this.start || at < this.fileStart) return
    if (event.adjustmentFrom != null && event.adjustmentFrom < this.fileStart) return
    const total = totalTokens(event)
    if (!Number.isFinite(event.at) || !validTokens(event, total)) {
      this.report.sources[provider].skipped++
      return
    }
    if (!total) return
    const { keyDigest: key, frameDigest: frame } = eventDigests(provider, event)
    const interim = provider === 'claude' && event.interim
    const known = this.claims ? this.claims.claim(event, key, frame, !!interim) : this.accounted(key, frame)
    if (!this.claims && !interim && frame) {
      if (!known && this.rebuilding) {
        const old = this.rebuilding.get(key)
        if (!old || total > totalTokens(old)) this.rebuilding.set(key, event)
        return
      }
      if (this.frames.has(frame) && !(this.archive?.has(key) ?? this.seen.has(key))) this.frames.add(key)
      this.frames.add(frame)
    }
    if (known) return
    if (this.tpm && !interim) {
      if (!this.claims) this.seen.add(key)
      if (event.output) this.tpm.add(at, this.tpmModel(event), event.output, provider,
        event.startedAt, event.adjustmentFrom != null, this.fileStart)
      return
    }
    const day = localDayKey(new Date(event.at))
    const { model, price } = this.tpm ? { model: this.tpmModel(event), price: null } : eventPrice(event, this.catalog)
    // 部分兼容网关的 thinking_tokens 会超过总输出。只舍弃不可信的子项，不能丢掉整笔请求。
    const n = event.reasoning
    const tokens = n != null && (!Number.isSafeInteger(n) || n < 0 || n > event.output)
      ? { ...event, reasoning: null } : event
    if (interim) {
      const old = this.openClaude.get(key)
      if (!old || total > totalTokens(old.row)) {
        const { input, read, write, longWrite, output, reasoning } = tokens
        const unpriced = !this.tpm && !price && typeof event.model === 'string'
          ? { modelKey: event.catalogKey ?? modelKey(event.model), minute: Math.floor(event.at / 60000) } : undefined
        const row = { provider, day, model, price, requests: 1,
          input, read, write, longWrite, output, reasoning, reasoningReports: reasoning == null ? 0 : 1 }
        this.openClaude.set(key, { key, frame, unpriced, row })
        if (this.tpm) this.openTimes.set(row, { at, startedAt: event.startedAt, since: this.fileStart })
      }
      return
    }
    if (this.archive) this.archive.claimDigest(day, key)
    else this.seen.add(key)
    if (!price && this.archive && typeof event.model === 'string') {
      this.archive.defer(day, provider, event.catalogKey ?? modelKey(event.model), event.at, tokens)
      return
    }
    this.aggregate(provider, day, model, price, tokens, event.adjustmentFrom != null)
  }

  private aggregate(provider: AgentProvider, day: string, model: string, price: Price | null, event: Tokens, adjustment = false): void {
    const key = this.rowKey({ provider, day, model, price }) + (adjustment ? '|balance' : '')
    let row = this.groups.get(key)
    if (!row) {
      row = { provider, day, model, price, input: 0, read: 0, write: 0, output: 0, longWrite: 0,
        reasoning: null, requests: 0, reasoningReports: 0 }
      this.groups.set(key, row)
      this.report.rows.push(row)
    }
    for (const k of TOKEN_KINDS) row[k] += event[k]
    row.longWrite += event.longWrite
    if (!adjustment) row.requests++
    if (event.reasoning != null) {
      row.reasoning = (row.reasoning ?? 0) + event.reasoning
      if (!adjustment) row.reasoningReports++
    }
  }
}
