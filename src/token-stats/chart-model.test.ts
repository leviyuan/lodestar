import { describe, expect, test } from 'bun:test'
import { changeFilter, chartView, initialFilters, kinds, totals, type ChartData, type Filters } from './chart-model'
import { arcs, details, distribution, geometry, linePaths, modelChoices, renderPage } from './chart-view'
import { chartData, renderTokenReport } from './html'
import { SessionRecords } from './records'
import { summarize, TokenCollector } from './report'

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
  return Array.from({ length: 8 }, (_, bits) => kinds.filter((_, i) => (bits & (1 << i)) !== 0))
}

describe('chart selection and three exclusive usage categories', () => {
  test('Claude unifies every cache component exactly once, with individual original token rates', () => {
    const report = fixture()
    const data = chartData(report)
    const row = data.rows.find(r => r.model === 'claude-opus-5-5')!
    expect(row.tokens).toEqual({ input: 100, output: 20, cache: 2120 })
    expect(row.costs!.cache).toBeCloseTo((2000 * 0.2 + 80 * 5 + 40 * 8) / 1e6, 12)
    expect(row.costs!.input).toBeCloseTo(100 * 4 / 1e6, 12)
    expect(row.costs!.output).toBeCloseTo(20 * 20 / 1e6, 12)
    expect(totals([row], ['cache'])).toMatchObject({ total: 2120, reasoning: null, hitRate: null })
    expect(totals([row], ['input', 'output'])).toMatchObject({ total: 120, reasoning: 6, hitRate: null })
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
    expect(view.sum.total).toBe(233)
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
