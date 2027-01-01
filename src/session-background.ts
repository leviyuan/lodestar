import { randomBytes } from 'node:crypto'
import * as cards from './cards'
import { backgroundSummaryFields, backgroundTaskPage, carriesToNextCard, type TransferredTasks } from './cards/background'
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
const token = () => randomBytes(16).toString('hex')

interface Row {
  task: cards.BgTaskEntry
  detailId: string
  awaitingReport?: boolean
}

export interface TaskReport {
  id: string
  interim: boolean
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
  evict?: (tasks: Set<cards.BgTaskEntry>) => void
  reportFailure?: (error: unknown) => Promise<void>
}

/** One session owns the opaque button tokens. The native task/tool id can
 * change after launch, or be reused on a subsequent run. Never use either
 * as the key supplied by a card action. */
export class SessionBackground {
  private readonly latest = new Map<string, Row>()
  private readonly history = new Map<string, Row>()
  private readonly more = new Map<string, string[]>()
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

  /** All page changes inherit only work still running at the swap.
   * Tasks first seen in the opening window belong to this new page. */
  open(turn: TurnState): void {
    const previous = this.page
    const pending = new Set(this.pending)
    const rows = [...this.latest.values()].filter(row => !pending.has(row) && carriesToNextCard(row.task))
    rows.push(...this.pending)
    this.pending = []
    this.page = { cardId: turn.cardId, rows, closed: false, retained: false }
    if (previous) {
      // Count only rows present on the old page at the swap. A task may
      // finish while the new POST is in flight, or start in the opening window.
      if (!previous.writing) this.abandonHandoff(previous)
      const finished: Row[] = []
      const moved = { background: 0, subagents: 0 }
      for (const row of previous.rows) {
        if (!carriesToNextCard(row.task)) finished.push({ ...row })
        else if (row.task.type === 'subagent') moved.subagents++
        else moved.background++
      }
      if ((moved.background || moved.subagents) && previous.inserted && !cardkit.isDisposed(previous.cardId)) {
        this.page.handoff = { from: previous, finished, moved }
        this.retiring.set(previous.cardId, previous)
      } else if (previous.retained && !this.deferSettings(previous)) void cardkit.dispose(previous.cardId)
    }
    this.trimHistory()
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

  /** Freeze membership by run. The detail records continue receiving results
   * even after the main card that supplied the button has been released. */
  private rememberList(ids: string[]): string {
    const id = token()
    this.more.set(id, ids)
    if (this.more.size > HISTORY_LIMIT) this.more.delete(this.more.keys().next().value!)
    return id
  }

  private panel(rows: Row[], now: number, owner: { moreId?: string }, moved?: TransferredTasks) {
    if (rows.length <= ROWS_PER_PAGE) return backgroundTaskPage(rows, now, undefined, moved)
    return backgroundTaskPage(rows, now, {
      limit: ROWS_PER_PAGE,
      detailId: remaining => {
        // A rejected reorder leaves the old button on screen. Its membership
        // must stay paired with that exact page, including during retries.
        const old = owner.moreId && this.more.get(owner.moreId)
        if (old && old.length === remaining.length && old.every((id, i) => remaining[i] === id)) return owner.moreId!
        owner.moreId = this.rememberList(remaining)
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
    const ids = this.more.get(id)
    if (!ids) throw new Error('任务详情已过期')
    const rows = ids.map(key => this.history.get(key)).filter((item): item is Row => !!item)
    if (!rows.length) throw new Error('任务详情已过期')
    return {
      schema: '2.0',
      config: { update_multi: true, summary: { content: '更多后台任务' } },
      body: { elements: [
        { ...this.panel(rows, Date.now(), {}).panel, expanded: true },
        ...(rows.length < ids.length ? [{ tag: 'markdown', content: `另有 ${ids.length - rows.length} 项详情已过期。` }] : []),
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
    if (!page?.rows.length || cardkit.isDisposed(page.cardId)) return false
    const { panel, preview } = this.panel(page.rows, Date.now(), page)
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
          if (landed) {
            this.page = undefined
            if (!this.deferSettings(page)) await cardkit.dispose(page.cardId)
          } else cardkit.disposeLater(page.cardId)
        }
      }
    }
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
      : cards.backgroundTransferNote(moved, this.rememberList(from.rows.map(row => row.detailId)))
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
      } else {
        this.retiring.delete(from.cardId)
        if (from.retained) {
          if (updated || this.disposed) await cardkit.dispose(from.cardId)
          else cardkit.disposeLater(from.cardId)
        }
      }
    }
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
    if (page.rows.every(isFinished)) {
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
