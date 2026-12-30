import { AGENT_PROVIDERS, agentProviderLabel } from '../agent-process'
import type { ScanProgress } from '../token-stats/history'
import { reportPeriod, summarize, type TokenReport } from '../token-stats/report'

export type StatsStage =
  | { kind: 'start' }
  | { kind: 'scan'; progress: ScanProgress }
  | { kind: 'send' }
  | { kind: 'done'; report: TokenReport }
  | { kind: 'error'; message: string }

export function statsResultText(report: TokenReport): string {
  const totals = summarize(report.rows)
  const missing = AGENT_PROVIDERS.filter(id => !report.sources[id].found || report.sources[id].failed || report.sources[id].skipped)
  const amount = totals.usd == null ? 'MISS' : '$' + totals.usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
  return [
    totals.total ? `${totals.total.toLocaleString('en-US')} Tokens · API 折算 ${amount}` : '近 30 天未读到用量记录',
    ...(totals.unpriced ? [`其中 ${totals.unpriced.toLocaleString('en-US')} Tokens 未计价`] : []),
    ...(missing.length ? [`部分历史 MISS · ${missing.map(agentProviderLabel).join('、')}`] : []),
    ...(report.archive?.unreadable ? ['⚠️ 部分历史汇总读取失败，已尝试从会话记录补齐。'] : []),
    ...(report.archive?.saveFailed ? ['⚠️ 本次归档未完全保存。'] : []),
    ...(report.catalog?.failed ? [report.catalog.fetched
      ? '⚠️ OpenRouter 价格更新失败，沿用上次缓存。' : '⚠️ OpenRouter 单价 MISS，仅折算已知价格。'] : []),
    ...(report.catalog?.saveFailed ? ['⚠️ OpenRouter 价格缓存写入失败。'] : []),
    report.earlier?.length ? '已发送 HTML 报告，可在浏览器里切换统计时段。' : '已发送 HTML 报告，下载后用浏览器打开。',
  ].join('\n')
}

export function tokenStatsCard(asOf: number, stage: StatsStage): object {
  const days = stage.kind === 'done' ? stage.report.days : reportPeriod(asOf).days
  const title = stage.kind === 'done' ? '✅ Token 统计完成' : stage.kind === 'error' ? '❌ Token 统计失败' : '📊 正在统计 Token 消耗'
  let text: string
  switch (stage.kind) {
    case 'start': text = '正在核对公开 API 定价，读取本机历史汇总…'; break
    case 'scan': {
      const { provider, done, total, reused } = stage.progress
      const n = Math.floor(10 * done / total)
      text = `正在检查 ${agentProviderLabel(provider)} 历史会话\n${'▰'.repeat(n)}${'▱'.repeat(10 - n)}　${done} / ${total} 个文件`
        + (reused ? ` · 已复用 ${reused} 个` : '')
      break
    }
    case 'send': text = '用量与 API 价格已汇总，正在发送 HTML 报告…'; break
    case 'done': text = statsResultText(stage.report); break
    case 'error': text = stage.message; break
  }
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: title } },
    header: {
      template: stage.kind === 'done' ? 'green' : stage.kind === 'error' ? 'red' : 'blue',
      title: { tag: 'plain_text', content: title },
      subtitle: { tag: 'plain_text', content: `本机近 30 天 · ${days[0]} 至 ${days.at(-1)}` },
    },
    body: { elements: [{ tag: 'div', text: { tag: 'plain_text', content: text } }] },
  }
}
