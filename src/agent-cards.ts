import { createHash } from 'node:crypto'
import * as cards from './cards'
import { isCardCapacityFailure, type CardWriteFailure, type CardWriteResult } from './cardkit'
import { CARD_JSON_SAFE_BYTES, serializedCardBytes } from './cards/elements'
import { feishuErrorDetails, formatFeishuError } from './feishu-errors'
import type { AgentRunSnapshot } from './agent-run-types'
import type { BgTaskEntry } from './cards/background'
import type { AgentCardTaskKind } from './cards/task-kind'
import { withChatMessageOrder } from './chat-message-order'
import { logError } from './log'

// Each row has one panel and one Markdown body. Leave room below the
// component ceiling, and also honor actual byte-capacity errors from Card Kit.
const CARD_ROW_SOFT_LIMIT = 50

export interface AgentCardsDeps {
  sendCard(chatId: string, card: object, onFailure?: (error: unknown) => void): Promise<string | null>
  getChatTailMessageId(chatId: string): Promise<string | null>
  convertMessageToCard(messageId: string): Promise<string>
  closeUninitializedCard?(messageId: string, reason: string): Promise<void>
  recordCardCreated(cardId: string, elementCount: number, onFailure?: (code?: number) => void): void
  getElementCount(cardId: string): number
  addElementResult(cardId: string, element: object): Promise<CardWriteResult>
  replaceElementResult(cardId: string, elementId: string, element: object): Promise<CardWriteResult>
  deleteElementChecked(cardId: string, elementId: string, onFailure?: (failure: CardWriteFailure) => void): Promise<boolean>
  cancelSummary(cardId: string): void
  patchSettingsChecked(cardId: string, settings: object, onFailure?: (failure: CardWriteFailure) => void): Promise<boolean>
  dispose(cardId: string): Promise<void>
}

interface CardGroup {
  cardId: string
  messageId: string
  chatId: string
  rows: Map<string, TaskRow>
  settled: Set<string>
  sealed: boolean
  settingsJson?: string
  pendingSettings?: boolean
}

interface TaskRow {
  dedicated?: boolean
  key: string
  chatId: string
  elementId: string
  element: object
  bytes?: number
  summary: string
  kind: AgentCardTaskKind
  status: string
  terminal: boolean
  progressState?: string
  attach?: (messageId: string) => void
}

// Each snapshot is immutable. Cache its escaped size once, and allow space
// for the shell, summary and array delimiters on shared task cards.
const ROWS_BYTES = CARD_JSON_SAFE_BYTES - 512
function rowBytes(row: TaskRow): number {
  return row.bytes ??= serializedCardBytes(row.element) + 1
}

function fitsGroup(group: CardGroup, row: TaskRow): boolean {
  let bytes = rowBytes(row)
  for (const other of group.rows.values()) {
    if (other.key !== row.key) bytes += rowBytes(other)
  }
  return bytes <= ROWS_BYTES
}

class CardCreationError extends Error {
  readonly capacity: boolean
  constructor(failure: unknown) {
    super(`agent card creation failed: ${formatFeishuError(failure)}`)
    const { code, message } = feishuErrorDetails(failure)
    const numericCode = typeof code === 'number'
      ? code
      : (typeof code === 'string' && /^-?\d+$/.test(code) ? Number(code) : undefined)
    this.capacity = numericCode === 230025 || isCardCapacityFailure(numericCode, { message })
  }
}

/** All carded work shares placement, capacity and streaming ownership. */
export class AgentCards {
  private readonly tails = new Map<string, CardGroup>()
  private readonly byTask = new Map<string, CardGroup>()
  private readonly background = new Map<string, Map<string, { task: BgTaskEntry; version: number; pendingSettings?: boolean }>>()
  /** Rows cut out of a card that is no longer the chat tail. They own no card
   * until `createDetached` rebuilds them together at the tail. */
  private readonly detached = new Map<string, Map<string, TaskRow>>()
  private readonly failedSettings = new Map<CardGroup, { error: unknown }>()

  constructor(private readonly deps: AgentCardsDeps) {}

  add(run: AgentRunSnapshot): Promise<void> {
    return this.addRow(runRow(run))
  }

  async update(run: AgentRunSnapshot, terminal = false, progressOnly = false): Promise<void> {
    await this.updateRow(runRow(run), terminal, false, progressOnly)
  }

  /** A new chat card is about to be sent. Cut every unfinished row out of the
   * current shared card so it cannot stay behind the new card; completed rows
   * remain as history. `rebuildTailCard` recreates the running rows at the tail
   * once the new card has landed. Both steps share the chat message order, so
   * the whole move is atomic against other sends and task updates. */
  prepareNewCard(chatId: string): Promise<void> {
    return withChatMessageOrder(chatId, async () => {
      const groups = new Set<CardGroup>()
      const tail = this.tails.get(chatId)
      if (tail) groups.add(tail)
      // A capacity split can leave running rows on an older card; those must
      // move too, not only the rows of the current tail group.
      for (const group of this.byTask.values()) if (group.chatId === chatId) groups.add(group)
      const errors: unknown[] = []
      for (const group of groups) {
        const rows = [...group.rows.values()]
        // Project cards are per-run and never join the shared tail card.
        if (rows.length > 0 && rows.every(row => row.dedicated)) continue
        if (group !== tail && rows.every(row => group.settled.has(row.key))) continue
        await this.detachActive(group, errors)
      }
      if (errors.length) throw combinedError(errors)
    })
  }

  /** Rebuild rows cut by `prepareNewCard` as the current chat-tail card. */
  rebuildTailCard(chatId: string): Promise<void> {
    return withChatMessageOrder(chatId, () => this.createDetached(chatId))
  }

  /** Snapshots are immutable. Unchanged entries do not produce Card Kit writes.
   * Native follow-ups get a fresh row; late terminal corrections update the old row. */
  syncBackground(chatId: string, owner: string, tasks: BgTaskEntry[]): Promise<void> {
    return withChatMessageOrder(chatId, async () => {
      // A detached row must get its card back before it is treated as history.
      await this.createDetached(chatId)
      const pendingSettings = new Map(this.failedSettings)
      let entries = this.background.get(owner)
      if (!entries) this.background.set(owner, entries = new Map())
      const errors: unknown[] = []
      for (const task of tasks) {
        const id = task.displayId ?? task.toolUseId ?? task.id
        const previous = entries.get(id)
        if (previous?.task === task && !previous.pendingSettings) continue
        const restarted = previous && cards.isBgTerminal(previous.task) && !cards.isBgTerminal(task)
        const version = (previous?.version ?? 0) + (restarted ? 1 : 0)
        const key = `background:${owner}:${id}:${version}`
        const row: TaskRow = {
          key, chatId, elementId: cards.BG_ELEMENTS.panel(key),
          element: cards.backgroundTaskPanel({ ...task, id: key }),
          summary: cards.backgroundTaskSummary(task), kind: cards.backgroundTaskKind(task),
          status: task.status, terminal: cards.isBgTerminal(task),
        }
        try {
          if (!previous || restarted) await this.addRow(row)
          else {
            const progressOnly = !previous.pendingSettings && isBackgroundProgress(previous.task, task)
            if (!await this.updateRow(row, row.terminal, true, progressOnly)) continue
          }
          entries.set(id, { task, version })
        } catch (error) {
          // The row may have landed even when settings failed. Preserve that
          // terminal boundary so a native follow-up gets its own row, while
          // keeping the failed settings eligible for retry.
          if (this.byTask.get(key)?.rows.get(key) === row) {
            entries.set(id, { task, version, pendingSettings: true })
          }
          errors.push(error)
        }
      }
      await this.retrySettings(chatId, pendingSettings, errors)
      if (errors.length) throw new AggregateError(errors, errors.map(String).join('; '))
    })
  }

  releaseBackground(owner: string): void {
    this.background.delete(owner)
  }

  private addRow(row: TaskRow): Promise<void> {
    return withChatMessageOrder(row.chatId, async () => {
      // The row was already cut out of an earlier card; its card is rebuilt here
      // with the newest snapshot instead of a second copy being appended.
      if (this.updateDetached(row)) {
        await this.createDetached(row.chatId)
        return
      }
      // Retry a rebuild that failed while this row was waiting for a card.
      await this.createDetached(row.chatId)
      // A successful append followed by a settings failure still owns its row.
      const existing = this.byTask.get(row.key)
      if (existing) {
        await this.updateRow(row, row.terminal, true)
        return
      }
      const group = row.dedicated ? undefined : this.tails.get(row.chatId)
      if (group) {
        const atTail = await this.deps.getChatTailMessageId(row.chatId) === group.messageId
        if (atTail) {
          if (this.deps.getElementCount(group.cardId) < CARD_ROW_SOFT_LIMIT && fitsGroup(group, row)) {
            const result = await this.deps.addElementResult(group.cardId, row.element)
            if (result.landed) {
              this.attach(group, row)
              // Appending to a completed card reopens the group for this run.
              await this.settingsForRow(group, row)
              return
            }
            if (!isCapacity(result)) throw writeError('agent card append', result)
          }
          // A full card keeps its rows where they are; only the next main card
          // moves them, because splitting the overflow again would not help.
          await this.seal(group)
          await this.create([row])
          return
        }
        // The chat moved on. Completed rows stay as history; every unfinished
        // row moves with this one to a fresh card at the tail.
        const errors: unknown[] = []
        await this.detachActive(group, errors)
        const moving = this.detachedRows(row.chatId)
        moving.set(row.key, row)
        try { await this.createDetached(row.chatId) }
        catch (error) {
          // This new row never owned a card. Its caller handles startup
          // failure. Only tasks removed from a previous card need restoring.
          moving.delete(row.key)
          if (!moving.size) this.detached.delete(row.chatId)
          errors.push(error)
        }
        if (errors.length) throw combinedError(errors)
        return
      }
      await this.create([row])
    })
  }

  private updateRow(row: TaskRow, terminal = false, allowTerminalCorrection = false, progressOnly = false): Promise<boolean> {
    return withChatMessageOrder(row.chatId, async () => {
      let group = this.byTask.get(row.key)
      if (!group) {
        // A failed tail rebuild may have left no live card. A terminal or
        // input request cannot rely on another progress event to present it.
        // Durable history and disposed cards are never re-created.
        if (this.updateDetached(row) && (terminal || row.status === 'needs_input')) {
          await this.createDetached(row.chatId)
        }
        return true
      }
      if (group.settled.has(row.key) && !allowTerminalCorrection) {
        // A progress callback admitted before finalization must not reopen a
        // completed card; failed terminal settings may still be retried.
        if (terminal) await this.settingsForRow(group, group.rows.get(row.key)!)
        return true
      }
      // 完成后的正文更新可能由 Card Kit 自动重开 streaming。旧的设置缓存
      // 此时不能证明远端仍已关闭，即便补充结果没有改变标题和摘要。
      if (group.settled.size === group.rows.size) group.settingsJson = undefined
      const errors: unknown[] = []
      const split = group.rows.size > 1 && !fitsGroup(group, row)
      const result = split ? null : await this.deps.replaceElementResult(group.cardId, row.elementId, row.element)
      if (result && !result.landed) {
        const previous = group.rows.get(row.key)
        if (progressOnly && !terminal && !row.terminal && !group.pendingSettings && !isCapacity(result)
          && previous?.status === 'running' && row.status === previous.status
          && row.kind === previous.kind && row.summary === previous.summary && row.progressState === previous.progressState) {
          logError('agent: task progress refresh failed', writeError('agent task row update', result))
          return false
        }
        if (!isCapacity(result) || group.rows.size === 1) throw writeError('agent task row update', result)
      }
      if (!result?.landed) {
        // A later result can exhaust the shared card's byte capacity. Move only
        // this row, keeping every other running task attached to its own card.
        group = await this.moveRow(group, row, errors)
      }
      group.rows.set(row.key, row)
      if (terminal) group.settled.add(row.key)
      else group.settled.delete(row.key)
      try { await this.settingsForRow(group, row) }
      catch (error) { errors.push(error) }
      if (errors.length) throw combinedError(errors)
      return true
    })
  }

  closeChat(chatId: string): Promise<void> {
    return withChatMessageOrder(chatId, async () => {
      const pendingSettings = new Map(this.failedSettings)
      const errors: unknown[] = []
      // Shutdown still owes detached rows a card before closing their group.
      try { await this.createDetached(chatId) }
      catch (error) { errors.push(error) }
      const group = this.tails.get(chatId)
      if (group) {
        try { await this.seal(group) }
        catch (error) { errors.push(error) }
      }
      await this.retrySettings(chatId, pendingSettings, errors)
      if (errors.length) throw combinedError(errors)
    })
  }

  private attach(group: CardGroup, row: TaskRow): void {
    const detached = this.detached.get(row.chatId)
    if (detached?.delete(row.key) && detached.size === 0) {
      this.detached.delete(row.chatId)
    }
    group.rows.set(row.key, row)
    this.byTask.set(row.key, group)
    if (row.terminal) group.settled.add(row.key)
    row.attach?.(group.messageId)
  }

  private async create(rows: TaskRow[]): Promise<CardGroup> {
    const row = rows[0]
    if (!row) throw new Error('agent card creation rows MISS')
    let sendFailure: unknown
    const messageId = await this.deps.sendCard(row.chatId, {
      schema: '2.0',
      config: {
        update_multi: true,
        streaming_mode: !rows.every(item => item.terminal),
        summary: { content: cards.delegationCardSummary(rows) },
      },
      body: { elements: rows.map(item => item.element) },
    }, error => { sendFailure = error })
    if (!messageId) throw new CardCreationError(sendFailure)
    let cardId: string
    try { cardId = await this.deps.convertMessageToCard(messageId) }
    catch (error) {
      if (rows.some(item => !item.terminal)) {
        await this.deps.closeUninitializedCard?.(messageId, '⚠️ 任务卡片初始化失败，本卡已停用。')
      }
      throw error
    }
    this.deps.recordCardCreated(cardId, rows.length)
    const group: CardGroup = {
      cardId, messageId, chatId: row.chatId, rows: new Map(), settled: new Set(), sealed: row.dedicated === true,
    }
    for (const item of rows) this.attach(group, item)
    if (!row.dedicated) this.tails.set(row.chatId, group)
    return group
  }

  private detachedRows(chatId: string): Map<string, TaskRow> {
    let rows = this.detached.get(chatId)
    if (!rows) this.detached.set(chatId, rows = new Map())
    return rows
  }

  /** A detached row owns no card; keep its newest state for the rebuild. */
  private updateDetached(row: TaskRow): boolean {
    const rows = this.detached.get(row.chatId)
    if (!rows?.has(row.key)) return false
    rows.set(row.key, row)
    return true
  }

  /** Detached work can span several full cards. Commit each new group as
   * soon as it lands so a later failure leaves only unsent rows pending. */
  private async createDetached(chatId: string): Promise<void> {
    const rows = this.detached.get(chatId)
    if (!rows?.size) return
    while (rows.size) {
      const batch: TaskRow[] = []
      let bytes = 0
      for (const row of rows.values()) {
        bytes += rowBytes(row)
        if (batch.length && (bytes > ROWS_BYTES || batch.length >= CARD_ROW_SOFT_LIMIT)) break
        batch.push(row)
      }
      let group: CardGroup
      for (;;) {
        try { group = await this.create(batch); break }
        catch (error) {
          // Only a definite size rejection permits a smaller, different send.
          if (!(error instanceof CardCreationError) || !error.capacity || batch.length === 1) throw error
          batch.length = Math.ceil(batch.length / 2)
        }
      }
      for (const row of batch) rows.delete(row.key)
      if (rows.size) {
        // The just-confirmed IM body already has this group's summary and
        // streaming state. Do not block subsequent pages on a redundant PATCH.
        this.markSealed(group)
        if (group.settled.size === group.rows.size) await this.release(group)
      }
    }
    this.detached.delete(chatId)
  }

  /** Cut unfinished rows out of a card that must stop being the chat tail.
   * Completed rows stay behind as history; a card left with nothing gets a
   * short marker instead of an empty message. */
  private async detachActive(group: CardGroup, errors: unknown[]): Promise<void> {
    // Seal first so nothing can append while the rows are in flight.
    this.markSealed(group)
    const active = [...group.rows.values()].filter(row => !group.settled.has(row.key))
    if (active.length === 0) {
      try { await this.settings(group) }
      catch (error) { errors.push(error) }
      return
    }
    const detached = this.detachedRows(group.chatId)
    for (const row of active) {
      let failure: CardWriteFailure | undefined
      try {
        if (!await this.deps.deleteElementChecked(group.cardId, row.elementId, detail => { failure = detail })) {
          throw writeError('agent card row detachment', { landed: false, failure })
        }
      } catch (error) {
        // The row keeps living on the old card; never attach it to both.
        errors.push(error)
        continue
      }
      group.rows.delete(row.key)
      group.settled.delete(row.key)
      if (this.byTask.get(row.key) === group) this.byTask.delete(row.key)
      detached.set(row.key, row)
    }
    if (group.rows.size === 0) {
      try {
        const result = await this.deps.addElementResult(group.cardId, cards.backgroundMigratedElement())
        if (!result.landed) throw writeError('agent card migration marker', result)
      } catch (error) { errors.push(error) }
    }
    try { await this.settings(group) }
    catch (error) { errors.push(error) }
  }

  private markSealed(group: CardGroup): void {
    group.sealed = true
    if (this.tails.get(group.chatId) === group) this.tails.delete(group.chatId)
  }

  private async seal(group: CardGroup): Promise<void> {
    this.markSealed(group)
    await this.settings(group)
  }

  private async moveRow(old: CardGroup, row: TaskRow, errors: unknown[]): Promise<CardGroup> {
    // The full card's settings can hit the same capacity ceiling as its body.
    // Free its row before trying to settle it; sealing must not block recovery.
    this.markSealed(old)
    const tail = this.tails.get(row.chatId)
    if (tail) {
      try { await this.seal(tail) }
      catch (error) { errors.push(error) }
    }
    let group: CardGroup
    try { group = await this.create([row]) }
    catch (error) { throw combinedError([...errors, error]) }
    // Ownership transfers as soon as the new row exists. Even a failed
    // deletion must not leave a ghost task holding the old card open.
    old.rows.delete(row.key)
    old.settled.delete(row.key)
    try {
      let failure: CardWriteFailure | undefined
      if (!await this.deps.deleteElementChecked(old.cardId, row.elementId, detail => { failure = detail })) {
        const error = writeError('agent moved task row deletion', { landed: false, failure })
        throw new Error(`${error.message}; the previous card may still show its earlier state`)
      }
    } catch (error) { errors.push(error) }
    try { await this.settings(old) }
    catch (error) { errors.push(error) }
    return group
  }

  private async settingsForRow(group: CardGroup, row: TaskRow): Promise<void> {
    try { await this.settings(group) }
    catch (error) {
      if (!(error instanceof AgentCardWriteError) || !isCapacity(error.result) || group.rows.size === 1) throw error
      // PATCH can be the first operation to discover an oversized card, even
      // after the row's POST/PUT succeeded. Use the same single-row split.
      const errors: unknown[] = []
      const next = await this.moveRow(group, row, errors)
      try { await this.settings(next) }
      catch (error) { errors.push(error) }
      if (errors.length) throw combinedError(errors)
    }
  }

  private async settings(group: CardGroup): Promise<void> {
    try {
      await this.applySettings(group)
      this.failedSettings.delete(group)
    } catch (error) {
      // Keep sealed groups reachable even after their last row moves away or
      // its background owner is released. A new marker records each attempt.
      this.failedSettings.set(group, { error })
      throw error
    }
  }

  private async retrySettings(chatId: string, pending: ReadonlyMap<CardGroup, { error: unknown }>, errors: unknown[]): Promise<void> {
    for (const [group, failure] of pending) {
      // A task update may already have settled or retried this group. Never
      // issue a second retry for that same group in the current batch.
      if (group.chatId !== chatId || this.failedSettings.get(group) !== failure) continue
      try { await this.settings(group) }
      catch (error) { errors.push(error) }
    }
  }

  private async applySettings(group: CardGroup): Promise<void> {
    this.deps.cancelSummary(group.cardId)
    const complete = group.settled.size === group.rows.size
    const settings = {
      config: {
        streaming_mode: !complete,
        summary: {
          content: group.rows.size === 0
            ? '↪ 已迁至末尾新卡'
            : cards.delegationCardSummary([...group.rows.values()]),
        },
      },
    }
    const settingsJson = JSON.stringify(settings)
    if (settingsJson !== group.settingsJson || group.pendingSettings) {
      let failure: CardWriteFailure | undefined
      group.pendingSettings = true
      if (!await this.deps.patchSettingsChecked(group.cardId, settings, detail => { failure = detail })) {
        throw writeError('agent card settings update', { landed: false, failure })
      }
      group.settingsJson = settingsJson
      group.pendingSettings = false
    }
    if (complete && group.sealed) await this.release(group)
  }

  private async release(group: CardGroup): Promise<void> {
    await this.deps.dispose(group.cardId)
    for (const key of group.rows.keys()) {
      if (this.byTask.get(key) === group) this.byTask.delete(key)
    }
  }
}

function runRow(run: AgentRunSnapshot): TaskRow {
  const { cardMessageId: _cardMessageId, presentationErrors: _presentationErrors, promptArtifact: _promptArtifact, ...state } = run
  return {
    key: `run:${run.runId}`, chatId: run.chatId, elementId: cards.agentRunElementId(run.runId),
    dedicated: run.owner?.kind === 'project',
    element: cards.agentRunElement(run), summary: cards.agentRunSummary(run), kind: run.owner?.kind === 'project' ? 'project' : 'delegated', status: run.status,
    terminal: run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled',
    // Steps may arrive alongside a result or input request from another worker.
    // Only omit live progress fields from the confirmed-content comparison.
    progressState: createHash('sha256').update(JSON.stringify({
      ...state,
      workers: state.workers.map(({ steps: _steps, usage: _usage, durationMs: _durationMs, outputArtifact: _outputArtifact, ...worker }) => worker),
    })).digest('hex'),
    attach: messageId => { run.cardMessageId = messageId },
  }
}

function isCapacity(result: CardWriteResult): boolean {
  return isCardCapacityFailure(result.failure?.code, result.failure)
}

function isBackgroundProgress(previous: BgTaskEntry, task: BgTaskEntry): boolean {
  return previous.status === 'running' && task.status === 'running'
    && Object.keys({ ...previous, ...task }).every(key => key === 'steps' || key === 'usage' || key === 'lastToolName'
      || previous[key as keyof BgTaskEntry] === task[key as keyof BgTaskEntry])
}

class AgentCardWriteError extends Error {
  constructor(action: string, readonly result: CardWriteResult) {
    super(`${action} MISS: ${formatFeishuError(result.failure)}`)
  }
}

function writeError(action: string, result: CardWriteResult): Error {
  return new AgentCardWriteError(action, result)
}

function combinedError(errors: unknown[]): unknown {
  return errors.length === 1 ? errors[0] : new AggregateError(errors, errors.map(String).join('; '))
}
