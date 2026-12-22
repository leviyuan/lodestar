import * as feishu from './feishu'
import * as cardkit from './cardkit'
import { ELEMENTS } from './cards/elements'
import { codexAccountCard, codexAccountPanel, codexAccountSummary, type CodexAccountCardView } from './cards/codex-account'
import { formatFeishuError, redactMemberIds } from './feishu-errors'
import { logError } from './log'

export interface CodexAccountCardDeps {
  sendCard: typeof feishu.sendCard
  convertMessageToCard: typeof cardkit.convertMessageToCard
  recordCardCreated: typeof cardkit.recordCardCreated
  replaceElementChecked: typeof cardkit.replaceElementChecked
  patchSettingsChecked: typeof cardkit.patchSettingsChecked
  dispose: typeof cardkit.dispose
  disposeLater?: typeof cardkit.disposeLater
  closeUninitializedCard?: typeof feishu.closeUninitializedCard
  updateCardFailFast?: typeof feishu.updateCardFailFast
  sendTextRaw?: typeof feishu.sendTextRaw
}
const defaults: CodexAccountCardDeps = { sendCard: feishu.sendCard, convertMessageToCard: cardkit.convertMessageToCard,
  recordCardCreated: cardkit.recordCardCreated, replaceElementChecked: cardkit.replaceElementChecked,
  patchSettingsChecked: cardkit.patchSettingsChecked, dispose: cardkit.dispose, disposeLater: cardkit.disposeLater,
  closeUninitializedCard: feishu.closeUninitializedCard, updateCardFailFast: feishu.updateCardFailFast, sendTextRaw: feishu.sendTextRaw }

/** One command receipt, updated through Card Kit until a checked terminal write. */
export class CodexAccountCard {
  private tail: Promise<void> = Promise.resolve()
  private terminal: Promise<void> | null = null
  private constructor(readonly cardId: string, private chatId: string, private messageId: string, private deps: CodexAccountCardDeps) {}
  static async open(chatId: string, view: CodexAccountCardView, deps = defaults): Promise<CodexAccountCard> {
    let failure: unknown
    const messageId = await deps.sendCard(chatId, codexAccountCard(view, true), error => { failure = error })
    if (!messageId) throw new Error(`Codex 账号卡片发送失败：${formatFeishuError(failure)}`)
    let cardId: string
    try { cardId = await deps.convertMessageToCard(messageId) }
    catch (error) {
      await deps.closeUninitializedCard?.(messageId, '❌ Codex 账号卡片初始化失败，未执行账号操作。')
      throw error
    }
    deps.recordCardCreated(cardId, 1)
    return new CodexAccountCard(cardId, chatId, messageId, deps)
  }
  update(view: CodexAccountCardView): Promise<void> {
    if (this.terminal) return Promise.reject(new Error('Codex 账号卡片已结束'))
    const panel = codexAccountPanel(view)
    return this.enqueue(() => this.write(view, panel, false))
  }
  finish(view: CodexAccountCardView): Promise<void> {
    if (this.terminal) return this.terminal
    const panel = codexAccountPanel(view)
    this.terminal = this.enqueue(async () => {
      try { await this.write(view, panel, true) }
      catch (error) { await this.recoverReceipt(view, error) }
    })
    return this.terminal
  }
  /** The command (possibly a quota redemption) has already run. Only
   * repair its receipt. A full replacement also removes any old device code. */
  private async recoverReceipt(view: CodexAccountCardView, error: unknown): Promise<void> {
    logError('codex account card finalization failed', error)
    const details = [error instanceof Error ? error.message : formatFeishuError(error)]
    if (this.deps.updateCardFailFast) {
      try {
        await this.deps.updateCardFailFast(this.messageId, codexAccountCard(view))
        await this.deps.dispose(this.cardId)
        return
      } catch (patchError) {
        logError('codex account card replacement failed', patchError)
        details.push(formatFeishuError(patchError))
      }
    }
    this.deps.disposeLater?.(this.cardId)
    const receipt = redactMemberIds([
      codexAccountSummary(view), view.message, view.details,
      view.current && `当前账号：${view.current}`, view.selected && `下次启动：${view.selected}`,
      view.phase === 'accounts' && '账号列表未能显示，请稍后再发 codex-accounts。',
      view.hint, '⚠️ 原卡未能更新，请以本条结果为准。', ...details,
    ].filter(Boolean).join('\n'))
    if (await this.deps.sendTextRaw?.(this.chatId, receipt)) return
    throw new Error(receipt)
  }
  private enqueue(work: () => Promise<void>): Promise<void> {
    const result = this.tail.then(work)
    // Release only the queue. The original promise reports every failed mutation to its caller.
    this.tail = result.then(() => {}, () => {})
    return result
  }
  private async write(view: CodexAccountCardView, panel: object, terminal: boolean): Promise<void> {
    let replaceFailure: unknown
    let settingsFailure: unknown
    const replaced = await this.deps.replaceElementChecked(this.cardId, ELEMENTS.codexAccountPanel, panel, {
      notifyCardFailure: false, onFailure: failure => { replaceFailure = failure },
    })
    const configured = await this.deps.patchSettingsChecked(this.cardId, { config: {
      streaming_mode: !terminal, summary: { content: codexAccountSummary(view) },
    } }, failure => { settingsFailure = failure })
    if (!replaced || !configured) throw new Error(`Codex 账号卡片更新失败：内容 ${replaced ? 'OK' : formatFeishuError(replaceFailure)}，状态 ${configured ? 'OK' : formatFeishuError(settingsFailure)}`)
    if (terminal) await this.deps.dispose(this.cardId)
  }
}
