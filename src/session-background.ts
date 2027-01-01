import { randomBytes } from 'node:crypto'
import * as cards from './cards'
import { backgroundSummaryFields, backgroundTaskPage, carriesToNextCard, type BackgroundRow, type TransferredTasks } from './cards/background'
import * as cardkit from './cardkit'
import * as feishu from './feishu'
import { formatChatFeishuError } from './feishu-errors'
import { logError } from './log'
import type { TurnState } from './session-types'

/** Keep space for the conversation and its other live panels. Extra rows
 * are sent only on request, using the same compact layout. */
const ROWS_PER_PAGE = 12
const HISTORY_LIMIT = 128
// The native request reader retries for 4.51 seconds. Don't let slow storage
// keep a closed card around indefinitely or delay the conversation.
const SETTINGS_GRACE_MS = 6_000
// A task may be the last item on a closed card. Keep its write queue briefly
// so Claude's following init can identify the task even if no jobs move.
const RESUME_GRACE_MS = 30_000
const token = () => randomBytes(16).toString('hex')

interface Row extends BackgroundRow {
  awaitingReport?: boolean
  /** Internal-only correlation. A report received during the preceding
   * reply may be consumed by a separate turn, or folded into that reply. */
  queuedRun?: string
}

export interface TaskReport {
  id: string
  interim: boolean
  /** A tracked task actually reported while Claude was idle. */
  wakes?: boolean
  queuedRun?: string
}

function isFinished({ task, awaitingReport }: Row): boolean {
  return cards.isBgTerminal(task) && !awaitingReport
}

interface Page {
  cardId: string
  rows: Row[]
  moreId?: string
  inserted?: boolean
  requested?: string
  writing?: Promise<boolean>
  closed: boolean
  retained: boolean
  liveTitle?: string
  /** Only this page received the message. Never copy this marker to a successor. */
  messageSource?: string
  reports?: Set<string>
  runningAtInit?: Set<string>
  confirmOrigin?: (runId?: string) => void
  originPanel?: Promise<object | undefined>
  batch?: 'completed' | 'update'
  awaitingResume?: boolean
  resumeTimer?: ReturnType<typeof setTimeout>
  summary?: {
    durationSec: number
    outputTokens?: number | null
    backgroundOffset: number | null
  }
  handoff?: { from: Page; finished: Row[]; moved: TransferredTasks }
  retryPanel?: object
}

interface BackgroundHooks {
  pendingSettings?: (task: cards.BgTaskEntry) => Promise<void> | undefined
  notificationBatch?: (runId: string) => Promise<string[]> | undefined
  evict?: (tasks: Set<cards.BgTaskEntry>) => void
  reportFailure?: (error: unknown) => Promise<void>
}

/** One session owns the opaque button tokens. The native task/tool id can
 * change after launch, or be reused on a subsequent run. Never use either
 * as the key supplied by a card action. */
export class SessionBackground {
  private readonly latest = new Map<string, Row>()
  private readonly history = new Map<string, Row>()
  private readonly more = new Map<string, { ids: string[]; finishedOnly: boolean }>()
  /** Only a message actually sent as this row's detail may be replaced. */
  private readonly detailMessages = new Map<string, string>()
  private disposed = false
  private pending: Row[] = []
  private page?: Page
  /** A previous turn can still be closing while its successor is being painted. */
  private readonly retiring = new Map<string, Page>()
  private readonly finishing = new Set<Page>()

  constructor(private readonly hooks: BackgroundHooks = {}) {}

  /** A start with no launch ID can precede even the tool. Once the receipt
   * joins two already-visible rows, both buttons still refer to the same run. */
  mergeLaunchRows(toolId: string, taskId: string): void {
    const slot = this.latest.get(toolId)
    const native = this.latest.get(taskId)
    if (!native || !slot || native === slot) return
    this.latest.delete(taskId)
    this.history.set(native.detailId, slot)
    slot.awaitingReport = native.awaitingReport
    this.pending = this.pending.filter(row => row !== native)
    if (this.page) this.page.rows = this.page.rows.filter(row => row !== native)
  }

  /** Capture progress immediately, including events during sendCard/id_convert.
   * The main card doesn't need to be rewritten for changes to detail text. */
  observe(tasks: readonly cards.BgTaskEntry[], turn: TurnState | null, report?: TaskReport): boolean {
    let changed = false
    for (const task of tasks) {
      const key = task.displayId ?? task.toolUseId ?? task.id
      const row = this.latest.get(key)
      if (row?.task === task) continue
      // A late waiting signal can correct an interim "completed" patch on
      // the very same run. Only a real restart should get another button.
      if (row && (!cards.isBgTerminal(row.task) || cards.isBgTerminal(task) || task.waiting)) {
        const old = row.task
        if (!cards.isBgTerminal(task)) {
          row.report = undefined
          row.queuedRun = undefined
        } else if (report?.wakes && report.id === task.id && this.page?.rows.includes(row)) {
          this.page.reports ??= new Set()
          this.page.reports.add(row.detailId)
          this.page.awaitingResume = true
          row.report = 'received'
          row.queuedRun = undefined
          changed = true
        } else if (report?.queuedRun && report.id === task.id) {
          row.queuedRun = report.queuedRun
          if (this.page?.rows.includes(row)) this.page.awaitingResume = true
        }
        // A shell can send the completed patch before the final notification.
        // It has no subagent waiting state but still needs the same queue.
        if (!turn && report?.interim && report.id === task.id && task.isBackgrounded
          && this.page?.rows.includes(row)) this.page.awaitingResume = true
        if (!carriesToNextCard(old) && carriesToNextCard(task)) {
          // A late waiting correction or an interrupted child resuming can
          // restore a row skipped at the swap. Reuse its original button.
          this.history.set(row.detailId, row)
          if (turn && this.page?.cardId === turn.cardId && !this.page.rows.includes(row)) this.page.rows.push(row)
        }
        // Claude can send task_updated(completed) before task_notification
        // tells us the child is actually waiting for its own background work.
        // Model and effort can arrive in between. Only a task report can
        // confirm a provisional completion without changing its status.
        const awaitingReport = task.type === 'subagent' && task.status === 'completed'
          && (report?.id === task.id ? report.interim : row.awaitingReport)
        if (row.awaitingReport && !awaitingReport) changed = true
        row.awaitingReport = awaitingReport
        if (task.id !== old.id || task.status !== old.status || task.model !== old.model || task.effort !== old.effort || task.waiting !== old.waiting
          || task.requestedEffort !== old.requestedEffort
          || task.type !== old.type || (task.title || task.description) !== (old.title || old.description)
          || task.endTime !== old.endTime || cards.isBgTerminal(task) && task.usage !== old.usage) changed = true
        row.task = task
        continue
      }
      changed = true
      const next = { task, detailId: token() }
      this.latest.set(key, next)
      this.history.set(next.detailId, next)
      // A background agent can launch more work after its main turn has
      // closed. Keep those rows with their still-visible parent. Unrelated
      // events during the next opening window must wait for the next card.
      const page = this.page
      if (page && (turn?.cardId === page.cardId || !turn && task.parentTaskId &&
        page.rows.some(parent => parent.task.id === task.parentTaskId && !isFinished(parent)))) {
        page.rows.push(next)
      } else this.pending.push(next)
    }
    return changed
  }

  /** Card delivery may take longer than the interval between two Claude
   * notifications. Use the native boundary for autonomous turns only. */
  beginClaudeResume(): void {
    const page = this.page
    if (page) page.runningAtInit = new Set(page.rows.filter(row => carriesToNextCard(row.task)).map(row => row.detailId))
  }

  /** Several notifications can produce zero-output SDK turns before one
   * combined answer. Keep the batch on its source page, not on an empty init. */
  deferReportBatch(status: 'completed' | 'update'): boolean {
    const page = this.page
    if (!page?.reports || page.reports.size < 2) return false
    if (page.batch !== 'update') page.batch = status
    return true
  }

  get reportBatch(): 'completed' | 'update' | undefined {
    return this.page?.batch
  }

  /** Freeze receipt membership at the SDK boundary, before sendCard. A
   * settlement during card creation cannot be the cause of that turn. */
  takeReports(): ReadonlySet<string> | undefined {
    const page = this.page
    if (!page) return
    const reports = page.reports
    page.reports = undefined
    page.batch = undefined
    return reports
  }

  /** A Claude report starts at its init. Other changes use the visible swap.
   * Tasks first seen in the opening window belong to this new page. */
  open(turn: TurnState, reports?: ReadonlySet<string>): void {
    const previous = this.page
    const autonomous = turn.trigger === 'bg_task_resume' && turn.provider === 'claude' && !turn.rotateCount
    const runningAtInit = autonomous ? previous?.runningAtInit : undefined
    const pending = new Set(this.pending)
    const rows = [...this.latest.values()].filter(row => !pending.has(row) && carriesToNextCard(row.task))
    const crossed = new Set(previous?.rows.filter(row => runningAtInit?.has(row.detailId) && !carriesToNextCard(row.task)))
    for (const row of crossed) if (!pending.has(row)) rows.push(row)
    rows.push(...this.pending)
    this.pending = []
    this.page = { cardId: turn.cardId, rows, closed: false, retained: false }
    if (rows.some(row => row.queuedRun)) this.page.awaitingResume = true
    if (previous) {
      previous.confirmOrigin?.()
      // Freeze the old page before the new POST. Later completions belong
      // to the new page even when that POST takes a long time.
      if (!previous.writing) this.abandonHandoff(previous)
      if (previous.resumeTimer) clearTimeout(previous.resumeTimer)
      let identified = false
      if (reports && turn.turnNo) {
        for (const row of previous.rows) {
          if (reports.has(row.detailId) && cards.isBgTerminal(row.task)) {
            row.report = turn.turnNo
            identified = true
          }
        }
      }
      const finished: Row[] = []
      const moved = { background: 0, subagents: 0 }
      for (const row of previous.rows) {
        if (!carriesToNextCard(row.task) && !crossed.has(row)) finished.push({ ...row })
        else if (row.task.type === 'subagent') moved.subagents++
        else moved.background++
      }
      const queued = autonomous && finished.some(row => row.queuedRun)
      if ((identified || queued || moved.background || moved.subagents) && previous.inserted && !cardkit.isDisposed(previous.cardId)) {
        this.page.handoff = { from: previous, finished, moved }
        this.retiring.set(previous.cardId, previous)
        if (queued && turn.turnNo) this.awaitOrigin(this.page, previous, finished, moved, turn.turnNo)
      } else if (previous.retained && !this.deferSettings(previous)) void cardkit.dispose(previous.cardId)
    }
    this.trimHistory()
  }

  /** The SDK may supply origin.runId only on result. Hand off immediately,
   * then mark the confirmed run and any directly linked notifications. */
  private awaitOrigin(page: Page, from: Page, finished: Row[], moved: TransferredTasks, turnNo: number): void {
    from.originPanel = new Promise(resolve => {
      const timer = setTimeout(() => page.confirmOrigin?.(), cardkit.RETAINED_CARD_TTL_MS)
      timer.unref?.()
      page.confirmOrigin = runId => {
        clearTimeout(timer)
        page.confirmOrigin = undefined
        if (!runId) return resolve(undefined)
        const candidates = finished.filter(row => row.queuedRun)
        const confirm = (batch: string[]) => {
          if (this.disposed || this.retiring.get(from.cardId) !== from) return resolve(undefined)
          let matched = false
          const confirmed = batch.includes(runId) ? new Set(batch) : new Set([runId])
          for (const id of confirmed) {
            const matches = candidates.filter(row => row.queuedRun === id)
            if (matches.length !== 1) continue
            matches[0].report = turnNo
            matched = true
          }
          // Before the first PUT this mutates its pending snapshot directly.
          resolve(matched && !page.handoff ? this.panel(finished, Date.now(), from, moved).panel : undefined)
        }
        const batch = candidates.length > 1 || finished.some(row => row.report === turnNo)
          ? this.hooks.notificationBatch?.(runId) : undefined
        if (!batch) return confirm([])
        void batch.then(confirm, error => {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') logError('session: notification batch lookup failed', error)
          confirm([])
        })
      }
    })
  }

  confirmReportOrigin(cardId: string, runId?: string): void {
    if (this.page?.cardId === cardId) this.page.confirmOrigin?.(runId)
  }

  markMessageSource(cardId: string, senderTaskId: string): void {
    const page = this.page
    if (!page || page.closed || page.cardId !== cardId) return
    const senders = page.rows.filter(row => row.task.type === 'subagent' && row.task.id === senderTaskId)
    if (senders.length === 1) page.messageSource = senders[0].detailId
  }

  private trimHistory(): void {
    if (this.history.size <= HISTORY_LIMIT) return
    const keep = new Set(this.page?.rows)
    for (const page of this.finishing) for (const row of page.rows) keep.add(row)
    const removed = new Set<cards.BgTaskEntry>()
    for (const [id, row] of this.history) {
      if (this.history.size <= HISTORY_LIMIT) break
      const task = row.task
      const key = task.displayId ?? task.toolUseId ?? task.id
      const latest = this.latest.get(key) === row
      if (keep.has(row) || !cards.isBgTerminal(task) || (latest && row.awaitingReport)) continue
      this.history.delete(id)
      if (latest && row.detailId === id) {
        this.latest.delete(key)
        removed.add(task)
      }
    }
    // Retire the matching objects in the Session store synchronously. Leaving
    // them in the next observe() input would present them as brand-new rows.
    if (removed.size) this.hooks.evict?.(removed)
    for (const [messageId, id] of this.detailMessages) {
      if (!this.history.has(id)) this.detailMessages.delete(messageId)
    }
  }

  /** This is only used for the overflow of actual rows, never for transfers. */
  private rememberList(ids: string[], finishedOnly: boolean): string {
    const id = token()
    this.more.set(id, { ids, finishedOnly })
    if (this.more.size > HISTORY_LIMIT) this.more.delete(this.more.keys().next().value!)
    return id
  }

  private panel(rows: Row[], now: number, owner: { moreId?: string }, moved?: TransferredTasks, finishedOnly = !!moved) {
    if (rows.length <= ROWS_PER_PAGE) return backgroundTaskPage(rows, now, undefined, moved)
    return backgroundTaskPage(rows, now, {
      limit: ROWS_PER_PAGE,
      detailId: remaining => {
        // A rejected reorder leaves the old button on screen. Its membership
        // must stay paired with that exact page, including during retries.
        const old = owner.moreId && this.more.get(owner.moreId)
        if (old && old.finishedOnly === finishedOnly && old.ids.length === remaining.length
          && old.ids.every((id, i) => remaining[i] === id)) return owner.moreId!
        owner.moreId = this.rememberList(remaining, finishedOnly)
        return owner.moreId
      },
    }, moved)
  }

  async showDetail(id: string, chatId: string): Promise<void> {
    if (this.disposed) throw new Error('任务详情已过期')
    const row = this.history.get(id)
    const card = row ? cards.backgroundTaskDetailCard(row.task, Date.now(), id) : this.moreCard(id)
    let failure: unknown
    const messageId = await feishu.sendCard(chatId, card, error => { failure = error })
    if (!messageId) throw new Error(`任务详情发送失败，${formatChatFeishuError(failure)}`)
    // An exact launch receipt may have joined two rows during sendCard.
    // The opaque token still selects this run, even if its Row changed.
    if (!row || this.disposed || !this.history.has(id)) return
    this.detailMessages.set(messageId, id)
    if (this.detailMessages.size > HISTORY_LIMIT) this.detailMessages.delete(this.detailMessages.keys().next().value!)
  }

  async refreshDetail(id: string, messageId: string): Promise<void> {
    const row = this.history.get(id)
    if (this.disposed || !row || this.detailMessages.get(messageId) !== id) throw new Error('任务详情已过期')
    const card = cards.backgroundTaskDetailCard(row.task, Date.now(), id)
    try {
      await feishu.updateCard(messageId, card)
    } catch (error) {
      throw new Error(`原卡更新失败，可重试或在主卡重新查看。\n${formatChatFeishuError(error)}`)
    }
  }

  private moreCard(id: string): object {
    const list = this.more.get(id)
    if (!list) throw new Error('任务详情已过期')
    const { ids, finishedOnly } = list
    // A parked agent may have resumed under the same detail token.
    const available = ids.map(key => this.history.get(key)).filter((item): item is Row => !!item)
    const rows = finishedOnly ? available.filter(row => !carriesToNextCard(row.task)) : available
    if (available.length && !rows.length) throw new Error('这些任务已恢复执行，请查看最新主卡')
    if (!rows.length) throw new Error('任务详情已过期')
    return {
      schema: '2.0',
      config: { update_multi: true, summary: { content: '更多后台任务' } },
      body: { elements: [
        { ...this.panel(rows, Date.now(), {}, undefined, finishedOnly).panel, expanded: true },
        ...(available.length < ids.length ? [{ tag: 'markdown', content: `另有 ${ids.length - available.length} 项详情已过期。` }] : []),
      ] },
    }
  }

  private takeRepairs(): Promise<boolean>[] {
    const retries: Promise<boolean>[] = []
    for (const from of this.retiring.values()) {
      if (!from.retryPanel) continue
      const panel = from.retryPanel
      from.retryPanel = undefined
      retries.push(this.retire(from, panel, false))
    }
    return retries
  }

  private repairOnClose(): void {
    for (const repair of this.takeRepairs()) {
      void repair.catch(error => this.hooks.reportFailure?.(error))
        .catch(error => logError('session: background handoff notice failed', error))
    }
  }

  /** The footer is a stable anchor even when a plan or task list arrives
   * later. Card Kit serializes POST and PUT, including a failed POST retry. */
  async render(turn: TurnState | null, clockOnly = false): Promise<boolean> {
    const retries = clockOnly ? [] : this.takeRepairs()
    // Admit the new page before waiting on any old-card repair. A failed
    // cleanup must not prevent a fresh result from landing.
    const current = this.renderPage(turn, clockOnly)
    if (!retries.length) return current
    const results = await Promise.allSettled([current, ...retries])
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (errors.length) throw new AggregateError(errors)
    return results[0].status === 'fulfilled' && results[0].value
  }

  private async renderPage(turn: TurnState | null, clockOnly: boolean): Promise<boolean> {
    if (turn && this.page?.cardId !== turn.cardId) this.open(turn)
    const page = this.page
    if (!page || cardkit.isDisposed(page.cardId)) return false
    if (!page.rows.length) return page.handoff ? this.finishHandoff(page) : false
    const rows = page.messageSource ? page.rows.map(row =>
      row.detailId === page.messageSource && !row.report ? { ...row, report: 'message' as const } : row) : page.rows
    const { panel, preview } = this.panel(rows, Date.now(), page)
    // Only a change of state/count takes over the running preview. A clock
    // tick, new effort or tool detail must not displace a more recent reply.
    if (page.liveTitle !== preview) {
      page.liveTitle = preview
      if (turn && !page.closed && !turn.agentNoticePush && !turn.quotaWaitNotified) {
        cardkit.patchSummaryThrottled(page.cardId, preview)
      }
    }
    const json = JSON.stringify(panel)
    if (page.requested !== json) {
      page.requested = json
      page.writing = this.write(page, panel, clockOnly, turn)
      if (page.handoff) page.writing = page.writing.then(landed => landed && this.finishHandoff(page))
    }
    const writing = page.writing
    let landed = false
    try {
      // A change past row 12 can settle the last job without changing the
      // visible panel. Still release the card after the last admitted write.
      landed = writing ? await writing : true
      return landed
    } finally {
      if (page.writing === writing) {
        page.writing = undefined
        if (!landed) page.requested = undefined
        if (page.closed || this.page !== page) this.abandonHandoff(page)
        if (page.retained && this.page === page && page.rows.every(isFinished)) {
          if (landed && !this.waitForResume(page)) {
            this.page = undefined
            if (!this.deferSettings(page)) await cardkit.dispose(page.cardId)
          } else if (!landed) cardkit.disposeLater(page.cardId)
        }
      }
    }
  }

  /** The card is already sealed. This never blocks another turn and never
   * creates one. A user turn or a timeout simply releases the old queue. */
  private waitForResume(page: Page): boolean {
    if (!page.awaitingResume || this.disposed) return false
    if (!page.resumeTimer) {
      page.resumeTimer = setTimeout(() => {
        page.awaitingResume = false
        page.resumeTimer = undefined
        if (this.page !== page || page.writing || !page.rows.every(isFinished)) return
        this.page = undefined
        if (!this.deferSettings(page)) void cardkit.dispose(page.cardId)
      }, RESUME_GRACE_MS)
      page.resumeTimer.unref?.()
    }
    return true
  }

  /** The last child can end before the CLI appends its first request.
   * Seal now, keeping only the original page for one last bounded repaint.
   * A subsequent turn, including an autonomous report, owns its own page. */
  private deferSettings(page: Page): boolean {
    if (!this.hooks.pendingSettings || this.disposed) return false
    const reads = page.rows.flatMap(({ task }) => {
      if (task.type !== 'subagent' || task.effort || !cards.isBgTerminal(task)) return []
      const reading = this.hooks.pendingSettings?.(task)
      return reading ? [reading] : []
    })
    if (!reads.length) return false
    cardkit.releaseTurnReferences(page.cardId)
    this.finishing.add(page)
    const timer = setTimeout(() => {
      if (this.finishing.delete(page)) void cardkit.dispose(page.cardId)
    }, SETTINGS_GRACE_MS)
    timer.unref?.()
    void Promise.allSettled(reads).then(async () => {
      clearTimeout(timer)
      if (!this.finishing.delete(page) || this.disposed || cardkit.isDisposed(page.cardId)) return
      const panel = this.panel(page.rows, Date.now(), page).panel
      if (page.requested !== JSON.stringify(panel) && !await this.write(page, panel, false, null)) {
        cardkit.disposeLater(page.cardId)
        return
      }
      await cardkit.dispose(page.cardId)
    }).catch(error => {
      cardkit.disposeLater(page.cardId)
      return this.hooks.reportFailure?.(error)
    }).catch(error => logError('session: final child settings notice failed', error))
    return true
  }

  /** A failed insert can still be retried while the successor is open. If
   * it never lands, leave the previous panel intact and release its state. */
  private abandonHandoff(page: Page): void {
    if (!page.handoff) return
    const { from } = page.handoff
    page.handoff = undefined
    this.retiring.delete(from.cardId)
    if (from.retained) void cardkit.dispose(from.cardId)
  }

  /** Only the first successful write on the new page claims the handoff. */
  private async finishHandoff(page: Page): Promise<boolean> {
    if (!page.handoff) return true
    const { from, finished, moved } = page.handoff
    page.handoff = undefined
    const panel = finished.length
      ? this.panel(finished, Date.now(), from, moved).panel
      : cards.backgroundTransferNote(moved)
    try {
      return await this.retire(from, panel, true)
    } finally {
      // The successor may have closed while the old card's PUT was still
      // in flight. In that order there need not be another status event.
      if (page.closed || this.page !== page) this.repairOnClose()
    }
  }

  /** If the old PUT or its streaming-off PATCH fails, keep the exact
   * transfer snapshot for one retry on the next real sync (including close). */
  private async retire(from: Page, panel: object, allowRecovery: boolean): Promise<boolean> {
    let updated = false
    try {
      if (this.disposed || cardkit.isDisposed(from.cardId) || this.retiring.get(from.cardId) !== from) return true
      updated = await this.write(from, panel, false, null)
      return updated
    } finally {
      if (!updated && allowRecovery && !this.disposed && !cardkit.isDisposed(from.cardId)
        && this.retiring.get(from.cardId) === from) {
        from.retryPanel = panel
        from.rows = []
        from.requested = undefined
      } else if (updated && from.originPanel && !this.disposed) {
        const pending = from.originPanel
        from.originPanel = undefined
        void pending.then(async correction => {
          if (this.retiring.get(from.cardId) !== from || this.disposed) return
          if (!correction) return this.releaseRetired(from, true)
          try { await this.retire(from, correction, true) }
          finally { this.repairOnClose() }
        }).catch(error => this.hooks.reportFailure?.(error))
          .catch(error => logError('session: queued report update notice failed', error))
      } else await this.releaseRetired(from, updated)
    }
  }

  private async releaseRetired(from: Page, updated: boolean): Promise<void> {
    this.retiring.delete(from.cardId)
    if (!from.retained) return
    if (updated || this.disposed) await cardkit.dispose(from.cardId)
    else cardkit.disposeLater(from.cardId)
  }

  private async write(page: Page, panel: object, clockOnly: boolean, turn: TurnState | null): Promise<boolean> {
    const { cardId } = page
    const id = cards.ELEMENTS.backgroundTasks
    let failure: cardkit.CardWriteFailure | undefined
    const onFailure = (detail: cardkit.CardWriteFailure) => { failure = detail }
    const insert = !page.inserted
    page.inserted = true
    const write = insert
      ? cardkit.addElementChecked(cardId, panel, { type: 'insert_after', targetElementId: cards.ELEMENTS.footer, onFailure })
      : cardkit.replaceElementChecked(cardId, id, panel, { notifyCardFailure: !clockOnly, onFailure })
    // A write after turn close can reopen streaming. Queue its closing PATCH
    // in the same synchronous block, before a new turn can release this card.
    const seal = page.closed ? cardkit.patchSettingsChecked(cardId,
      this.summarySettings(cardId) ?? { config: { streaming_mode: false } }, onFailure) : true
    const landed = await write
    const sealed = await seal
    if (landed && sealed) return true
    // The turn may already be closing by the time Card Kit rejects a write.
    // Suppress a capacity error only if a continuation actually took over.
    if (clockOnly || !failure) return false
    if (turn && (turn.rotating || turn.cardId !== cardId) && cardkit.isCardCapacityFailure(failure.code, failure)) return false
    throw new Error(formatChatFeishuError(failure))
  }

  /** Freeze the main turn's elapsed time and output, not the task counts.
   * Preserve native-only terminals that have no individual panel row. */
  close(cardId: string, summary?: Page['summary']): void {
    const page = this.page?.cardId === cardId ? this.page : this.retiring.get(cardId)
    if (page) {
      page.confirmOrigin?.()
      page.closed = true
      page.summary = summary
      if (!page.writing) this.abandonHandoff(page)
      if (this.page === page) this.repairOnClose()
    }
  }

  /** Rebuild from this page's rows on the initial seal and on late changes.
   * Once a new card takes over, the old one cannot claim its preview. */
  summarySettings(cardId: string): object | undefined {
    const page = this.page
    if (!page?.summary || page.cardId !== cardId) return
    const { durationSec, outputTokens, backgroundOffset } = page.summary
    return cards.streamingOffSettings({
      durationSec, outputTokens, ...backgroundSummaryFields(page.rows, backgroundOffset),
    })
  }

  retain(cardId: string): boolean {
    const retiring = this.retiring.get(cardId)
    if (retiring) {
      cardkit.releaseTurnReferences(cardId)
      retiring.retained = true
      retiring.closed = true
      return true
    }
    const page = this.page
    if (page?.cardId !== cardId || !page.closed) return false
    if (page.rows.every(isFinished) && !this.waitForResume(page)) {
      this.page = undefined
      return this.deferSettings(page)
    }
    cardkit.releaseTurnReferences(cardId)
    page.retained = true
    return true
  }

  dispose(): void {
    this.disposed = true
    this.detailMessages.clear()
    this.reset()
  }

  reset(): void {
    this.page?.confirmOrigin?.()
    if (this.page?.resumeTimer) clearTimeout(this.page.resumeTimer)
    for (const page of this.finishing) void cardkit.dispose(page.cardId)
    this.finishing.clear()
    for (const page of this.retiring.values()) {
      if (page.retained) void cardkit.dispose(page.cardId)
    }
    this.retiring.clear()
    if (this.page) this.abandonHandoff(this.page)
    if (this.page?.retained) void cardkit.dispose(this.page.cardId)
    this.page = undefined
    this.pending = []
    this.latest.clear()
    this.trimHistory()
  }
}
