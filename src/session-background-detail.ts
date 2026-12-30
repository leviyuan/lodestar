import { backgroundTaskDetailCard, isBgTerminal, type BgTaskEntry } from './cards'
import * as feishu from './feishu'
import { formatChatFeishuError } from './feishu-errors'
import { logError } from './log'

const PROGRESS_INTERVAL_MS = 1_000
const ELAPSED_INTERVAL_MS = 30_000

/** One clicked task, one message. While a patch is pending only the newest
 * task is kept. A terminal change skips the progress throttle. */
export class BackgroundDetail {
  private timer?: ReturnType<typeof setTimeout>
  private writing?: Promise<void>
  private nextWrite = 0
  private stopped = false
  private landed: string

  constructor(
    private readonly chatId: string,
    private readonly messageId: string,
    private readonly row: { task: BgTaskEntry },
    initial: object,
  ) {
    this.landed = JSON.stringify(initial)
  }

  refresh(): void {
    if (this.stopped || this.writing) return
    clearTimeout(this.timer)
    const task = this.row.task
    const now = Date.now()
    if (!isBgTerminal(task) && this.nextWrite > now) {
      this.schedule(this.nextWrite - now)
      return
    }
    const card = backgroundTaskDetailCard(task, now)
    const json = JSON.stringify(card)
    if (json === this.landed) {
      if (!isBgTerminal(task)) this.schedule(ELAPSED_INTERVAL_MS)
      return
    }
    this.nextWrite = now + PROGRESS_INTERVAL_MS
    this.writing = feishu.updateCard(this.messageId, card).then(() => {
      this.landed = json
    }).catch(async error => {
      logError('session: task detail update failed', error)
      if (this.stopped) return
      this.stop()
      await feishu.sendTextRaw(this.chatId, `⚠️ 任务详情更新失败，点击主卡「详情」可重新查看。\n${formatChatFeishuError(error)}`)
        .catch(reason => logError('session: task detail failure notice failed', reason))
    }).finally(() => {
      this.writing = undefined
      if (this.stopped) return
      if (this.row.task !== task) this.refresh()
      else if (!isBgTerminal(task)) this.schedule(ELAPSED_INTERVAL_MS)
    })
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(() => this.refresh(), ms)
    this.timer.unref?.()
  }

  async flush(): Promise<void> {
    while (this.writing) await this.writing
  }

  stop(): void {
    clearTimeout(this.timer)
    this.stopped = true
  }
}
