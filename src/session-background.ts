import { randomBytes } from 'node:crypto'
import * as cards from './cards'
import * as cardkit from './cardkit'
import * as feishu from './feishu'
import { formatChatFeishuError } from './feishu-errors'
import { BackgroundDetail } from './session-background-detail'
import type { TurnState } from './session-types'

/** Keep space for the conversation and its other live panels. Extra rows
 * are sent only on request, using the same compact layout. */
const ROWS_PER_PAGE = 12
const HISTORY_LIMIT = 128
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
}

/** One session owns the opaque button tokens. The native task/tool id can
 * change after launch, or be reused on a subsequent run. Never use either
 * as the key supplied by a card action. */
export class SessionBackground {
  private readonly latest = new Map<string, Row>()
  private readonly history = new Map<string, Row>()
  private readonly more = new Map<string, string[]>()
  private details = new Map<Row, Set<BackgroundDetail>>()
  private readonly closingDetails = new Set<BackgroundDetail>()
  private disposed = false
  private pending: Row[] = []
  private page?: Page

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
        if (task.waiting && cards.isBgTerminal(old) && !cards.isBgTerminal(task)) {
          // A new turn may have skipped the completed row and trimmed its button
          // before Claude corrected it. With no open turn, open() inherits it.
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
        if (task.status !== old.status || task.model !== old.model || task.effort !== old.effort || task.waiting !== old.waiting
          || task.type !== old.type || (task.title || task.description) !== (old.title || old.description)
          || task.endTime !== old.endTime || cards.isBgTerminal(task) && task.usage !== old.usage) changed = true
        row.task = task
        // Progress and tool steps only change the open detail messages.
        this.details.get(row)?.forEach(view => view.refresh())
        continue
      }
      changed = true
      const next = { task, detailId: token() }
      this.latest.set(key, next)
      this.history.set(next.detailId, next)
      if (turn && this.page?.cardId === turn.cardId) this.page.rows.push(next)
      else this.pending.push(next)
    }
    return changed
  }

  /** A new main turn inherits running work and items from its opening
   * window. A continuation also carries the current turn's finished rows. */
  open(turn: TurnState, continuation = false): void {
    const previous = this.page
    if (previous?.retained) void cardkit.dispose(previous.cardId)
    const pending = new Set(this.pending)
    const rows = continuation && previous ? previous.rows.slice()
      : [...this.latest.values()].filter(row => !pending.has(row) && !cards.isBgTerminal(row.task))
    rows.push(...this.pending)
    this.pending = []
    this.page = { cardId: turn.cardId, rows, closed: false, retained: false }
    this.trimHistory()
  }

  private trimHistory(): void {
    if (this.history.size <= HISTORY_LIMIT) return
    const keep = new Set(this.page?.rows)
    for (const [id, row] of this.history) {
      if (this.history.size <= HISTORY_LIMIT) break
      if (!keep.has(row) && cards.isBgTerminal(row.task)) {
        this.history.delete(id)
        if (isFinished(row)) this.details.delete(row)
      }
    }
  }

  private panel(rows: Row[], now: number, owner: { moreId?: string }) {
    if (rows.length <= ROWS_PER_PAGE) return cards.backgroundTasksPanel(rows, now)
    const subagents = rows.filter(row => row.task.type === 'subagent').length
    const detailId = owner.moreId ??= token()
    this.more.set(detailId, rows.slice(ROWS_PER_PAGE).map(row => row.detailId))
    if (this.more.size > HISTORY_LIMIT) this.more.delete(this.more.keys().next().value!)
    return cards.backgroundTasksPanel(rows.slice(0, ROWS_PER_PAGE), now, {
      detailId, subagents, background: rows.length - subagents,
    })
  }

  async showDetail(id: string, chatId: string): Promise<void> {
    if (this.disposed) throw new Error('任务详情已过期')
    const row = this.history.get(id)
    const card = row ? cards.backgroundTaskDetailCard(row.task, Date.now()) : this.moreCard(id)
    const live = row && !isFinished(row)
    const generation = this.details
    let failure: unknown
    const messageId = await feishu.sendCard(chatId, card, error => { failure = error })
    if (!messageId) throw new Error(`任务详情发送失败，${formatChatFeishuError(failure)}`)
    if (!live || this.disposed) return
    const view = new BackgroundDetail(chatId, messageId, row, card)
    if (this.details !== generation) {
      // The process exited before sendCard returned. Its original row is now
      // frozen. Finish this message once without subscribing to the next run.
      if (isFinished(row)) {
        this.closingDetails.add(view)
        try {
          view.refresh()
          await view.flush()
        } finally { this.closingDetails.delete(view) }
      }
      return
    }
    let views = this.details.get(row)
    if (!views) this.details.set(row, views = new Set())
    views.add(view)
    // The native task may have made progress or finished while sendCard was pending.
    view.refresh()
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
        { ...this.panel(rows, Date.now(), {}), expanded: true },
        ...(rows.length < ids.length ? [{ tag: 'markdown', content: `另有 ${ids.length - rows.length} 项详情已过期。` }] : []),
      ] },
    }
  }

  async flushDetails(): Promise<void> {
    await Promise.all([...this.details.values()].flatMap(views => [...views].map(view => view.flush())))
  }

  /** The footer is a stable anchor even when a plan or task list arrives
   * later. Card Kit serializes POST and PUT, including a failed POST retry. */
  async render(turn: TurnState | null, clockOnly = false): Promise<boolean> {
    if (turn && this.page?.cardId !== turn.cardId) this.open(turn)
    const page = this.page
    if (!page?.rows.length || cardkit.isDisposed(page.cardId)) return false
    const panel = this.panel(page.rows, Date.now(), page)
    const json = JSON.stringify(panel)
    if (page.requested !== json) {
      page.requested = json
      page.writing = this.write(page, panel, clockOnly, turn)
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
        if (page.retained && this.page === page && page.rows.every(isFinished)) {
          if (landed) {
            this.page = undefined
            await cardkit.dispose(page.cardId)
          } else cardkit.disposeLater(page.cardId)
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
    const seal = page.closed ? cardkit.patchSettingsChecked(cardId, { config: { streaming_mode: false } }, onFailure) : true
    const landed = await write
    const sealed = await seal
    if (landed && sealed) return true
    // The turn may already be closing by the time Card Kit rejects a write.
    // Suppress a capacity error only if a continuation actually took over.
    if (clockOnly || !failure) return false
    if (turn && (turn.rotating || turn.cardId !== cardId) && cardkit.isCardCapacityFailure(failure.code, failure)) return false
    throw new Error(formatChatFeishuError(failure))
  }

  /** Freeze the elapsed clock at turn close. The final footer/summary still
   * belong to the conversation, even when a job outlives that turn. */
  close(cardId: string): void {
    if (this.page?.cardId === cardId) this.page.closed = true
  }

  retain(cardId: string): boolean {
    const page = this.page
    if (page?.cardId !== cardId || !page.closed) return false
    if (page.rows.every(isFinished)) {
      this.page = undefined
      return false
    }
    cardkit.releaseTurnReferences(cardId)
    page.retained = true
    return true
  }

  dispose(): void {
    this.disposed = true
    for (const view of this.closingDetails) view.stop()
    this.reset()
  }

  reset(): void {
    for (const views of this.details.values()) for (const view of views) view.stop()
    this.details = new Map()
    if (this.page?.retained) void cardkit.dispose(this.page.cardId)
    this.page = undefined
    this.pending = []
    this.latest.clear()
    this.trimHistory()
  }
}
