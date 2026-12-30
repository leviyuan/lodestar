import type { ActionCompletion } from '../card-action-runtime'
import { statsResultText, tokenStatsCard, type StatsStage } from '../cards/token-stats'
import { formatFeishuError, redactMemberIds } from '../feishu-errors'
import { logDiagnostic, logError } from '../log'
import { renderTokenReport } from './html'
import type { Scan } from './scan'

export interface StatsDelivery {
  sendCard(chatId: string, card: object): Promise<string | null>
  updateCardFailFast(messageId: string, card: object): Promise<void>
  updateCard(messageId: string, card: object): Promise<void>
  sendHtmlFile(chatId: string, filename: string, html: string): Promise<void>
  sendTextRaw(chatId: string, text: string): Promise<string | null>
}

/** 在 ACK 后独立完成，不占用聊天的消息队列，也不更新原面板。 */
export async function deliverTokenStats(chatId: string, scan: Scan, deps: StatsDelivery): Promise<ActionCompletion> {
  const asOf = Date.now()
  let cardId: string | null = null
  const text = async (message: string) => {
    try {
      if (!await deps.sendTextRaw(chatId, message)) logDiagnostic('token_stats.receipt_failed')
    } catch (error) { logError('token_stats.receipt_failed', error) }
  }
  try {
    cardId = await deps.sendCard(chatId, tokenStatsCard(asOf, { kind: 'start' }))
  } catch (error) { logError('token_stats.card_failed', error) }
  if (!cardId) await text('⚠️ 进度卡发送失败，仍在统计本机 Token 消耗。')

  // 飞书繁忙时跳过中间帧，终态排在已发出的更新之后，避免旧进度覆盖最终结果。
  let writing: Promise<void> | undefined
  const update = (state: StatsStage) => {
    if (!cardId || writing) return
    writing = deps.updateCardFailFast(cardId, tokenStatsCard(asOf, state))
      .catch(error => logError('token_stats.progress_failed', error))
      .finally(() => { writing = undefined })
  }
  const finish = async (state: Extract<StatsStage, { kind: 'done' | 'error' }>) => {
    await writing
    if (cardId) {
      try {
        await deps.updateCard(cardId, tokenStatsCard(asOf, state))
        return
      } catch (error) { logError('token_stats.final_card_failed', error) }
    }
    await text(state.kind === 'done' ? `✅ Token 统计完成\n${statsResultText(state.report)}` : `❌ Token 统计失败\n${state.message}`)
  }

  let sending = false
  try {
    const report = await scan(asOf, progress => update({ kind: 'scan', progress }))
    const sources = Object.values(report.sources)
    if (sources.some(s => s.failed || s.skipped)) logDiagnostic('token_stats.partial_history')
    if (report.archive?.unreadable) logDiagnostic('token_stats.archive_unreadable')
    if (report.archive?.saveFailed) logDiagnostic('token_stats.archive_save_failed')
    if (report.catalog?.failed) logDiagnostic('token_stats.catalog_failed')
    if (report.catalog?.saveFailed) logDiagnostic('token_stats.catalog_save_failed')
    if (!report.rows.length && !report.earlier?.length && sources.every(s => !s.files)
      && (sources.some(s => s.failed) || report.archive?.unreadable)) throw new Error('history unavailable')
    const html = renderTokenReport(report)
    const filename = `Lodestar-Tokens-${report.days[0]}_${report.days.at(-1)}.html`
    sending = true
    update({ kind: 'send' })
    await deps.sendHtmlFile(chatId, filename, html)
    await finish({ kind: 'done', report })
    return 'complete'
  } catch (error) {
    logError('token_stats.delivery_failed', error)
    const message = sending
      ? `HTML 报告发送失败，请重新点「统计」。\n${redactMemberIds(formatFeishuError(error)).slice(0, 500)}`
      : '未能生成报告，请检查本机会话记录的读取权限后重试。'
    await finish({ kind: 'error', message })
    return 'retry'
  }
}
