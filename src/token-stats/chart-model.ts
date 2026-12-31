import { AGENT_PROVIDERS, type AgentProvider } from '../agent-process'
import { claudeModelDisplayName } from '../claude-model-name'
import type { Price } from './pricing'

export const providers = { codex: 'Codex', claude: 'Claude Code', dsh: 'DeepSeek Harness', agy: 'Antigravity' }
export const shortNames = { codex: 'Codex', claude: 'Claude', dsh: 'DSH', agy: 'Agy' }
export const kinds = ['input', 'output', 'cache'] as const
export const names = { input: '输入', output: '输出', cache: '缓存' }
export type Kind = typeof kinds[number]
export type Scope = AgentProvider | 'all'
export type Metric = 'total' | 'usd'
export type Interval = '日' | '周' | '月' | '年'
type Quantities = Record<Kind, number>

/** 发送给页面的最小数据。缓存读写已分别计价，只在本层合并。 */
export interface ChartRow {
  provider: AgentProvider
  day: string
  model: string
  tokens: Quantities
  costs: Quantities | null
  price: Price | null
  hits: number
  requests: number
  reasoning: number | null
}
export interface ChartData {
  periods: { id: string; label: string; days: string[] }[]
  rows: ChartRow[]
  missing: AgentProvider[]
  issues: string[]
}

export interface Filters {
  period: string
  scope: Scope
  model: string | null
  metric: Metric
  visible: Kind[]
}

export function initialFilters(): Filters {
  return { period: 'recent', scope: 'all', model: null, metric: 'total', visible: [...kinds] }
}

export function totals(rows: ChartRow[], visible: readonly Kind[] = kinds) {
  let total = 0, priced = 0, usd = 0, requests = 0, hits = 0
  let reasoning: number | null = null
  const tokens = { input: 0, output: 0, cache: 0 }
  for (const row of rows) {
    requests += row.requests
    hits += row.hits
    if (row.reasoning != null && visible.includes('output')) reasoning = (reasoning ?? 0) + row.reasoning
    for (const k of visible) {
      tokens[k] += row.tokens[k]
      total += row.tokens[k]
      if (row.costs) {
        priced += row.tokens[k]
        usd += row.costs[k]
      }
    }
  }
  const hitRate = visible.includes('input') && visible.includes('cache') && tokens.input + tokens.cache
    ? hits / (tokens.input + tokens.cache) : null
  return { tokens, total, usd: priced || !total ? usd : null, unpriced: total - priced, reasoning, requests, hits, hitRate }
}
export type Totals = ReturnType<typeof totals>

export interface Segment {
  key: string
  label: string
  short: string
  color: string
  missing?: boolean
}
export type Slice = Segment & Pick<Totals, 'total' | 'usd'>
export interface Bucket {
  caption: string
  label: string
  sum: Totals
  parts: Slice[]
}

function groupBy(rows: ChartRow[], key: (row: ChartRow) => string) {
  const groups = new Map<string, ChartRow[]>()
  for (const r of rows) {
    const id = key(r)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id)!.push(r)
  }
  return groups
}

/** 同模型可能跨多个价格档。先按每行的读单价拆分，写入保留短写和长写各自的折算结果。 */
export function cacheBreakdown(rows: ChartRow[]) {
  const groups = groupBy(rows, r => JSON.stringify([r.provider, r.model]))
  return [...groups.values()].map(items => {
    let read = 0, write = 0
    const summary = totals(items)
    for (const r of items) {
      if (!r.price || !r.costs) continue
      const hitCost = r.hits * r.price.read / 1e6
      read += hitCost
      write += r.costs.cache - hitCost
    }
    const missing = items.some(r => r.tokens.cache > 0 && (!r.price || !r.costs))
    return {
      provider: items[0].provider, model: items[0].model, requests: summary.requests,
      hits: summary.hits, writes: summary.tokens.cache - summary.hits, hitRate: summary.hitRate,
      readUsd: missing ? null : read, writeUsd: missing ? null : write,
      usd: missing ? null : read + write,
    }
  }).filter(item => item.hits + item.writes > 0)
    .sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1))
}

const tokenSegments: Segment[] = kinds.map(key => ({ key, label: names[key], short: names[key], color: key }))

/** 仅缩短模型段，保留 OpenRouter 等目录中的厂商名和筛选使用的原始 ID。 */
export function modelLabel(model: string): string {
  const start = model.lastIndexOf('/') + 1
  const id = model.slice(start)
  if (!/^claude-./i.test(id)) return model
  return model.slice(0, start) + claudeModelDisplayName(id).replace(/^claude-/i, '')
}

/** 选项按当前时段的 Token 数排序，颜色按该后端全部历史固定，换时段也能追踪同一模型。 */
function modelSegments(rows: ChartRow[], history: ChartRow[]): Segment[] {
  const rank = (items: ChartRow[]) => [...groupBy(items, r => r.model)]
    .map(([key, values]) => ({ key, total: totals(values).total }))
    .sort((a, b) => b.total - a.total || a.key.localeCompare(b.key))
  const colors = new Map(rank(history).map(({ key }, index) => [key, 'model-' + index]))
  return rank(rows).map(({ key }) => {
    const label = modelLabel(key)
    return { key, label, short: label.split('/').at(-1)!, color: colors.get(key)! }
  })
}

export function periodRows(data: ChartData, days: string[], scope: Scope): ChartRow[] {
  return data.rows.filter(r => r.day >= days[0] && r.day <= days[days.length - 1]
    && (scope === 'all' || r.provider === scope))
}

export type FilterChange =
  | { type: 'period'; value: string }
  | { type: 'scope'; value: Scope }
  | { type: 'model'; value: string | null }
  | { type: 'metric'; value: Metric }
  | { type: 'kind'; value: Kind }

export function changeFilter(data: ChartData, old: Filters, change: FilterChange): Filters {
  switch (change.type) {
    case 'kind': {
      const visible = kinds.filter(k => k === change.value ? !old.visible.includes(k) : old.visible.includes(k))
      return { ...old, visible }
    }
    case 'metric': return { ...old, metric: change.value }
    case 'scope': return { ...old, scope: change.value, model: null }
    case 'model': return { ...old, model: old.scope === 'all' ? null : change.value }
    case 'period': {
      const period = data.periods.find(p => p.id === change.value)
      if (!period) return old
      const keep = old.model && periodRows(data, period.days, old.scope).some(r => r.model === old.model)
      return { ...old, period: period.id, model: keep ? old.model : null }
    }
  }
}

const shortDay = (day: string) => day.slice(5).replace('-', '/')
const weekday = (day: string) => '日一二三四五六'[new Date(day + 'T12:00:00Z').getUTCDay()]

function series(rows: ChartRow[], dates: string[], visible: Kind[], split: (rows: ChartRow[]) => Slice[], interval: Interval): Bucket[] {
  const key = (day: string, i: number) => interval === '日' ? day : interval === '周' ? String(Math.floor(i / 7))
    : interval === '月' ? day.slice(0, 7) : day.slice(0, 4)
  const daily = groupBy(rows, r => r.day)
  const groups = new Map<string, { first: string; last: string; items: ChartRow[] }>()
  for (const [i, day] of dates.entries()) {
    const id = key(day, i)
    if (!groups.has(id)) groups.set(id, { first: day, last: day, items: [] })
    const group = groups.get(id)!
    group.last = day
    group.items.push(...daily.get(day) ?? [])
  }
  return [...groups].map(([id, { first, last, items }]) => {
    const caption = interval === '日' ? `${shortDay(first)}　周${weekday(first)}`
      : interval === '周' ? `${shortDay(first)} – ${shortDay(last)}` : id
    const label = interval === '月' ? id.slice(2).replace('-', '/') : interval === '年' ? id : shortDay(first)
    return { caption, label, sum: totals(items, visible), parts: split(items) }
  })
}

/** 选后端后，下一级只读这个后端的模型。选到单个模型后，末级按三类用量拆分。 */
export function chartView(data: ChartData, filters: Filters) {
  const { scope, model, visible } = filters
  const period = data.periods.find(p => p.id === filters.period)!
  const { days } = period
  const backend = periodRows(data, days, scope)
  const models = scope === 'all' ? [] : modelSegments(backend, data.rows.filter(r => r.provider === scope))
  const rows = model ? backend.filter(row => row.model === model) : backend
  const level = scope === 'all' ? 'scope' : model ? 'kind' : 'model'
  const segments: Segment[] = level === 'scope' ? AGENT_PROVIDERS.map(key => ({
    key, label: providers[key], short: shortNames[key], color: key,
    missing: data.missing.includes(key) && !rows.some(row => row.provider === key),
  })) : level === 'model' ? models : tokenSegments
  function split(items: ChartRow[]): Slice[] {
    const groups = level === 'kind' ? null : groupBy(items, r => level === 'scope' ? r.provider : r.model)
    return segments.map(segment => {
      const { total, usd } = groups
        ? totals(groups.get(segment.key) ?? [], visible)
        : totals(items, visible.filter(k => k === segment.key))
      return { ...segment, total, usd }
    })
  }
  const interval: Interval = days.length <= 30 ? '日' : days.length <= 210 ? '周' : days.length <= 900 ? '月' : '年'
  const detail: Interval = days.length <= 90 ? '日' : '月'
  const buckets = series(rows, days, visible, split, interval)
  const ledger = interval === detail ? buckets : series(rows, days, visible, () => [], detail)
  const categories = kinds.map(kind => ({ kind, ...totals(rows, [kind]) }))
  return {
    period, level, filters, models, rows, labels: segments, categories, distribution: split(rows),
    sum: totals(rows, visible), interval, detail, buckets, ledger,
  }
}
export type ChartView = ReturnType<typeof chartView>
