import { AGENT_PROVIDERS, agentProviderLabel } from '../agent-process'
import { reportPeriod, summarize, usageCategories, type TokenReport } from '../token-stats/report'

export type StatsStage =
  | { kind: 'done'; report: TokenReport }
  | { kind: 'error'; message: string }

const spinner = ['◐', '◓', '◑', '◒']

export function tokenStatsPendingCard(frame: number): object {
  const label = 'Token 统计中'
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: label } },
    body: { elements: [
      { tag: 'div', text: { tag: 'plain_text', content: `${spinner[frame % spinner.length]} ${label}` } },
    ] },
  }
}

export function statsResultText(report: TokenReport): string {
  const totals = summarize(report.rows)
  const { input, output, cache } = usageCategories(totals.tokens)
  const missing = AGENT_PROVIDERS.filter(id => report.sources[id].failed || report.sources[id].skipped)
  const absent = AGENT_PROVIDERS.filter(id => !report.sources[id].found && !missing.includes(id))
  const amount = totals.usd == null ? 'MISS' : '$' + totals.usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
  const format = (n: number) => n.toLocaleString('en-US')
  return [
    totals.total ? `总计 ${format(totals.total)} Tokens · API 折算 ${amount}` : '近 30 天未读到用量记录',
    ...(totals.total ? [
      `输入 ${format(input)} · 输出 ${format(output)} · 缓存 ${format(cache)}`,
      `新增用量 ${format(totals.fresh)} Tokens（输入 + 输出）`,
      'tps 只计输出，已包含推理 Token。',
    ] : []),
    ...(totals.unpriced ? [`其中 ${totals.unpriced.toLocaleString('en-US')} Tokens 未计价`] : []),
    ...(missing.length ? [`部分历史 MISS · ${missing.map(agentProviderLabel).join('、')}`] : []),
    ...(absent.length ? [`未找到历史目录 · ${absent.map(agentProviderLabel).join('、')}`] : []),
    ...(report.archive?.unreadable ? ['⚠️ 部分历史汇总读取失败，已尝试从会话记录补齐。'] : []),
    ...(report.archive?.saveFailed ? ['⚠️ 本次归档未完全保存。'] : []),
    ...(report.cacheSaveFailed ? ['⚠️ 用量缓存写入失败，下次刷新需重读原件。'] : []),
    ...(report.catalog?.failed ? [report.catalog.fetched
      ? '⚠️ OpenRouter 价格更新失败，沿用上次缓存。' : '⚠️ OpenRouter 单价 MISS，仅折算已知价格。'] : []),
    ...(report.catalog?.saveFailed ? ['⚠️ OpenRouter 价格缓存写入失败。'] : []),
    report.earlier?.length ? '已发送 HTML 报告，可在浏览器里切换统计时段。' : '已发送 HTML 报告，下载后用浏览器打开。',
  ].join('\n')
}

export function tokenStatsCard(asOf: number, stage: StatsStage): object {
  const days = stage.kind === 'done' ? stage.report.days : reportPeriod(asOf).days
  const title = stage.kind === 'done' ? '✅ Token 统计完成' : '❌ Token 统计失败'
  const text = stage.kind === 'done' ? statsResultText(stage.report) : stage.message
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: title } },
    header: {
      template: stage.kind === 'done' ? 'green' : 'red',
      title: { tag: 'plain_text', content: title },
      subtitle: { tag: 'plain_text', content: `本机近 30 天 · ${days[0]} 至 ${days.at(-1)}` },
    },
    body: { elements: [{ tag: 'div', text: { tag: 'plain_text', content: text } }] },
  }
}
