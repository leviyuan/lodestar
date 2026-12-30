import { AGENT_PROVIDERS, type AgentProvider } from '../agent-process'
import { localDayKey } from '../log'
import type { TokenArchive } from './archive'
import type { Catalog, CatalogStatus } from './openrouter'
import { modelPrice, type Price } from './pricing'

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
  model: unknown
  /** 本地去重键。原文不落盘，不能写入报告或日志。 */
  key?: string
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

export function totalTokens(t: Pick<Tokens, 'input' | 'read' | 'write' | 'output'>): number {
  return t.input + t.read + t.write + t.output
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
  return { tokens, costs, total, unpriced, usd, requests, reasoningReports, reasoning: reasoningReports ? reasoning : null }
}

export type Totals = ReturnType<typeof summarize>

/** 只向主线程交付按日聚合的数值和公开模型名称。 */
export class TokenCollector {
  readonly start: number
  readonly report: TokenReport
  private readonly seen = new Set<string>()
  private readonly groups = new Map<string, UsageRow>()

  /** 源文件含截止时间之后的记录时，下次仍需打开。 */
  deferred = false

  constructor(asOf: number, private readonly archive?: TokenArchive, private readonly catalog?: Catalog) {
    const { start, days } = reportPeriod(asOf)
    this.start = archive ? 0 : start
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

  finish(): TokenReport {
    if (this.archive) {
      this.archive.save()
      this.report.archive = this.archive.status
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

  add(provider: AgentProvider, event: TokenEvent): void {
    if (event.at > this.report.asOf) { this.deferred = true; return }
    if (event.at < this.start) return
    const total = totalTokens(event)
    if (!Number.isFinite(event.at) || !Number.isSafeInteger(total)
      || [event.input, event.read, event.write, event.longWrite, event.output]
        .some(v => !Number.isSafeInteger(v) || v < 0)
      || event.longWrite > event.write) {
      this.report.sources[provider].skipped++
      return
    }
    if (!total) return
    const day = localDayKey(new Date(event.at))
    const identity = provider + ':' + (event.key ?? [event.at, event.input, event.read, event.write, event.output].join(':'))
    if (this.archive) {
      if (!this.archive.claim(day, identity)) return
    } else {
      if (this.seen.has(identity)) return
      this.seen.add(identity)
    }
    const { model, price } = modelPrice(event.model, event.at, total - event.output, this.catalog?.lookup)
    // 部分兼容网关的 thinking_tokens 会超过总输出。只舍弃不可信的子项，不能丢掉整笔请求。
    const n = event.reasoning
    const tokens = n != null && (!Number.isSafeInteger(n) || n < 0 || n > event.output)
      ? { ...event, reasoning: null } : event
    if (!price && this.archive && typeof event.model === 'string') {
      this.archive.defer(day, provider, event.model, event.at, tokens)
      return
    }
    this.aggregate(provider, day, model, price, tokens)
  }

  private aggregate(provider: AgentProvider, day: string, model: string, price: Price | null, event: Tokens): void {
    const key = this.rowKey({ provider, day, model, price })
    let row = this.groups.get(key)
    if (!row) {
      row = { provider, day, model, price, input: 0, read: 0, write: 0, output: 0, longWrite: 0,
        reasoning: null, requests: 0, reasoningReports: 0 }
      this.groups.set(key, row)
      this.report.rows.push(row)
    }
    for (const k of TOKEN_KINDS) row[k] += event[k]
    row.longWrite += event.longWrite
    row.requests++
    if (event.reasoning != null) {
      row.reasoning = (row.reasoning ?? 0) + event.reasoning
      row.reasoningReports++
    }
  }
}
