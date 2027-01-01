import { describe, expect, test } from 'bun:test'
import { cacheBreakdown, changeFilter, chartView, initialFilters, kinds, modelLabel, totals, type ChartData, type Filters } from './chart-model'
import { arcs, details, distribution, geometry, linePaths, modelChoices, renderPage, timeline } from './chart-view'
import { chartData, renderTokenReport } from './html'
import { SessionRecords } from './records'
import { summarize, TokenCollector } from './report'
import { AGENT_PROVIDERS } from '../agent-process'
import { effectiveTurnTokens, freshTurnInput } from '../codex-usage'
import { statsResultText } from '../cards/token-stats'

const now = new Date(2026, 11, 31, 14).getTime()

function fixture() {
  const c = new TokenCollector(now)
  const parser = new SessionRecords('claude', c)
  // Sum of short/long writes is the aggregate creation count. It is not a second write.
  for (const [id, splitOnly] of [['one', false], ['two', true]] as const) {
    parser.line(Buffer.from(JSON.stringify({
      type: 'assistant', timestamp: new Date(now).toISOString(), requestId: id,
      message: { id, model: 'claude-opus-5-5', usage: {
        input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 1000,
        ...(splitOnly ? {} : { cache_creation_input_tokens: 60 }),
        cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 20 },
        output_tokens_details: { thinking_tokens: 3 },
      } },
    })))
  }
  parser.finish()
  c.add('claude', { at: now - 1000, model: 'glm-5.3', input: 23, read: 500, write: 0, longWrite: 0, output: 90, reasoning: 17 })
  // A namesake from a different backend must never enter the selected backend's distribution.
  c.add('dsh', { at: now, model: 'glm-5.3', input: 5000, read: 600, write: 0, longWrite: 0, output: 735, reasoning: 0 })
  c.add('codex', { at: now, model: 'gpt-6.3-astra', input: 900, read: 1_000_000, write: 15,
    longWrite: 5, output: 300, reasoning: 280 })
  return c.report
}

function variants() {
  return Array.from({ length: 1 << kinds.length }, (_, bits) => kinds.filter((_, i) => (bits & (1 << i)) !== 0))
}

describe('chart selection and three exclusive usage categories', () => {
  test('all four backends put writes in input and reads in cache throughout the UI', () => {
    for (const provider of AGENT_PROVIDERS) {
      const usage = { input_tokens: provider === 'codex' ? 1000 : 50, cache_creation_input_tokens: 150,
        cache_read_input_tokens: 800, output_tokens: 30, reasoning_output_tokens: 20 }
      const collector = new TokenCollector(now)
      collector.add(provider, { at: now, model: 'claude-opus-5-5', input: 50, write: 150, longWrite: 50,
        read: 800, output: 30, reasoning: 20 })
      const report = collector.finish()
      const data = chartData(report)
      const view = chartView(data, { ...initialFilters(), scope: provider })
      expect(view.sum.tokens).toEqual({ input: 200, output: 30, cache: 800 })
      expect(view.sum.total).toBe(1030)
      expect(freshTurnInput(usage, provider)).toBe(view.sum.tokens.input)
      expect(effectiveTurnTokens(usage, provider)).toBe(totals(data.rows, ['input', 'output']).total)
      expect(statsResultText(report)).toContain('输入 200 · 输出 30 · 缓存 800')
      expect(view.sum.hitRate).toBe(0.8)
    }
  })

  test('Fable shares use the selected measure and the individual day, while the ring uses weighted period totals', () => {
    const c = new TokenCollector(now)
    const fable = 'claude-fable-5-2', opus = 'claude-opus-5-6'
    const add = (daysAgo: number, model: string, output: number, read: number) => c.add('claude', {
      at: new Date(2026, 11, 31 - daysAgo, 12).getTime(), model, key: daysAgo + model,
      input: 0, read, write: 0, longWrite: 0, output, reasoning: null,
    })
    add(7, 'claude-opus-5-5', 0, 100_000_000)
    add(6, fable, 1_000_000, 0)
    add(6, opus, 2_000_000, 0)
    add(0, fable, 0, 10_000_000)
    add(0, opus, 0, 30_000_000)
    const data = chartData(c.report)
    const filters: Filters = { ...initialFilters(), scope: 'claude', metric: 'usd' }
    const month = chartView(data, filters)
    const week = chartView(data, changeFilter(data, filters, { type: 'period', value: 'week' }))
    expect(month.buckets).toHaveLength(30)
    expect(week.buckets).toHaveLength(7)
    expect(week.period.days[0]).toBe('2026-12-25')
    expect(week.period.days.at(-1)).toBe('2026-12-31')
    expect(week.sum.usd).toBe(88)
    const i = week.labels.findIndex(p => p.key === fable)
    expect(week.labels[i].color).toBe(month.labels.find(p => p.key === fable)!.color)
    expect(week.labels[i].label).toBe('Fable 5.2')
    expect(week.labels.some(p => p.key === 'claude-opus-5-5')).toBe(false)
    const frame = geometry(week)
    const share = (bar: number[]) => bar[i] / bar.reduce((a, b) => a + b)
    expect(share(frame.bars[0])).toBeCloseTo(0.5, 10)
    expect(share(frame.bars[6])).toBeCloseTo(0.25, 10)
    expect(frame.shares[i]).toBeCloseTo(100 * 42 / 88, 10)
    const plot = timeline(week, frame)
    expect(plot).toMatch(/Fable 5\.2[^$]*\$40\.00<\/b>\s*<small>50\.0%/)
    expect(plot).toMatch(/Fable 5\.2[^$]*\$2\.00<\/b>\s*<small>25\.0%/)
    expect(distribution(week, frame)).toContain('47.7%')
    const tokens = chartView(data, { ...week.filters, metric: 'total' })
    expect(share(geometry(tokens).bars[0])).toBeCloseTo(1 / 3, 10)
    const output = chartView(data, { ...week.filters, visible: ['output'] })
    expect(geometry(output).shares[i]).toBeCloseTo(50, 10)
    expect(output.buckets[6].sum.usd).toBe(0)
  })

  test('Claude labels are short throughout the report, and raw model IDs still select the right price and usage', () => {
    const data = chartData(fixture())
    const id = 'claude-opus-5-5'
    const state: Filters = { ...initialFilters(), scope: 'claude' }
    const view = chartView(data, state)
    expect(modelLabel('anthropic/claude-opus-5-6')).toBe('anthropic/Opus 5.6')
    expect(modelLabel('Claude-Fable-5-2')).toBe('Fable 5.2')
    expect(modelLabel('claude-next')).toBe('next')
    expect(modelLabel('demo/my-claude-model')).toBe('demo/my-claude-model')
    expect(modelLabel('glm-5.3')).toBe('glm-5.3')
    const options = modelChoices(view)
    expect(options).toContain(`data-value="${id}"`)
    expect(options).toContain(`<option value="${id}">Opus 5.5</option>`)
    expect(distribution(view, geometry(view))).toContain('title="Opus 5.5"')
    const specific = chartView(data, changeFilter(data, state, { type: 'model', value: id }))
    expect(specific.sum.total).toBe(2240)
    expect(specific.rows.map(r => r.model)).toEqual([id])
    expect(details(specific)).toContain('Claude Code　·　Opus 5.5')
    expect(details(specific)).toContain('<th scope="row">Opus 5.5</th>')
    expect(details(specific)).toContain('Anthropic ↗')
    for (const selected of [view, specific, chartView(data, initialFilters())]) {
      expect(renderPage(data, selected, '').replace(/<[^>]*>/g, '')).not.toMatch(/claude-/i)
    }
  })

  test('partial history warnings distinguish read errors from skipped records without naming files', () => {
    const report = fixture()
    report.sources.claude = { found: true, files: 20, failed: 1, skipped: 2 }
    expect(chartData(report).issues).toContain('Claude Code 历史不完整（读取失败 1 项、跳过 2 条记录）')
  })

  test('cache details include hits only, preserving backend isolation and missing prices', () => {
    const c = new TokenCollector(now)
    const add = (key: string, read: number, write: number, longWrite: number) => c.add('claude', {
      key, model: 'claude-haiku-5-5', at: now, input: 1, read, write, longWrite, output: 10, reasoning: null,
    })
    add('short', 1000, 100, 60)
    add('long', 200000, 1000, 500)
    c.add('agy', { key: 'other', model: 'claude-haiku-5-5', at: now, input: 0,
      read: 1, write: 0, longWrite: 0, output: 1, reasoning: null })
    c.add('claude', { key: 'unpriced', model: 'private-unknown', at: now, input: 0,
      read: 12, write: 9, longWrite: 0, output: 0, reasoning: null })
    const data = chartData(c.report)
    const split = cacheBreakdown(data.rows)
    expect(split).toHaveLength(3)
    const h = split[0]
    expect(h).toMatchObject({ provider: 'claude', model: 'claude-haiku-5-5', hits: 201000, requests: 2 })
    expect(h.usd).toBeCloseTo((1000 * .01 + 200000 * .05) / 1e6, 12)
    const inputs = data.rows.filter(r => r.provider === 'claude' && r.model === 'claude-haiku-5-5')
    expect(totals(inputs, ['input']).total).toBe(1102)
    expect(totals(inputs, ['input']).usd).toBeCloseTo((.1 + .5 + 40 * .125 + 60 * .2 + 500 * .625 + 500) / 1e6, 12)
    expect(h.hitRate).toBeCloseTo(201000 / (201000 + 1100 + 2), 12)
    expect(split.at(-1)).toMatchObject({ hits: 12, usd: null })
    const state: Filters = { ...initialFilters(), scope: 'claude' }
    const html = details(chartView(data, state))
    expect(html).toContain('缓存明细')
    expect(html).toContain('Claude Code · 2 次调用')
    expect(html).toContain('201,000 Tokens')
    expect(html).toContain('每次平均')
    expect(html).not.toContain('Antigravity')
    expect(html).not.toMatch(/NaN|undefined|private-unknown/)
    expect(details(chartView(data, { ...state, visible: ['input', 'output'] }))).not.toContain('缓存明细')
    const cacheOnly = details(chartView(data, { ...state, visible: ['cache'] }))
    expect(cacheOnly).toContain('缓存明细')
    expect(cacheOnly).not.toContain('命中率')
  })

  test('Claude unifies every cache component exactly once, with individual original token rates', () => {
    const report = fixture()
    const data = chartData(report)
    const row = data.rows.find(r => r.model === 'claude-opus-5-5')!
    expect(row.tokens).toEqual({ input: 220, output: 20, cache: 2000 })
    expect(row.costs!.cache).toBeCloseTo(2000 * .2 / 1e6, 12)
    expect(row.costs!.input).toBeCloseTo((100 * 4 + 80 * 5 + 40 * 8) / 1e6, 12)
    expect(row.costs!.output).toBeCloseTo(20 * 20 / 1e6, 12)
    expect(totals([row], ['cache'])).toMatchObject({ total: 2000, reasoning: null, hitRate: null })
    expect(totals([row], ['input', 'output'])).toMatchObject({ total: 240, reasoning: 6, hitRate: null })
    expect(totals([row], ['output']).total).toBe(20)
    const original = summarize(report.rows)
    const combined = totals(data.rows)
    expect(combined.total).toBe(original.total)
    expect(combined.usd).toBeCloseTo(original.usd!, 12)
    expect(combined.hitRate).toBeCloseTo(original.tokens.read / (original.total - original.tokens.output), 12)
  })

  test('all 8 masks and both measures re-evaluate totals, daily values, model shares and geometry at all three levels', () => {
    const data = chartData(fixture())
    for (const [scope, model] of [['all', null], ['claude', null], ['claude', 'glm-5.3']] as const) {
      for (const metric of ['total', 'usd'] as const) for (const visible of variants()) {
        const state: Filters = { scope, model, metric, visible, period: 'recent' }
        const view = chartView(data, state)
        const frame = geometry(view)
        const rows = data.rows.filter(row => (scope === 'all' || row.provider === scope) && (!model || row.model === model))
        const expected = rows.flatMap(row => visible.map(k => metric === 'total' ? row.tokens[k] : row.costs![k]))
          .reduce((a, b) => a + b, 0)
        expect(view.sum[metric]).toBeCloseTo(expected, 10)
        expect(view.distribution.reduce((n, s) => n + s[metric]!, 0)).toBeCloseTo(expected, 10)
        expect(view.buckets.at(-1)!.sum[metric]).toBeCloseTo(expected, 10)
        expect(view.ledger).toHaveLength(30)
        expect(frame.shares.reduce((a, b) => a + b, 0)).toBeCloseTo(expected ? 100 : 0, 8)
        expect(frame.bars.every(b => b.reduce((n, v) => n + v, 0) <= 100.00001)).toBe(true)
        expect(frame.curve.every(y => y == null || y >= 0 && y <= 100.00001)).toBe(true)
        expect(arcs(frame.shares).every(segment => Number.isFinite(segment.offset) && segment.width >= 0)).toBe(true)
        expect(linePaths(frame.curve).line).not.toMatch(/NaN|Infinity/)
        expect(details(view).includes('<th>输入</th>')).toBe(visible.includes('input'))
        expect(details(view).includes('<th>输出</th>')).toBe(visible.includes('output'))
        expect(details(view).includes('<th>缓存</th>')).toBe(visible.includes('cache'))
        expect(details(view)).not.toMatch(/<th>缓存写入|<th>缓存读取|<th>普通输入/)
        expect(details(view).includes('已记录推理')).toBe(visible.includes('output'))
      }
    }
    const full = geometry(chartView(data, initialFilters()))
    const noCache = geometry(chartView(data, changeFilter(data, initialFilters(), { type: 'kind', value: 'cache' })))
    expect(noCache.upperGrid).not.toBe(full.upperGrid)
    expect(noCache.bars.at(-1)!.reduce((a, b) => a + b)).toBeGreaterThan(75)
  })

  test('scope → model → kind is reflected in controls, legends, prices and stacks, preserving unchecked categories', () => {
    const data = chartData(fixture())
    let state = initialFilters()
    const testLevel = (type: 'scope' | 'model' | 'kind', heading: string, keys: string[]) => {
      const view = chartView(data, state)
      expect(view.level).toBe(type)
      expect(view.buckets.at(-1)!.parts.map(x => x.key)).toEqual(keys)
      expect(view.distribution.map(x => x.key)).toEqual(keys)
      expect(distribution(view, geometry(view))).toContain(heading)
      return view
    }
    expect(modelChoices(testLevel('scope', '后端分布', ['codex', 'claude', 'dsh', 'agy']))).toBe('')
    state = changeFilter(data, state, { type: 'kind', value: 'cache' })
    state = changeFilter(data, state, { type: 'scope', value: 'claude' })
    const view = testLevel('model', '模型分布', ['claude-opus-5-5', 'glm-5.3'])
    expect(view.sum.total).toBe(353)
    expect(modelChoices(view)).toContain('全部模型')
    expect(modelChoices(view)).not.toContain('gpt-6.3-astra')
    state = changeFilter(data, state, { type: 'model', value: 'glm-5.3' })
    const specific = testLevel('kind', 'Token 构成', ['input', 'output', 'cache'])
    expect(specific.sum.total).toBe(113)
    expect(specific.sum.reasoning).toBe(17)
    expect(details(specific)).not.toContain('claude-opus-5-5')
    expect(specific.distribution[2].total).toBe(0)
    state = changeFilter(data, state, { type: 'scope', value: 'dsh' })
    expect(state.model).toBeNull()
    expect(state.visible).toEqual(['input', 'output'])
    expect(chartView(data, state).sum.total).toBe(5735)
  })

  test('model choices follow the selected period, recover on empty history, and remain usable when the category is absent', () => {
    const report = fixture()
    report.earlier = [{ ...report.rows[0]!, day: '2026-10-20', model: 'older' }]
    const data = chartData(report)
    const old: Filters = { ...initialFilters(), period: 'history', scope: 'claude', model: 'older', visible: ['output'] }
    const state = changeFilter(data, old, { type: 'period', value: 'recent' })
    expect(state).toMatchObject({ scope: 'claude', model: null, visible: ['output'] })
    expect(changeFilter(data, { ...old, model: 'glm-5.3' }, { type: 'period', value: 'recent' }).model).toBe('glm-5.3')
    const empty = chartView(data, { ...state, scope: 'agy' })
    expect(empty.labels).toHaveLength(0)
    expect(renderPage(data, empty, '')).toContain('暂无用量')
    const zero = chartView(data, { ...state, visible: [] })
    expect(zero.sum.total).toBe(0)
    expect(zero.sum.usd).toBe(0)
    expect(modelChoices(zero)).toContain('glm-5.3')
  })

  test('pricing gaps are scoped to visible categories, an unpriced interval leaves a gap in the price curve', () => {
    const c = new TokenCollector(now)
    c.add('agy', { at: now, model: 'unknown', input: 0, read: 500, write: 0, longWrite: 0, output: 0, reasoning: null })
    const data = chartData(c.report)
    const view = chartView(data, initialFilters())
    expect(view.sum).toMatchObject({ unpriced: 500, usd: null })
    expect(geometry(view).curve.at(-1)).toBeNull()
    const omitted = chartView(data, { ...initialFilters(), visible: ['input', 'output'] })
    expect(omitted.sum).toMatchObject({ unpriced: 0, usd: 0 })
  })

  test('embedded history cannot terminate the non-executable template or inject event handlers', () => {
    const report = fixture()
    report.rows[0].model = '</template><script>alert("payload")</script><img src=x>'
    const html = renderTokenReport(report)
    expect(html.match(/<script>/g)).toHaveLength(1)
    expect(html.match(/<\/template>/g)).toHaveLength(1)
    expect(html).not.toContain('<img src=x>')
    const data = JSON.parse(html.match(/<template id="snapshot">([\s\S]*?)<\/template>/)![1]) as ChartData
    const view = chartView(data, { ...initialFilters(), scope: 'claude' })
    const dynamic = renderPage(data, view, '')
    expect(dynamic).not.toMatch(/<template|<script|<img/)
    expect(dynamic).toContain('&lt;script&gt;')
  })
})
