import type { ActionCompletion } from '../card-action-runtime'
import { statsResultText, tokenStatsCard, tokenStatsPendingCard, type StatsStage } from '../cards/token-stats'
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

function animate(tick: () => void, delayMs: number, frameMs: number) {
  let interval: ReturnType<typeof setInterval> | undefined
  const delay = setTimeout(() => {
    interval = setInterval(tick, frameMs)
    tick()
  }, delayMs)
  return () => { clearTimeout(delay); clearInterval(interval) }
}

/** 在 ACK 后独立完成，不占用聊天的消息队列，也不更新原面板。 */
export async function deliverTokenStats(
  chatId: string, scan: Scan, deps: StatsDelivery, schedule = animate,
): Promise<ActionCompletion> {
  const asOf = Date.now()
  // undefined 尚未发卡，null 表示发卡失败，后续只发文字回执。
  let cardId: string | null | undefined
  const text = async (message: string) => {
    try {
      if (!await deps.sendTextRaw(chatId, message)) logDiagnostic('token_stats.receipt_failed')
    } catch (error) { logError('token_stats.receipt_failed', error) }
  }
  // 短任务只发结果。慢任务原地转动圆圈，写入期间跳帧，不排队。
  let frame = 0
  let writing: Promise<void> | undefined
  let finishing = false
  const draw = async () => {
    const card = tokenStatsPendingCard(frame++)
    if (cardId === undefined) {
      try { cardId = await deps.sendCard(chatId, card) } catch (error) {
        cardId = null
        logError('token_stats.card_failed', error)
      }
      if (!cardId) {
        stopAnimation()
        if (!finishing) await text('⚠️ 统计卡发送失败')
      }
    } else if (cardId) {
      await deps.updateCardFailFast(cardId, card)
    }
  }
  const stopAnimation = schedule(() => {
    if (finishing || writing || cardId === null) return
    writing = draw().catch(error => {
      stopAnimation()
      logError('token_stats.progress_failed', error)
    }).finally(() => { writing = undefined })
  }, 5_000, 1_000)
  const finish = async (state: StatsStage) => {
    finishing = true
    stopAnimation()
    await writing
    try {
      if (cardId === undefined) {
        if (await deps.sendCard(chatId, tokenStatsCard(asOf, state))) return
      } else if (cardId) {
        await deps.updateCard(cardId, tokenStatsCard(asOf, state))
        return
      }
    } catch (error) { logError('token_stats.final_card_failed', error) }
    await text(state.kind === 'done' ? `✅ Token 统计完成\n${statsResultText(state.report)}` : `❌ Token 统计失败\n${state.message}`)
  }

  let sending = false
  try {
    const report = await scan(asOf)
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
