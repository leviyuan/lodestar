import { AGENT_PROVIDERS } from '../agent-process'
import { PRICE_LINKS } from './pricing'
import { cacheBreakdown, modelLabel, names, providers, shortNames, totals,
  type Bucket, type ChartData, type ChartRow, type ChartView, type Metric, type Slice, type Totals } from './chart-model'

const numbers = new Intl.NumberFormat('en-US')
const dollars = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const small = new Intl.NumberFormat('en-US', { maximumFractionDigits: 5 })
const count = (n: number) => numbers.format(n)
const amount = (n: number | null) => n == null ? 'MISS'
  : n > 0 && n < 0.00001 ? '&lt;$0.00001' : '$' + (n > 0 && n < 0.01 ? small.format(n) : dollars.format(n))
const compact = (n: number) => n >= 1e8 ? `${+(n / 1e8).toFixed(2)} 亿`
  : n >= 1e4 ? `${+(n / 1e4).toFixed(2)} 万` : count(n)
const pct = (n: number, d: number) => !d ? '—' : n > 0 && n < d / 1000 ? '&lt;0.1%'
  : n < d && n > d * 0.999 ? '&gt;99.9%' : `${(100 * n / d).toFixed(1)}%`
export const escapeText = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const esc = escapeText
const hasUsage = (v: Totals) => v.requests > 0 || v.total > 0
const money = (v: Totals) => hasUsage(v) ? amount(v.usd) : '—'
const metricName = (metric: Metric) => metric === 'total' ? 'Token 用量' : 'API 折算'
export const metricValue = (metric: Metric, n: number | null) => n == null ? 'MISS' : metric === 'total' ? compact(n) : amount(n)
const round = (n: number) => Number(n.toFixed(4))
const icons = {
  bars: '<path d="M4 19v-5m5 5V6m5 13V9m5 10V3" stroke-width="3"/>',
  line: '<path d="m2 17 7-8 5 4 8-10"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18"/>',
  list: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  price: '<path d="M12 2v20m5-16H9a3 3 0 0 0 0 6h6a3 3 0 0 1 0 6H6"/>',
}
const icon = (key: keyof typeof icons) =>
  `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[key]}</svg>`

function scale(max: number, metric: Metric, steps: number) {
  const raw = (max || steps) / steps
  const order = 10 ** Math.floor(Math.log10(raw))
  const increment = order * ([1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(x => x >= raw / order) ?? 10)
  const step = metric === 'total' ? Math.ceil(increment) : +increment.toPrecision(10)
  const ceiling = step * steps
  const label = (n: number) => {
    if (!n) return '0'
    if (metric === 'usd') return ceiling < 0.01 ? `${+(n * 1e6).toPrecision(3)}μ$` : '$' + small.format(n)
    const [unit, divisor] = ceiling >= 1e8 ? ['亿', 1e8] : ceiling >= 1e4 ? ['万', 1e4] : ['', 1]
    return `${round(n / divisor)}${unit}`
  }
  const grid = Array.from({ length: steps + 1 }, (_, i) =>
    `<span class="guide" style="bottom:${100 * i / steps}%"><span>${label(i * step)}</span></span>`).join('')
  return { ceiling, grid }
}

function priceLink(row: ChartRow): string {
  if (!row.price) return 'MISS'
  const name = row.price.source === 'OpenRouter' ? 'OpenRouter'
    : row.model.startsWith('gpt-') ? 'OpenAI' : row.model.startsWith('claude-') ? 'Anthropic'
    : row.model.startsWith('glm-') ? 'Z.ai' : row.model.startsWith('deepseek-') ? 'DeepSeek' : 'Google'
  return `<a href="${PRICE_LINKS[name]}" rel="noreferrer" target="_blank">${name} ↗</a>`
}

const palette = ['var(--mint)', 'var(--amber)', 'var(--lilac)', 'var(--sky)', 'var(--rose)', '#ded878', '#67d8fe']

/** 颜色只由内置后端、类别或模型的序号决定，外部模型名不传入样式或选择器。 */
function color(key: string): string {
  if (!key.startsWith('model-')) return `var(--${key})`
  const index = Number(key.slice(6))
  return palette[index] ?? `hsl(${Math.round(index * 137.508) % 360} 68% ${index % 2 ? 61 : 77}%)`
}
const dot = (key: string) => `<i aria-hidden="true" class="dot" style="--color:${color(key)}"></i>`
const otherMetric = (key: Metric) => key === 'total' ? 'usd' : 'total'

/** 同一时段使用一致的横坐标。金额和数量各自按筛选后的峰值选刻度。 */
export function geometry(view: ChartView) {
  const metric = view.filters.metric
  const data = view.buckets.map(d => d.sum[metric])
  const lower = view.buckets.map(d => d.sum[otherMetric(metric)])
  const max = Math.max(0, ...data.map(v => v ?? 0))
  const upperScale = scale(max, metric, 4)
  const lowerScale = scale(Math.max(0, ...lower.map(v => v ?? 0)), otherMetric(metric), 2)
  const bars = view.buckets.map(d => d.parts.map(p => (p[metric] ?? 0) / upperScale.ceiling * 100))
  const curve = lower.map(n => n == null ? null : n / lowerScale.ceiling * 100)
  const shares = view.distribution.map(p => (p[metric] ?? 0) / (view.sum[metric] || 1) * 100)
  return {
    bars, curve, shares, peak: max ? data.indexOf(max) : -1,
    upperGrid: upperScale.grid, lowerGrid: lowerScale.grid,
    keys: view.labels.map(s => s.key), total: view.sum.total, usd: view.sum.usd,
  }
}
export type Geometry = ReturnType<typeof geometry>

/** 缺少单价的整段留空，不能把未知金额画成零。 */
export function linePaths(curve: (number | null)[]) {
  let line = '', fill = '', base = '', last = ''
  for (let i = 0; i <= curve.length; i++) {
    const h = curve[i]
    if (h == null) {
      if (base) fill += `L${last} 100H${base}Z`
      base = ''
      continue
    }
    last = String(round(1000 * (i + .5) / curve.length))
    const command = `${base ? 'L' : 'M'}${last} ${round(100 - h)}`
    if (!base) base = last
    line += command
    fill += command
  }
  return { line, fill }
}

export function arcs(shares: number[]) {
  let start = 0
  return shares.map(size => {
    const gap = size >= 99.99999 ? 0 : Math.min(.5, size * .08)
    const arc = { width: round(size - gap), offset: round(-start - gap / 2) }
    start += size
    return arc
  })
}

function tip(day: Bucket, metric: Metric): string {
  const parts = day.parts.filter(p => p.total).sort((a, b) => (b[metric] ?? 0) - (a[metric] ?? 0))
  const item = (label: string, short: string, key: string, n: number | null) =>
    `<span>${dot(key)}<span class="tip-key"><span class="full">${esc(label)}</span><span class="short">${esc(short)}</span></span>
      <b>${metric === 'total' ? count(n ?? 0) : amount(n)}</b>
      <small>${n == null ? '—' : pct(n, day.sum[metric] ?? 0)}</small></span>`
  const top = parts.length > 4 ? 3 : parts.length
  const rows = parts.slice(0, top).map(p => item(p.label, p.short, p.color, p[metric]))
  if (parts.length > top) {
    const rest = parts.slice(top).flatMap(p => p[metric] == null ? [] : [p[metric]!])
    rows.push(item('其他模型', '其他', 'muted', rest.length ? rest.reduce((a, n) => a + n, 0) : null))
  }
  return `<span class="tooltip" aria-hidden="true"><strong>${esc(day.caption)}${rows.length ? '<small>占比</small>' : ''}</strong>${rows.join('')}
    <span class="tip-total">${count(day.sum.total)}<span class="full">&nbsp;Tokens</span><b>${money(day.sum)}</b></span></span>`
}

function headline(view: ChartView, metric: Metric, type: 'bars' | 'line') {
  const { sum, period } = view
  const n = sum[metric]
  const avg = n == null || !hasUsage(sum) ? '—' : metric === 'total'
    ? compact(Math.round(n / period.days.length)) : amount(n / period.days.length)
  const exact = metric === 'total' ? `${count(sum.total)} Tokens` : money(sum)
  return `<div class="headline ${type}"><h3>${icon(type)}${metricName(metric)}</h3>
    <strong data-number="${metric}" title="${exact}">${hasUsage(sum) ? metricValue(metric, n) : '—'}</strong>
    <span>日均 <b>${avg}</b></span></div>`
}

export function timeline(view: ChartView, frame: Geometry): string {
  const { buckets, filters: { metric } } = view
  const columns = buckets.map((day, i) => {
    const slices = day.parts.map((p, j) =>
      `<i style="--color:${color(p.color)};height:${round(frame.bars[i][j])}%"></i>`).join('')
    const h = frame.bars[i].reduce((s, x) => s + x, 0)
    const position = (i + .5) / buckets.length
    const side = position < .14 ? 'start' : position > .86 ? 'end' : 'middle'
    const label = i === frame.peak ? `<b class="peak ${side}" style="bottom:calc(${round(h)}% + 5px)">${metricValue(metric, day.sum[metric])}</b>` : ''
    return `<div class="slot"><span class="bar">${slices}${label}</span></div>`
  }).join('')
  const targets = buckets.map((day, i) => {
    const last = buckets.length - 1
    const step = buckets.length <= 7 ? 1 : Math.ceil(buckets.length / 6)
    const tick = i === last || (i % step === 0 && last - i >= step * .8)
    const pos = (i + .5) / buckets.length
    const side = pos < .36 ? 'left' : pos > .64 ? 'right' : 'middle'
    const aria = `${esc(day.caption)}，${count(day.sum.total)} Tokens，${money(day.sum)}`
    const marker = frame.curve[i] == null ? '' : `<i class="marker" style="bottom:${round(frame.curve[i]!)}%"></i>`
    return `<button class="day ${side}" type="button" aria-label="${aria}">
      <span class="track">${marker}</span>${tick ? `<span class="tick">${esc(day.label)}</span>` : ''}
      ${tip(day, metric)}</button>`
  }).join('')
  const { line, fill } = linePaths(frame.curve)
  return `${headline(view, metric, 'bars')}
    <div class="axes">
      <div class="upper">${frame.upperGrid}<div class="columns">${columns}</div></div>
      ${headline(view, otherMetric(metric), 'line')}
      <div class="lower">${frame.lowerGrid}
        <svg aria-hidden="true" class="area" viewBox="0 0 1000 100" preserveAspectRatio="none">
          <defs><linearGradient id="under-line" x1="0" y1="0" x2="0" y2="1">
            <stop stop-color="currentColor" stop-opacity=".32"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/>
          </linearGradient></defs>
          <path d="${fill}" fill="url(#under-line)"/>
          <path d="${line}" stroke="currentColor" fill="none" stroke-width="2.25" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
        </svg>
      </div>
      <div class="targets">${targets}</div>
    </div>`
}

function sliceLabel(p: Slice, view: ChartView): string {
  const { level, filters: { metric, visible } } = view
  const n = p[metric]
  const disabled = level === 'kind' && !visible.some(kind => kind === p.key)
  const display = p.absent ? '无记录' : p.missing || n == null ? 'MISS' : disabled ? '—' : metricValue(metric, n)
  const share = p.missing || disabled || n == null ? '—' : pct(n, view.sum[metric] ?? 0)
  const label = level === 'scope' && p.label !== p.short
    ? `<span class="full">${esc(p.label)}</span><span class="short">${esc(p.short)}</span>` : esc(p.label)
  return `<button type="button" class="slice${disabled ? ' muted' : ''}" data-action="${level}" data-value="${esc(p.key)}"
    title="${esc(p.label)}"${level === 'kind' ? ` aria-pressed="${!disabled}"` : ''}>
    <span>${dot(p.color)}<span class="slice-name">${label}</span></span><b>${display}</b><small>${share}</small></button>`
}

export function distribution(view: ChartView, frame: Geometry): string {
  const metric = view.filters.metric
  const sorted = [...view.distribution].sort((a, b) => (b[metric] ?? 0) - (a[metric] ?? 0))
  const main = sorted[0]
  const heading = { scope: '后端分布', model: '模型分布', kind: 'Token 构成' }[view.level]
  const total = view.sum[metric]
  const paths = arcs(frame.shares).map((arc, i) => {
    const group = view.distribution[i]
    return `<circle data-action="${view.level}" data-value="${esc(group.key)}" style="--color:${color(group.color)}"
      cx="100" cy="100" r="84" pathLength="100" stroke-dasharray="${arc.width} 100" stroke-dashoffset="${arc.offset}">
      <title>${esc(group.label)} · ${metricValue(metric, group[metric])}</title></circle>`
  }).join('')
  const leader = main && total ? esc(main.short) : '—'
  return `<div class="section-head"><h2>${heading}</h2><small>${metric === 'usd' ? 'USD' : 'Token'}</small></div>
    <div class="ring">
      <svg viewBox="0 0 200 200" aria-hidden="true" stroke-width="23" fill="none">
        <circle class="base" cx="100" cy="100" r="84"/>${paths}
      </svg>
      <div class="ring-label" style="--color:${color(main?.color ?? 'muted')}">
        <b>${total == null ? 'MISS' : pct(main?.[metric] ?? 0, total)}</b><span title="${leader}">${leader}</span>
      </div>
    </div>
    <div class="slices">${sorted.map(p => sliceLabel(p, view)).join('')}</div>`
}

/** 每个类别控件显示本类总量，未勾选的类别从全部图表与汇总中退出。 */
export function controls(view: ChartView): string {
  return view.categories.map(({ kind, total, usd }) => {
    const checked = view.filters.visible.includes(kind)
    const value = view.filters.metric === 'total' ? compact(total) : amount(usd)
    return `<label class="toggle" style="--color:${color(kind)}">
      <input type="checkbox" name="category" value="${kind}" aria-label="${names[kind]}"${checked ? ' checked' : ''}>
      <span class="check" aria-hidden="true"></span><span>${names[kind]}</span>
      <b title="${count(total)} Tokens · ${amount(usd)}">${checked ? value : '—'}</b></label>`
  }).join('')
}

function button(action: string, key: string, label: string, selected: boolean) {
  return `<button type="button" data-action="${action}" data-value="${esc(key)}" aria-pressed="${selected}">${label}</button>`
}

export function modelChoices(view: ChartView): string {
  const { models, filters: { model } } = view
  if (view.level === 'scope' || !models.length) return ''
  const top = models.slice(0, 3)
  const selected = models.find(m => m.key === model)
  // 窄屏可能只放得下两个快捷选项，当前项一定可见。
  if (models.length > 3 && selected && !top.slice(0, 2).includes(selected)) {
    top.splice(1, 2, selected, top[1])
  }
  const chips = top.map(m => button('model', m.key, dot(m.color) + `<span>${esc(m.label)}</span>`, m.key === model)).join('')
  const options = models.map(m =>
    `<option value="${esc(m.key)}"${m.key === model ? ' selected' : ''}>${esc(m.label)}</option>`).join('')
  return `${button('model', '', '全部模型', model === null)}
    <div class="model-chips${top.every(m => m.label.length <= 9) ? ' compact' : ''}">${chips}</div>
    <label class="model-picker${models.length > top.length ? ' many' : ''}">
      <span class="menu-count">更多<span class="full">模型</span></span>
      <select name="model" aria-label="选择模型">
        <option value=""${!model ? ' selected' : ''}>全部模型 · ${models.length}</option>${options}
      </select>
    </label>`
}

function modelTable(view: ChartView): string {
  const groups = new Map<string, ChartRow[]>()
  for (const row of view.rows) {
    const p = row.price
    const key = [row.provider, row.model, p?.source, p?.tier, p?.input, p?.read, p?.write, p?.longWrite, p?.output].join('|')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(row)
  }
  const { visible } = view.filters
  const list = [...groups.values()].map(items => ({ ...items[0], sum: totals(items, visible),
    lastDate: items.map(r => r.price?.date ?? '').sort().at(-1) }))
    .sort((a, b) => (b.sum.usd ?? -1) - (a.sum.usd ?? -1))
  const body = list.map(row => {
    const { price: p, model, sum, provider, lastDate } = row
    const prices = visible.map(k => {
      if (!p) return '<td>MISS</td>'
      if (k === 'input' && (p.input !== p.write || p.write !== p.longWrite)) {
        const write = p.write === p.longWrite ? `写入 ${p.write}` : `短写 ${p.write} · 长写 ${p.longWrite}`
        return `<td>${p.input} <small>${write}</small></td>`
      }
      return `<td>${k === 'cache' ? p.read : p[k]}</td>`
    }).join('')
    return `<tr><th scope="row">${esc(modelLabel(model))}${p?.tier ? ` <small>${esc(p.tier)}</small>` : ''}</th>
    <td>${providers[provider]}</td><td>${count(sum.total)}</td><td class="amount">${money(sum)}</td>
    ${prices}<td>${priceLink(row)} ${lastDate}</td></tr>`
  }).join('')
  const headers = visible.map(k => `<th>${names[k]}</th>`).join('')
  return `<div class="scroll"><table><thead><tr><th>模型</th><th>后端</th><th>总 Token</th><th>API 折算</th>
    ${headers}<th>来源与核价日</th></tr></thead><tbody>${body}</tbody></table></div>`
}

function cacheDetails(view: ChartView): string {
  const { visible } = view.filters
  const items = cacheBreakdown(view.rows, visible)
  if (!items.length) return ''
  const cards = items.map(item => {
    const { model, provider, requests, hits, usd, hitRate } = item
    const avg = usd == null || !requests || item.incompleteRequests ? null : usd / requests
    const average = avg != null && avg >= .01 && avg < 1 ? '$' + small.format(avg) : amount(avg)
    const bar = hitRate == null ? '' : `<div class="cache-bar"><i style="width:${round(100 * hitRate)}%"></i></div>`
    return `<div class="cache-model">
      <div class="cache-head"><strong>${esc(modelLabel(model))}</strong><b>${amount(usd)}</b></div>
      <small>${providers[provider]} · ${item.incompleteRequests ? '调用次数 MISS' : `${count(requests)} 次调用`}</small>
      ${bar}
      <div class="cache-parts">
        <div><small>缓存命中</small><b title="${count(hits)} Tokens">${compact(hits)}</b></div>
        ${hitRate == null ? '' : `<div><small>命中率</small><b>${pct(hitRate, 1)}</b></div>`}
        <div><small>每次平均</small><b>${average}</b></div>
      </div></div>`
  }).join('')
  return `<details class="ledger" id="cache-detail">
    <summary>${icon('bars')}缓存明细 <small>命中折算 · USD</small></summary>
    <div class="cache-note">缓存只计命中的读取量。写入已计入输入。${visible.includes('input') ? '命中率 = 缓存 ÷（输入 + 缓存）。' : ''}</div>
    <div class="cache-list">${cards}</div></details>`
}

export function details(view: ChartView): string {
  const { visible, scope, model } = view.filters
  const showOutput = visible.includes('output')
  const showHits = visible.includes('cache') && visible.includes('input')
  const show = (on: boolean, cell: string) => on ? cell : ''
  const rows = [...view.ledger].reverse().map(({ caption, sum: s }) => `<tr>
    <th scope="row">${esc(caption)}</th><td>${count(s.total)}</td><td class="amount">${money(s)}</td>
    ${visible.map(k => `<td>${count(s.tokens[k])}</td>`).join('')}
    ${show(showOutput, `<td>${s.reasoning == null ? (hasUsage(s) ? 'MISS' : '—') : count(s.reasoning)}</td>`)}
    ${show(showHits, `<td>${s.hitRate == null ? '—' : pct(s.hitRate, 1)}</td>`)}
    </tr>`).join('')
  const caption = [scope === 'all' ? '全部后端' : providers[scope], model && modelLabel(model), visible.map(k => names[k]).join(' / ')].filter(Boolean)
  return `<div class="details-head"><div><h2>${icon('list')}每${view.detail}明细</h2>
    <small>${caption.map(s => esc(s!)).join('　·　')}</small></div><a href="#overview" aria-label="回到图表">↑ 图表</a></div>
    <div class="ledger"><div class="scroll"><table><thead><tr><th>日期</th><th>总 Token</th><th>API 折算</th>
    ${visible.map(k => `<th>${names[k]}</th>`).join('')}${show(showOutput,'<th>已记录推理</th>')}${show(showHits,'<th>缓存命中率</th>')}
    </tr></thead><tbody>${rows}</tbody></table></div></div>
    ${cacheDetails(view)}
    ${view.rows.length ? `<details class="ledger prices" id="prices"><summary>${icon('price')}模型与单价 <small>USD / 百万 Token</small></summary>
      ${modelTable(view)}</details>` : ''}`
}

export function bounds(view: ChartView): string {
  const days = view.period.days
  return `${days[0].replaceAll('-', '.')} — ${days[days.length - 1].replaceAll('-', '.')}`
}

export function facts(data: ChartData, view: ChartView): string {
  const { sum, filters } = view
  const items = [...data.issues]
  const hasBalance = view.rows.some(row => row.requests === 0)
  if (!view.rows.length) items.push('暂无用量')
  else if (!filters.visible.length) items.push('未选类别')
  if (hasBalance) items.push('含结算差额，调用次数只计有明细的请求')
  if (sum.unpriced) items.push(`未计价 ${count(sum.unpriced)} Tokens`)
  const extra = items.map(s => `<span class="warning">${esc(s)}</span>`).join('')
  const hit = sum.hitRate != null ? `<span>缓存命中率 <b>${pct(sum.hitRate, 1)}</b></span>` : ''
  const reasoning = sum.reasoning != null ? `<span>已记录推理 <b>${count(sum.reasoning)}</b></span>` : ''
  const fresh = filters.visible.includes('input') && filters.visible.includes('output')
    ? `<span title="新增用量是输入与输出之和，输入含缓存写入。tps 只计输出。">新增 Token <b>${count(sum.tokens.input + sum.tokens.output)}</b></span>` : ''
  return `${fresh}${hit}${reasoning}<span>调用 <b>${hasBalance && !sum.requests ? 'MISS' : count(sum.requests)}</b></span>${extra}`
}

export function renderPage(data: ChartData, view: ChartView, timestamp: string): string {
  const frame = geometry(view)
  const periods = data.periods.map(p => button('period', p.id, p.label, p.id === view.period.id)).join('')
  const tabs = button('scope', 'all', '全部', view.filters.scope === 'all') + AGENT_PROVIDERS.map(k => button('scope', k,
    `${dot(k)}<span class="full">${providers[k]}</span><span class="short">${shortNames[k]}</span>`,
    view.filters.scope === k)).join('')
  return `<section class="stage" id="overview">
    <header>
      <div class="identity">
        <svg viewBox="0 0 40 40" aria-hidden="true"><path fill="currentColor" d="M22 0 25 15 39 18 24 23 18 40 15 25 1 22 16 17Z"/>
        <path fill="var(--text)" d="M22 0 20 20 1 22 16 17ZM39 18 20 20 18 40 24 23Z"/></svg>
        <b>Lodestar</b><h1>Token 消耗</h1>
      </div>
      <div class="range" title="${esc(timestamp)}">${icon('calendar')}<span id="dates">${bounds(view)}</span></div>
      <nav class="switch periods" aria-label="统计时段">${periods}</nav>
    </header>
    <div class="toolbar">
      <nav class="tabs" aria-label="后端">${tabs}</nav>
      <div class="switch metric" role="group" aria-label="主图指标">
        ${button('metric', 'total', 'Token', view.filters.metric === 'total')}
        ${button('metric', 'usd', 'API 折算', view.filters.metric === 'usd')}
      </div>
    </div>
    <nav id="models" aria-label="模型">${modelChoices(view)}</nav>
    <div class="charts">
      <section class="panel trend">
        <div class="categories" role="group" aria-label="Token 类别">${controls(view)}</div>
        <div id="plot" class="plot" aria-label="每${view.interval}趋势">${timeline(view, frame)}</div>
      </section>
      <section class="panel distribution" id="breakdown">${distribution(view, frame)}</section>
    </div>
    <div class="stage-foot"><div id="facts">${facts(data, view)}</div>
      <a href="#details" id="jump">每${view.detail}明细 ↓</a></div>
  </section>
  <section id="details">${details(view)}</section>`
}
