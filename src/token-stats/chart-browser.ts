/** 只在下载的报告内运行。全部数据和绘图逻辑随文件交付。 */
import { changeFilter, chartView, initialFilters, kinds, type ChartData, type FilterChange,
  type Kind, type Scope } from './chart-model'
import { arcs, bounds, details, distribution, facts, geometry, linePaths, metricValue, modelChoices,
  timeline, type Geometry } from './chart-view'

const root = document.getElementById('report')!
const data: ChartData = JSON.parse((document.getElementById('snapshot') as HTMLTemplateElement).content.textContent!)
const plot = document.getElementById('plot')!
const ring = document.getElementById('breakdown')!
const nav = document.getElementById('models')!
const ledger = document.getElementById('details')!
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)')
let filters = initialFilters()
let painted = geometry(chartView(data, filters))
let animation = 0

/**
 * 同一组分段逐项补间。切换层级时沿用原柱的高度，把新分段按目标比例放入；
 * 换时段按相对横坐标取上帧最近的采样点。中途再次操作就从当前显示的一帧继续。
 */
function transition(target: Geometry) {
  cancelAnimationFrame(animation)
  if (reduceMotion.matches || !target.keys.length) {
    painted = target
    return
  }
  const source = painted
  const same = source.keys.length === target.keys.length && target.keys.every((k, i) => k === source.keys[i])
  const oldIndex = (i: number) => Math.floor((i + .5) * source.bars.length / target.bars.length)
  const sum = (row: number[]) => row.reduce((a, b) => a + b, 0)
  const from = target.bars.map((row, i) => {
    const previous = source.bars[oldIndex(i)]
    if (same) return previous
    const oldHeight = sum(previous), height = sum(row)
    return row.map((n, j) => height ? oldHeight * n / height : j ? 0 : oldHeight)
  })
  const slices = [...plot.querySelectorAll<HTMLElement>('.bar i')]
  const paths = plot.querySelectorAll<SVGPathElement>('.area path')
  const markers = [...plot.querySelectorAll('.day')].map(day => day.querySelector<HTMLElement>('.marker'))
  const circles = ring.querySelectorAll<SVGCircleElement>('circle:not(.base)')
  const tokenValue = plot.querySelector<HTMLElement>('[data-number=total]')!
  const usdValue = plot.querySelector<HTMLElement>('[data-number=usd]')!
  const tokenEnd = tokenValue.textContent
  const usdEnd = usdValue.textContent
  const peak = plot.querySelector<HTMLElement>('.peak')
  const start = performance.now()
  function draw(now: number) {
    const progress = reduceMotion.matches ? 1 : Math.min(1, Math.max(0, (now - start) / 420))
    const ease = 1 - (1 - progress) ** 3
    const lerp = (a: number, b: number) => a + (b - a) * ease
    const bars = target.bars.map((row, i) => row.map((n, j) => lerp(from[i][j], n)))
    const curve = target.curve.map((n, i) => n == null ? null : lerp(source.curve[oldIndex(i)] ?? 0, n))
    const shares = target.shares.map((n, i) => lerp(same ? source.shares[i] : 0, n))
    const total = Math.round(lerp(source.total, target.total))
    const usd = target.usd == null ? null : lerp(source.usd ?? 0, target.usd)
    painted = { ...target, bars, curve, shares, total, usd }
    let pos = 0
    for (const heights of bars) for (const h of heights) slices[pos++].style.height = h + '%'
    const d = linePaths(curve)
    paths[0].setAttribute('d', d.fill)
    paths[1].setAttribute('d', d.line)
    markers.forEach((el, i) => { if (el) el.style.bottom = curve[i] + '%' })
    arcs(shares).forEach((arc, i) => {
      circles[i].setAttribute('stroke-dasharray', arc.width + ' 100')
      circles[i].setAttribute('stroke-dashoffset', String(arc.offset))
    })
    if (peak) peak.style.opacity = String(Math.max(0, (progress - .7) / .3))
    tokenValue.textContent = progress === 1 ? tokenEnd : metricValue('total', total)
    usdValue.textContent = progress === 1 ? usdEnd : metricValue('usd', usd).replace('&lt;', '<')
    if (progress < 1) animation = requestAnimationFrame(draw)
    else painted = target
  }
  draw(start)
}

function update(change: FilterChange) {
  const next = changeFilter(data, filters, change)
  const rebuildModels = next.scope !== filters.scope || next.period !== filters.period || next.model !== filters.model
  const focus = document.activeElement as HTMLElement | null
  const wasSelect = focus?.tagName === 'SELECT'
  const expanded = new Set([...ledger.querySelectorAll('details[open]')].map(item => item.id))
  const previousScroll = ring.querySelector('.slices')?.scrollTop ?? 0
  filters = next
  const view = chartView(data, filters)
  const target = geometry(view)
  for (const b of root.querySelectorAll<HTMLButtonElement>('header button, .toolbar button')) {
    const key = b.dataset.action as 'scope' | 'period' | 'metric'
    b.setAttribute('aria-pressed', String(filters[key] === b.dataset.value))
  }
  document.getElementById('dates')!.textContent = bounds(view)
  if (rebuildModels) nav.innerHTML = modelChoices(view)
  for (const [i, item] of view.categories.entries()) {
    const toggle = root.querySelectorAll<HTMLElement>('.toggle')[i]
    const checked = filters.visible.includes(item.kind)
    toggle.querySelector('input')!.checked = checked
    const label = toggle.querySelector('b')!
    label.textContent = checked ? metricValue(filters.metric, item[filters.metric]).replace('&lt;', '<') : '—'
    label.title = item.total.toLocaleString('en-US') + ' Tokens · ' + metricValue('usd', item.usd).replace('&lt;', '<')
  }
  plot.innerHTML = timeline(view, target)
  plot.setAttribute('aria-label', `每${view.interval}趋势`)
  ring.innerHTML = distribution(view, target)
  if (!rebuildModels) ring.querySelector('.slices')!.scrollTop = previousScroll
  document.getElementById('facts')!.innerHTML = facts(data, view)
  document.getElementById('jump')!.textContent = `每${view.detail}明细 ↓`
  ledger.innerHTML = details(view)
  for (const item of ledger.querySelectorAll('details')) item.open = expanded.has(item.id)
  // 点击图例后保留键盘的层级位置，不让焦点在更新 DOM 时掉回页面开头。
  if (focus && !focus.isConnected) {
    const matches = [...root.querySelectorAll<HTMLElement>('button[data-action]')]
    const counterpart = matches.find(b => b.dataset.action === focus.dataset.action && b.dataset.value === focus.dataset.value)
    const dest = wasSelect ? nav.querySelector('select') : counterpart ?? nav.querySelector('select')
    dest?.focus({ preventScroll: true })
  }
  transition(target)
}

root.addEventListener('click', event => {
  const button = (event.target as Element).closest<HTMLButtonElement | SVGCircleElement>('[data-action]')
  if (!button) return
  const { action, value = '' } = button.dataset
  if (action === 'period') update({ type: 'period', value })
  if (action === 'scope') update({ type: 'scope', value: value as Scope })
  if (action === 'model') update({ type: 'model', value: value || null })
  if (action === 'kind') update({ type: 'kind', value: value as Kind })
  if (action === 'metric') update({ type: 'metric', value: value === 'usd' ? 'usd' : 'total' })
})

root.addEventListener('change', event => {
  const el = event.target as HTMLInputElement | HTMLSelectElement
  if (el.name === 'model') update({ type: 'model', value: el.value || null })
  if (el.name === 'category' && kinds.includes(el.value as Kind)) update({ type: 'kind', value: el.value as Kind })
})

// Tab 也能从图外进入日期按钮，鼠标停在别处时仍以键盘焦点为准。
plot.addEventListener('focusin', event => {
  const day = event.target as HTMLElement
  if (day.matches('.day:focus-visible')) day.closest('.targets')?.classList.add('focus-only')
})

plot.addEventListener('keydown', event => {
  const days = [...plot.querySelectorAll<HTMLButtonElement>('.day')]
  const index = days.indexOf(event.target as HTMLButtonElement)
  if (index < 0) return
  const next = ({ ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: days.length - 1 } as Record<string, number>)[event.key]
  if (next == null) return
  event.preventDefault()
  days[index].closest('.targets')?.classList.add('focus-only')
  days[Math.max(0, Math.min(days.length - 1, next))].focus({ preventScroll: true })
})

// 触屏浏览器会把 :hover 留在上一次点按的日期。滑动和方向键只看当前焦点，
// 鼠标重新进入交互时才恢复悬停。竖向手势仍交给页面滚动。
function inspect(event: PointerEvent) {
  const area = (event.target as HTMLElement).closest('.targets')
  if (!area) return
  area.classList.toggle('focus-only', event.pointerType !== 'mouse')
  if (event.pointerType === 'mouse' || !event.buttons) return
  const rect = area.getBoundingClientRect()
  const days = area.querySelectorAll<HTMLButtonElement>('.day')
  const index = Math.floor((event.clientX - rect.left) * days.length / rect.width)
  days[index]?.focus({ preventScroll: true })
}
plot.addEventListener('pointerdown', inspect)
plot.addEventListener('pointermove', inspect)
root.classList.add('interactive')
