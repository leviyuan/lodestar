import { createHash } from 'node:crypto'
import { localDayKey } from '../log'
import { AGENT_PROVIDERS } from '../agent-process'
import { chartBundle } from './chart-bundle' with { type: 'macro' }
import { chartView, initialFilters, providers, type ChartData } from './chart-model'
import { costParts, reportPeriod, usageCategories, type TokenReport } from './report'
import { renderPage, escapeText } from './chart-view'
import { reportStyle } from './html-style'

const script = chartBundle()
const scriptHash = createHash('sha256').update(script).digest('base64')

/** 归档保留原始计价分量，导出的数量和金额统一按输入、输出、缓存命中展示。 */
export function chartData(report: TokenReport): ChartData {
  const history = [...report.earlier ?? [], ...report.rows]
  const last = report.days.at(-1)!
  const first = history.reduce((min, row) => row.day < min ? row.day : min, last)
  const span = 1 + Math.round((Date.parse(last) - Date.parse(first)) / 86_400_000)
  const periods = [
    { id: 'week', label: '近 7 天', days: report.days.slice(-7) },
    { id: 'recent', label: '近 30 天', days: report.days },
  ]
  function extend(length: number, id: string, label: string) {
    periods.push({ id, label, days: reportPeriod(report.asOf, length).days })
  }
  if (span > 90) extend(90, 'quarter', '近 90 天')
  if (span > 365) extend(365, 'year', '近一年')
  if (span > 30) extend(span, 'history', '全部历史')
  const rows = history.map(row => {
    const { day, provider, model, reasoning, requests, price } = row
    const costs = costParts(row)
    return { day, provider, model, tokens: usageCategories(row),
      costs: costs && usageCategories(costs), price, requests, reasoning }
  })
  const issues: string[] = []
  if (report.catalog?.failed) issues.push(report.catalog.fetched
    ? `OpenRouter 更新失败 · 缓存 ${localDayKey(new Date(report.catalog.fetched))}` : 'OpenRouter 单价 MISS')
  if (report.catalog?.saveFailed) issues.push('单价缓存写入失败')
  if (report.archive?.saveFailed) issues.push('归档写入失败')
  if (report.cacheSaveFailed) issues.push('用量缓存写入失败')
  if (report.archive?.unreadable) issues.push('历史归档不完整')
  const missing = AGENT_PROVIDERS.filter(key => {
    const source = report.sources[key]
    return !source.found || source.failed > 0 || source.skipped > 0
  })
  for (const key of missing) {
    if (!rows.some(r => r.provider === key)) continue
    const { found, failed, skipped } = report.sources[key]
    const reasons = [!found && '未找到目录', failed && `读取失败 ${failed} 项`, skipped && `跳过 ${skipped} 条记录`]
    issues.push(`${providers[key]} 历史不完整（${reasons.filter(Boolean).join('、')}）`)
  }
  const absent = missing.filter(key => {
    const s = report.sources[key]
    return !s.found && !s.failed && !s.skipped && !rows.some(r => r.provider === key)
  })
  return { periods, rows, missing, absent, issues }
}

/** 以不可执行数据嵌入已汇总的快照，标签字符不能提前闭合 template 或改变 DOM。 */
function embed(data: ChartData): string {
  return JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
}

export function renderTokenReport(report: TokenReport): string {
  const data = chartData(report)
  const time = new Intl.DateTimeFormat('zh-CN', {
    timeZone: report.zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(report.asOf)
  const snapshot = chartView(data, initialFilters())
  // JS 被禁用时仍然能看近 30 天的图表与明细；可执行代码固定，数据不参与 CSP 哈希。
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Token 消耗 · ${escapeText(report.days.at(-1)!)} · Lodestar</title>
<style>${reportStyle}</style>
<noscript><style>.toolbar,.periods,.check,.toggle input{display:none}.toggle,.slice{pointer-events:none}.toggle{display:flex;flex-wrap:wrap}header{margin-bottom:16px}</style></noscript>
</head><body>
<main id="report">${renderPage(data, snapshot, time + ' · ' + report.zone)}</main>
<template id="snapshot">${embed(data)}</template>
<script>${script}</script>
</body></html>`
}
