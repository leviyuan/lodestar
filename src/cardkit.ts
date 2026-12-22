import { networkFetch } from './network'
/**
 * Feishu Card Kit v1 wrapper.
 *
 * Endpoints used (base = <OPEN_API_BASE>/cardkit/v1; 飞书缺省 open.feishu.cn,
 * Lark 为 open.larksuite.com，见 feishu-endpoint.ts):
 *   POST   /cards/id_convert                              message_id → card_id
 *   POST   /cards/:card_id/elements                       add element
 *   PUT    /cards/:card_id/elements/:element_id           replace element
 *   DELETE /cards/:card_id/elements/:element_id           remove element
 *   PATCH  /cards/:card_id/settings                       toggle streaming_mode etc.
 *
 * Per-card invariants enforced here:
 *   - `sequence` is monotonically increasing per card_id
 *   - all writes for a card are serialized through a Promise queue
 */

import { createHash, randomUUID } from 'node:crypto'
import { getTenantToken } from './feishu'
import { config } from './config'
import { isFeishuPathId, openApiBaseFor } from './feishu-endpoint'
import { FeishuRequestError, FeishuRecoveryWindow, feishuRetryAfterMs, isTransientFeishuError, readFeishuResponse, withFeishuRetry } from './feishu-retry'
import { log, logError, logDiagnostic } from './log'
import { ELEMENTS, neutralizeMarkdownImagesInCard } from './cards/elements'

const BASE = `${openApiBaseFor(config.feishu.domain)}/cardkit/v1`
const CARDKIT_FETCH_TIMEOUT_MS = 15_000
const MAX_CARD_REQUESTS_PER_SECOND = 10
// A consumed UUID/duplicate after an ambiguous response can arrive while the
// upstream service is still recovering. Keep confirmation in the same queue
// slot, and give the upstream time to recover before confirming the state.
const MUTATION_CONFIRM_DELAY_MS = 5_000
const OPAQUE_REPLACE_RETRY_DELAY_MS = 250

const ID_CONVERT_RETRY_DELAYS_MS = [0, 250, 750, 1500]

interface ElementPlacement {
  type?: 'append' | 'insert_before' | 'insert_after'
  targetElementId?: string
}

// Card Kit limits the complete card to 30 KB. Keep room for the final footer,
// preview and server-side markup. Only conversation cards can replay a write.
const CONVERSATION_PAGE_BYTES = 26_000

interface ConversationPage {
  card: { body: { elements: object[] } }
  /** True only if the owner can rebuild this element on a continuation card. */
  deferOverflow: (elementId: string, reserved: Iterable<string>) => boolean
}

/** Account for the actual outbound JSON, including the initial user panel. Reserve
 * at enqueue time so a burst of tools or a synchronous turn close cannot outrun
 * pagination. Repeated PUTs share a slot; keep its high-water mark until all
 * pending writes settle, then charge only the last confirmed version. */
class PageBudget {
  private readonly slots = new Map<string, { written: number; reserved: number; pending: number }>()
  private readonly deferOverflow: ConversationPage['deferOverflow']
  private total: number
  private forwarding = false

  constructor(page: ConversationPage) {
    this.deferOverflow = page.deferOverflow
    const card = neutralizeMarkdownImagesInCard(page.card)
    this.total = Buffer.byteLength(JSON.stringify(card))
    for (const element of card.body.elements) {
      const id = (element as { element_id?: string }).element_id
      if (!id) continue
      const bytes = Buffer.byteLength(JSON.stringify(element)) + 1 // array separator
      this.slots.set(id, { written: bytes, reserved: bytes, pending: 0 })
    }
  }

  needsPageForFinalElement(element: object): boolean {
    if (this.slots.size <= 1) return false // only the footer has an ID on a blank continuation
    return this.total + Buffer.byteLength(JSON.stringify(neutralizeMarkdownImagesInCard(element))) + 1 > CONVERSATION_PAGE_BYTES
  }

  reserve(id: string | undefined, element: object, replayable: boolean) {
    const bytes = Buffer.byteLength(JSON.stringify(element)) + 1
    const existing = id ? this.slots.get(id) : undefined
    const slot = existing ?? { written: 0, reserved: 0, pending: 0 }
    const growth = Math.max(0, bytes - slot.reserved)
    // Don't let a small, later tool jump ahead of one already moving to the
    // next page. Existing placeholders can still finish on their own page.
    const full = growth > 0 && this.total + growth > CONVERSATION_PAGE_BYTES
    if (id && replayable && (full || (this.forwarding && !existing)) && this.deferOverflow(id, this.slots.keys())) {
      this.forwarding = true
      return false
    }
    if (id) this.slots.set(id, slot)
    this.total += growth
    slot.reserved += growth
    slot.pending++
    return (landed: boolean, landedBytes = bytes) => {
      if (landed) slot.written = landedBytes
      if (--slot.pending > 0) return
      this.total += slot.written - slot.reserved
      slot.reserved = slot.written
      if (id && !slot.written) this.slots.delete(id)
    }
  }

  remove(id: string): void {
    const slot = this.slots.get(id)
    if (!slot) return
    slot.written = 0
    if (slot.pending) return
    this.total -= slot.reserved
    this.slots.delete(id)
  }
}

interface CardState {
  cardId: string
  /** The same remote entity keeps its sequence and rate limit across a local re-registration. */
  transport: { sequence: number; rateLimit: CardKitRateLimit }
  queue: Promise<void>
  page?: PageBudget
  /** Live count of elements on the card. Initialised by
   * `recordCardCreated` from the initial body, then incremented in addElement's success branch and
   * decremented in deleteElement's. Used by session to pre-empt the
   * Card Kit component-count ceiling (300305, sometimes nested in 300315)
   * — once
   * the count climbs into the danger zone, session rotates a new card
   * mid-turn before the next addElement would 400. Approximate (a failed
   * addElement won't bump it, so the count tracks "elements Feishu
   * believes exist" not "elements we tried to create"). */
  elementCount: number
  /** Hashes of successfully written body elements, without card-local IDs.
   * Used to recognize an unchanged rejected payload across replacement cards.
   * Footer timing/status changes do not count as content progress. */
  contentFingerprints: Map<string, string>
  /** 最新内容未落地或已经删除的元素，按卡隔离。后续更新可以重建失败的
   * add 或重试失败的 PUT；显式删除的元素不会被迟到的更新复活。 */
  deadElements: Set<string>
  /** Missing adds retain their original placement so a later tool/result
   * update can create the latest element. Failed PUTs still have a remote
   * element and may be retried; deleted elements must remain unwritable. */
  failedAdds: Map<string, ElementPlacement>
  /** POSTs whose outcome is unknown after a transport/server error. Only
   * these IDs may reconcile a duplicate response with an authoritative PUT. */
  uncertainAdds: Set<string>
  /** Successfully accounted POSTs, so reconciliation cannot double-count an
   * element that was already confirmed before a later ambiguous add. */
  confirmedAdds: Set<string>
  failedReplacements: Set<string>
  /** Synchronous enqueue gate set by dispose before draining the queue. */
  closing?: boolean
  /** Card-level write-failure callback, set by recordCardCreated. Invoked
   * by any cardkit write op that fails even after the streaming-closed
   * reopen+retry; the session uses it to rotate onto a fresh card (see
   * Session.onCardWriteFailure). Not fired for deletes (a failed delete is
   * harmless — it doesn't block new content). */
  onFailure?: (code?: number, failure?: CardWriteFailure) => void
}

export interface CardWriteFailure {
  cardId: string
  operation: string
  elementId?: string
  targetElementId?: string
  code?: number
  httpStatus?: number
  logId?: string
  message: string
  /** Original upstream message, before adding HTTP/request diagnostics. */
  apiMessage?: string
  /** Attempted body content, including the rejected element, independent of
   * card IDs, element renumbering and footer timers. Capacity failures only. */
  capacityFingerprint?: string
  /** Optional plain-text summary included in the merged failure alert when
   * card recovery could not land a terminal element. */
  fallbackText?: string
}

export interface ReplaceElementOptions {
  notifyCardFailure?: boolean
  compactElement?: object | (() => object)
  reinsertPlacement?: ElementPlacement | (() => ElementPlacement)
  allowDeleteReinsert?: boolean
  fallbackText?: string | (() => string)
}

export interface CardWriteResult {
  landed: boolean
  failure?: CardWriteFailure
}

interface CardKitRequestError extends Error {
  code?: number
  httpStatus?: number
  logId?: string
  apiMessage?: string
}

/** 整卡容量包括组件数量（300305）和体积（200860）。300315 是通用插入
 * 错误，只在内层明确报告整卡容量超限时换卡；ID、布局等校验错误不换卡。 */
export function isCardCapacityFailure(
  code?: number,
  failure?: Pick<CardWriteFailure, 'message'>,
): boolean {
  if (code === 300305 || code === 200860) return true
  if (code !== 300315 && code !== 300121) return false
  const message = failure?.message ?? ''
  return /(?:code\s*[:=]\s*(?:300305|200860)\b|number of card components[^\n.]{0,60}exceed|\bcard over max size\b)/i.test(message)
}

/** Remote target element is gone (direct 300313 or 300121 carrying missing-element diagnostics). */
export function isMissingElementFailure(
  code?: number,
  failure?: Pick<CardWriteFailure, 'message' | 'apiMessage'>,
): boolean {
  if (code === 300313) return true
  if (code !== 300121) return false
  const combined = `${failure?.apiMessage ?? ''}\n${failure?.message ?? ''}`
  return /(?:code\s*[:=]\s*300313\b|\belement(?:_id)?\b[^\n.]{0,40}\b(?:does not exist|not exist|not found|missing)\b|\bcan'?t find element\b)/i.test(combined)
}

/** Feishu's generic 300121 ("Failed to replace element" / "Failed to replace component")
 * carries no inner subcode or specific validation message and often fires on rapid
 * POST -> PUT transitions right after element insertion. Specific diagnostics
 * (capacity, missing element, 300301/length/schema validation, corruption) return false. */
export function isOpaqueReplaceFailure(
  code?: number,
  failure?: Pick<CardWriteFailure, 'message' | 'apiMessage'>,
): boolean {
  if (code !== 300121) return false
  if (isCardCapacityFailure(code, failure) || isMissingElementFailure(code, failure)) return false
  const extracted = failure?.apiMessage?.trim()
    ?? /\bmessage=(.*?)(?:\s+log_id=\S+)?$/i.exec(failure?.message ?? '')?.[1]?.trim()
    ?? failure?.message?.trim()
    ?? ''
  if (!extracted || extracted === 'MISS') return true
  return /^(?:failed to replace (?:element|component)s?|替换(?:元素|组件)失败)[.!]?$/i.test(extracted)
}

export function isDuplicateElementFailure(
  code?: number,
  failure?: Pick<CardWriteFailure, 'message'>,
): boolean {
  // The insert endpoint also returns 300301 directly. The code alone is
  // ambiguous: it can describe an invalid element_id rather than a duplicate.
  if (code !== 300315 && code !== 300301) return false
  return /\bduplicate\s+(?:element[\s_]*)?id\b/i
    .test(failure?.message ?? '')
}

const cards = new Map<string, CardState>()

interface SummaryState {
  latest: string
  lastSent: string
  timer: ReturnType<typeof setTimeout> | null
  inFlight: boolean
}
const summaryStates = new Map<string, SummaryState>()
const SUMMARY_FLUSH_MS = 1500

function state(cardId: string): CardState {
  const current = cards.get(cardId)
  if (!current) throw new Error(`cardkit card is not registered: ${cardId}`)
  return current
}

/** Closed or unregistered cards cannot accept writes. Ownership comes from
 * the live registry, so evicting old history can never resurrect a card. */
export function isDisposed(cardId: string): boolean {
  return !cards.has(cardId)
}

/** Register immediately after sendCard + id_convert. Conversation cards pass
 * their initial JSON for size accounting; other cards only track the count. */
export function recordCardCreated(
  cardId: string,
  initial: number | ConversationPage,
  onFailure?: (code?: number, failure?: CardWriteFailure) => void,
): void {
  const previous = cards.get(cardId)
  cancelSummary(cardId)
  cards.set(cardId, {
    cardId,
    transport: previous?.transport ?? { sequence: 0, rateLimit: new CardKitRateLimit() },
    queue: previous?.queue ?? Promise.resolve(),
    elementCount: typeof initial === 'number' ? initial : initial.card.body.elements.length,
    page: typeof initial === 'number' ? undefined : new PageBudget(initial),
    contentFingerprints: new Map(),
    deadElements: new Set(),
    failedAdds: new Map(),
    uncertainAdds: new Set(),
    confirmedAdds: new Set(),
    failedReplacements: new Set(),
    onFailure,
    closing: false,
  })
}

/** Read the live element count maintained by addElement/deleteElement.
 * Returns 0 if the card has no state yet (which is also the right answer
 * for "this card has no elements that we know about"). */
export function getElementCount(cardId: string): number {
  return cards.get(cardId)?.elementCount ?? 0
}

/** A turn can end without a block-stop event. Check its buffered final
 * paragraph before close takes a fixed card ID for the terminal transaction. */
export function needsPageForFinalElement(cardId: string, element: object): boolean {
  const s = cards.get(cardId)
  return !s?.closing && !!s?.page?.needsPageForFinalElement(element)
}

/** Body elements whose latest content actually landed. Session uses these
 * IDs to distinguish completed output left on an old page from live content
 * that is rebuilt on every replacement. */
export function getWrittenContentElementIds(cardId: string): string[] {
  const s = cards.get(cardId)
  return s ? [...s.contentFingerprints.keys()].filter(id => !s.deadElements.has(id)) : []
}

/** 最新版本未写入或元素已删除；换卡时据此保留尚未显示的内容。 */
export function isDeadElement(cardId: string, elementId: string): boolean {
  return cards.get(cardId)?.deadElements.has(elementId) ?? false
}

/** True if this element's initial POST was confirmed on the card. */
export function wasConfirmedAdded(cardId: string, elementId: string): boolean {
  return cards.get(cardId)?.confirmedAdds.has(elementId) ?? false
}

/** A duplicate-id add may mean the element landed but the acknowledgement
 * was lost/raced. Allow one checked PUT reconciliation against that id. */
export function clearDeadElementForReconcile(cardId: string, elementId: string): void {
  const s = cards.get(cardId)
  s?.deadElements.delete(elementId)
  s?.failedAdds.delete(elementId)
  s?.failedReplacements.delete(elementId)
}

/** One queued write, including retries, any TTL reopen and a possible POST
 * reconciliation. The transport is shared by all writes to one card. */
class CardWriteWindow extends FeishuRecoveryWindow {
  reconcilingAdd = false
  insertionTarget?: string

  constructor(readonly card: CardState) { super() }

  nextSeq(): number { return ++this.card.transport.sequence }
}

export class CardKitRateLimit {
  private readonly starts: number[] = []

  /** Serialization alone doesn't enforce Feishu's rolling 10 requests/s
   * limit. Count each physical request after token acquisition, allowing a
   * short burst without delaying light traffic or writes to other cards. */
  async waitForSlot(recovery: FeishuRecoveryWindow): Promise<void> {
    const { starts } = this
    while (starts.length >= MAX_CARD_REQUESTS_PER_SECOND) {
      const delay = starts[0]! + 1000 - Date.now()
      if (delay <= 0 || delay > 1000) { // elapsed or wall clock moved backwards
        starts.shift()
        break
      }
      await sleep(recovery.timeoutMs(delay))
    }
    recovery.timeoutMs(CARDKIT_FETCH_TIMEOUT_MS)
    starts.push(Date.now())
  }
}

function markElementDead(s: CardState, elementId: string): void {
  s.deadElements.add(elementId)
}

function contentFingerprint(element: object): string {
  return createHash('sha256').update(JSON.stringify(element, (key, value) =>
    key === 'element_id' ? undefined : value,
  )).digest('hex')
}

function attemptedContentFingerprint(s: CardState, elementId?: string, fingerprint?: string): string {
  const contents = [...s.contentFingerprints]
    .filter(([id]) => id !== elementId)
    .map(([, hash]) => hash)
  if (fingerprint && elementId !== ELEMENTS.footer) contents.push(fingerprint)
  return createHash('sha256').update(contents.sort().join('\n')).digest('hex')
}

async function call(method: string, path: string, body: object, recovery: FeishuRecoveryWindow, onAttemptFailure?: (error: unknown) => void): Promise<any> {
  // Mutations carry a sequence; id_convert is a lookup and has no UUID field.
  // Freeze the whole mutation before retrying: a lost acknowledgement must
  // resend the same UUID, sequence and content for Feishu's idempotency check.
  // A TTL reopen invokes call again, so that new operation gets a fresh UUID.
  const payload = body ? JSON.stringify({
    ...body,
    ...('sequence' in body ? { uuid: randomUUID() } : {}),
  }) : undefined
  const label = `cardkit ${method} ${path}`
  return withFeishuRetry(label, async () => {
    const token = await getTenantToken(recovery)
    if (recovery instanceof CardWriteWindow) await recovery.card.transport.rateLimit.waitForSlot(recovery)
    const signal = AbortSignal.timeout(recovery.timeoutMs(CARDKIT_FETCH_TIMEOUT_MS))
    let res: Response | undefined
    try {
      res = await networkFetch(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(payload !== undefined ? { body: payload } : {}),
        signal,
      })
      return (await readFeishuResponse(res, label))?.data
    } catch (error) {
      // node-fetch turns deadline expiry into AbortError, including body reads.
      // Restore the owned timeout reason; arbitrary cancellation is not retried.
      if (signal.aborted && signal.reason?.name === 'TimeoutError') error = signal.reason
      if (res && error instanceof FeishuRequestError) Object.assign(error, { httpStatus: res.status })
      onAttemptFailure?.(error)
      throw error
    }
  }, { api: 'cardkit', recovery })
}

function isUuidConsumedFailure(error: unknown): boolean {
  return error instanceof FeishuRequestError && (error.code === 200770 || error.code === '200770')
}

function isAmbiguousMutationFailure(error: unknown): boolean {
  // A consumed UUID rejects this attempt; it says nothing about whether the
  // previous attempt actually applied the content.
  if (isUuidConsumedFailure(error)) return false
  if (error instanceof FeishuRequestError) {
    // Rate limits and interaction-in-progress rejections did not commit it. A
    // malformed 2xx acknowledgement, however, cannot prove it was rejected.
    if (error.status === 429 || error.code === 99991400 || error.code === 230020 || error.code === 200810) return false
    if (error.status !== undefined && error.status >= 200 && error.status < 300 && error.code === undefined) return true
  }
  return isTransientFeishuError(error, { api: 'cardkit' })
}

/** PUT and settings PATCH assign an absolute state. After an ambiguous attempt
 * followed by a consumed UUID, confirm with a new identity inside the same
 * queue slot and recovery deadline. Each identity needs its own evidence of an
 * uncertain response; a consumed UUID alone never authorizes a new write. */
async function callStateMutation(method: 'PUT' | 'PATCH', path: string, body: object, recovery: CardWriteWindow): Promise<void> {
  let confirming = false
  for (;;) {
    let uncertain = false
    try {
      await call(method, path, { ...body, sequence: recovery.nextSeq() }, recovery, error => {
        if (isAmbiguousMutationFailure(error)) uncertain = true
      })
      if (confirming) log('cardkit uncertain write confirmed')
      return
    } catch (error) {
      if (!uncertain || !isUuidConsumedFailure(error)) throw error
      if (!await recovery.waitForRetry(`cardkit confirm ${method} ${path}`, error, MUTATION_CONFIRM_DELAY_MS)) throw error
      confirming = true
    }
  }
}

/** The live plan and task board can still be queued when subsequent elements
 * choose their anchor. If its insertion failed, use the next live panel or
 * the footer. A failed PUT leaves its original anchor in place. */
function insertionTarget(s: CardState, opts: ElementPlacement): string | undefined {
  const target = opts.targetElementId
  if (opts.type !== 'insert_before' || (target !== ELEMENTS.planLive && target !== ELEMENTS.taskBoardLive)
    || !s.deadElements.has(target) || (s.failedReplacements.has(target) && !s.failedAdds.has(target))) return target
  return target === ELEMENTS.planLive && s.confirmedAdds.has(ELEMENTS.taskBoardLive)
    ? ELEMENTS.taskBoardLive : ELEMENTS.footer
}

/** A failed POST may already exist remotely. Retry keeps its UUID; only an
 * observed ambiguous attempt followed by Duplicate ID or a consumed UUID
 * authorizes a PUT. Consumed UUID evidence is local to this request; an
 * unsolicited duplicate remains a real validation failure. */
async function insertOrReconcile(elementId: string | undefined, element: object, opts: ElementPlacement, recovery: CardWriteWindow): Promise<void> {
  const s = recovery.card
  const { cardId } = s
  const target = insertionTarget(s, opts)
  recovery.insertionTarget = target
  let uncertain = false
  try {
    await call('POST', `/cards/${cardId}/elements`, {
      type: opts.type ?? 'append',
      ...(target ? { target_element_id: target } : {}),
      elements: JSON.stringify([element]),
      sequence: recovery.nextSeq(),
    }, recovery, error => {
      if (isAmbiguousMutationFailure(error)) {
        uncertain = true
        if (elementId) s.uncertainAdds.add(elementId)
      }
    })
  } catch (error) {
    const failure = error as CardKitRequestError
    const duplicate = elementId && s.uncertainAdds.has(elementId) && isDuplicateElementFailure(failure?.code, failure)
    if (!elementId || !(duplicate || (uncertain && isUuidConsumedFailure(error)))) throw error
    if (!await recovery.waitForRetry(`cardkit reconcile uncertain add ${cardId} element=${elementId}`, error, MUTATION_CONFIRM_DELAY_MS)) throw error
    recovery.reconcilingAdd = true
  }
}

async function addElementMutation(element: object, opts: ElementPlacement, recovery: CardWriteWindow): Promise<void> {
  const s = recovery.card
  const elementId = (element as { element_id?: string }).element_id
  // A TTL error on the confirmation PUT must resume that PUT after reopening.
  // Replaying the original POST with a new UUID could duplicate the insert.
  if (!recovery.reconcilingAdd) await insertOrReconcile(elementId, element, opts, recovery)
  if (recovery.reconcilingAdd) {
    await callStateMutation('PUT', `/cards/${s.cardId}/elements/${elementId}`, {
      element: JSON.stringify(element),
    }, recovery)
    log('cardkit uncertain insertion reconciled')
  }
  if (!elementId || !s.confirmedAdds.has(elementId)) s.elementCount++
  if (elementId) {
    s.confirmedAdds.add(elementId)
    s.uncertainAdds.delete(elementId)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isStreamingClosed(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false
  const code = (e as any).code
  // 300309 "streaming mode is closed" — TTL already fired before our write.
  // 200850 "card streaming timeout"   — TTL fired exactly during our write.
  // Both mean the streaming session is gone and a reopen will unstick the card.
  // Element insertion also documents 200510 for "Card streaming timeout".
  return code === 300309 || code === 200850
    || (code === 200510 && e instanceof FeishuRequestError && /\bcard streaming timeout\b/i.test(e.apiMessage))
}

/** Reopen streaming_mode on a card that Feishu auto-closed after its
 * 10-minute streaming TTL (no keepalive, no idle reset — the timer
 * starts when streaming is opened and fires regardless of activity).
 * Called from inside the per-card queue's catch path, so it allocates
 * its own sequence and runs inline without re-enqueueing. */
async function reopenStreaming(cardId: string, recovery: CardWriteWindow): Promise<void> {
  await callStateMutation('PATCH', `/cards/${cardId}/settings`, {
    settings: JSON.stringify({ config: { streaming_mode: true } }),
  }, recovery)
}

/** Run `op` inside the per-card queue. On a streaming timeout, reopen
 * streaming inline and retry `op` exactly once.
 * Each call first exhausts its bounded, idempotent transport retries.
 * Other failures, including failed reopens, are logged and reported through
 * callbacks, matching the fire-and-forget contract at the call sites. */
async function withReopenOnStreamingClosed(
  s: CardState,
  label: string,
  op: (recovery: CardWriteWindow) => Promise<void>,
  onFailure?: (failure: CardWriteFailure) => void,
  silent: boolean | 'non-capacity' = false,
  meta: Pick<CardWriteFailure, 'elementId' | 'targetElementId'> & {
    contentFingerprint?: string
    op?: 'add_element' | 'replace_element' | 'delete_element' | 'patch_settings'
    fallbackText?: string | (() => string)
  } = {},
): Promise<void> {
  const { cardId } = s
  const recovery = new CardWriteWindow(s)
  // 失败统一出口:card-level handler 先(它同步快照当前段/tool 后再异步
  // 换卡),per-call onFailure 后(addElement 的 deadElements.add + session
  // 段游标 reset)。顺序要紧 —— 换卡的同步快照必须在 reset 把
  // currentAssistant* 清空之前跑。silent(deleteElement)跳过 card-level:
  // 删不掉一个元素不影响新内容,不值得为它换卡。
  const fail = async (error: unknown): Promise<void> => {
    const requestError = typeof error === 'object' && error !== null
      ? error as CardKitRequestError
      : null
    const failure: CardWriteFailure = {
      cardId,
      operation: label,
      elementId: meta.elementId,
      targetElementId: recovery.insertionTarget ?? meta.targetElementId,
      code: requestError?.code,
      httpStatus: requestError?.httpStatus,
      logId: requestError?.logId,
      message: error instanceof Error ? error.message : String(error),
      apiMessage: requestError?.apiMessage,
    }
    if (meta.fallbackText !== undefined) {
      try {
        const text = typeof meta.fallbackText === 'function' ? meta.fallbackText() : meta.fallbackText
        if (text.trim()) failure.fallbackText = text
      } catch {}
    }
    if (isCardCapacityFailure(failure.code, failure)) {
      failure.capacityFingerprint = attemptedContentFingerprint(
        s, meta.elementId, meta.contentFingerprint,
      )
    }
    // Capacity is immediately handed to the existing pagination mechanism.
    // Other final errors stay in logs until the recovery window expires.
    if (!isCardCapacityFailure(failure.code, failure)
      && !(error instanceof Error && error.name === 'AbortError')) await recovery.waitUntilDeadline()
    try {
      if (!silent || (silent === 'non-capacity' && isCardCapacityFailure(failure.code, failure))) {
        s.onFailure?.(failure.code, failure)
      }
    } catch (error) {
      logError('cardkit failure callback failed', error)
    }
    try {
      onFailure?.(failure)
    } catch (error) {
      logError('cardkit write failure callback failed', error)
    }
  }
  try {
    await op(recovery)
    return
  } catch (e) {
    if (!isStreamingClosed(e)) {
      logError('cardkit write failed', e, meta.op ? { op: meta.op } : undefined)
      await fail(e)
      return
    }
    log('cardkit streaming reopening')
  }
  try {
    await reopenStreaming(cardId, recovery)
  } catch (re) {
    logError('cardkit streaming reopen failed', re)
    await fail(re)
    return
  }
  try {
    await op(recovery)
  } catch (e2) {
    logError('cardkit write failed after reopen', e2, meta.op ? { op: meta.op } : undefined)
    await fail(e2)
  }
}

function isIdConvertEmptyResult(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as any).code === 200740
}

interface IdConvertOptions {
  retryDelaysMs?: number[]
}

/** Convert a sent interactive message into a card entity. */
export async function convertMessageToCard(
  messageId: string,
  opts: IdConvertOptions = {},
): Promise<string> {
  if (!isFeishuPathId(messageId)) throw new Error('cardkit POST /cards/id_convert: missing message_id or invalid format')
  const recovery = new FeishuRecoveryWindow()
  const delays = opts.retryDelaysMs?.length ? opts.retryDelaysMs : ID_CONVERT_RETRY_DELAYS_MS
  const initial = delays[0] ?? 0
  if (initial > 0) await sleep(Math.min(initial, recovery.remainingMs()))
  for (let i = 1; ; i++) {
    try {
      const data = await call('POST', '/cards/id_convert', { message_id: messageId }, recovery)
      if (!isFeishuPathId(data?.card_id)) {
        throw new Error(`cardkit POST /cards/id_convert: missing card_id`)
      }
      return data.card_id
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') throw e
      if (!isIdConvertEmptyResult(e)) {
        await recovery.waitUntilDeadline()
        throw e
      }
      if (i >= delays.length) {
        // The message may take longer than the initial indexing probes to
        // appear. Continue the same read under the original recovery window.
        if (!await recovery.waitForRetry(`cardkit id_convert ${messageId}`, e)) throw e
        continue
      }
      const delay = Math.max(delays[i] ?? 0, feishuRetryAfterMs(e))
      logDiagnostic('cardkit lookup retry', { attempt: i + 1, retryInMs: delay })
      if (delay >= recovery.remainingMs()) {
        await recovery.waitUntilDeadline()
        throw e
      }
      const retryAt = Date.now() + delay
      while (Date.now() < retryAt) await sleep(retryAt - Date.now())
      if (!recovery.remainingMs()) throw e
    }
  }
}

/** Wait for all currently queued writes for a card. */
export async function flush(cardId: string): Promise<void> {
  const s = cards.get(cardId)
  if (!s) return
  await s.queue
}

/** Add a new element to the card body or relative to a sibling.
 *
 * `onFailure` fires asynchronously (after promise queue settles) if the
 * element was NOT confirmed after transport retries and any TTL reopen.
 * Use it to invalidate
 * any daemon-side reference to the element you tried to add (e.g. a segment
 * id), so subsequent writes don't keep PUTting content to a phantom element
 * that Feishu will silently reject. Optional running placeholders only notify
 * on capacity errors, preserving automatic pagination. Failed-add state and the
 * per-call callback still run so actual results can recreate missing elements. */
export function addElement(
  cardId: string,
  element: object,
  opts: ElementPlacement = {},
  onFailure?: (code?: number, failure?: CardWriteFailure) => void,
  notifyCardFailure: 'all' | 'capacity' = 'all',
): Promise<void> {
  if (isDisposed(cardId)) return Promise.resolve()
  const s = state(cardId)
  if (s.closing) return Promise.resolve()
  const safeElement = neutralizeMarkdownImagesInCard(element)
  const elementId = (safeElement as { element_id?: string }).element_id
  const missing = () => {
    if (!elementId) return
    markElementDead(s, elementId)
    s.failedAdds.set(elementId, opts)
  }
  const settle = s.page?.reserve(elementId, safeElement, true)
  if (settle === false) {
    // Keep the original queue position for migration and later tool results.
    // No HTTP request was made, so do not consume a sequence or report an API error.
    s.queue = s.queue.then(missing)
    return s.queue
  }
  const fingerprint = contentFingerprint(safeElement)
  s.queue = s.queue.then(() => withReopenOnStreamingClosed(
    s,
    `addElement`,
    async recovery => {
      await addElementMutation(safeElement, opts, recovery)
      settle?.(true)
      // The mutation confirms the POST or reconciliation before recording
      // either the element count or its latest content.
      if (elementId !== ELEMENTS.footer) s.contentFingerprints.set(elementId ?? `#${s.transport.sequence}`, fingerprint)
      if (elementId) {
        s.deadElements.delete(elementId)
        s.failedAdds.delete(elementId)
        s.failedReplacements.delete(elementId)
      }
    },
    (failure) => {
      // Retain the missing add's placement. A later tool result must create
      // its latest content rather than PUT a phantom ID or be discarded.
      settle?.(false)
      missing()
      onFailure?.(failure.code, failure)
    },
    notifyCardFailure === 'capacity' ? 'non-capacity' : false,
    { elementId, targetElementId: opts.targetElementId, contentFingerprint: fingerprint, op: 'add_element' },
  ))
  return s.queue
}

/** Replace an entire element (used to swap a tool placeholder with its result). */
export function replaceElement(
  cardId: string,
  elementId: string,
  element: object,
  onFailure?: (code?: number, failure?: CardWriteFailure) => void,
  notifyOrOpts: boolean | ReplaceElementOptions = true,
): Promise<void> {
  if (isDisposed(cardId)) return Promise.resolve()
  const s = state(cardId)
  if (s.closing) return Promise.resolve()
  const opts: ReplaceElementOptions = typeof notifyOrOpts === 'boolean'
    ? { notifyCardFailure: notifyOrOpts }
    : notifyOrOpts
  const notifyCardFailure = opts.notifyCardFailure !== false
  const safeElement = neutralizeMarkdownImagesInCard(element)
  const safeElementJson = JSON.stringify(safeElement)
  const bypassInlineRecovery = (err: unknown): boolean => {
    const reqErr = err as CardKitRequestError
    return isStreamingClosed(err)
      || typeof reqErr?.code !== 'number'
      || isCardCapacityFailure(reqErr?.code, reqErr)
      || (err instanceof Error && err.name === 'AbortError')
  }
  const resolveCompact = (): object | null => {
    if (!opts.compactElement) return null
    const raw = typeof opts.compactElement === 'function' ? opts.compactElement() : opts.compactElement
    const compact = neutralizeMarkdownImagesInCard(raw)
    return JSON.stringify(compact) === safeElementJson ? null : compact
  }
  const resolvePlacement = (): ElementPlacement | undefined => {
    if (!opts.reinsertPlacement) return undefined
    return typeof opts.reinsertPlacement === 'function' ? opts.reinsertPlacement() : opts.reinsertPlacement
  }
  const rejected = () => {
    markElementDead(s, elementId)
    s.failedReplacements.add(elementId)
  }
  const settle = s.page?.reserve(elementId, safeElement, notifyCardFailure)
  if (settle === false) {
    s.queue = s.queue.then(rejected)
    return s.queue
  }
  const fingerprint = contentFingerprint(safeElement)
  s.queue = s.queue.then(() => withReopenOnStreamingClosed(
    s,
    `replaceElement ${elementId}`,
    async recovery => {
      const missing = s.failedAdds.get(elementId)
      if (s.deadElements.has(elementId) && !missing && !s.failedReplacements.has(elementId)) {
        settle?.(false)
        return
      }
      let landedElement = safeElement
      if (missing) {
        try {
          await addElementMutation(safeElement, missing, recovery)
        } catch (err) {
          if (bypassInlineRecovery(err)) throw err
          const safeCompact = resolveCompact()
          if (!safeCompact) throw err
          try {
            await addElementMutation(safeCompact, missing, recovery)
            landedElement = safeCompact
            const reqErr = err as CardKitRequestError
            logDiagnostic('cardkit replace recovered', {
              op: 'replace_element',
              ...(typeof reqErr?.code === 'number' ? { code: reqErr.code } : {}),
            })
          } catch (e2) {
            if (bypassInlineRecovery(e2)) throw e2
            throw err
          }
        }
      } else {
        try {
          await callStateMutation('PUT', `/cards/${cardId}/elements/${elementId}`, {
            element: safeElementJson,
          }, recovery)
        } catch (err) {
          if (bypassInlineRecovery(err)) throw err
          let activeErr: unknown = err
          let reqErr = activeErr as CardKitRequestError
          let recovered = false
          if (isOpaqueReplaceFailure(reqErr?.code, reqErr)
            && recovery.remainingMs() > OPAQUE_REPLACE_RETRY_DELAY_MS) {
            await sleep(OPAQUE_REPLACE_RETRY_DELAY_MS)
            if (isDisposed(cardId) || s.closing
              || (s.deadElements.has(elementId) && !s.failedAdds.has(elementId) && !s.failedReplacements.has(elementId))) {
              settle?.(false)
              return
            }
            try {
              await callStateMutation('PUT', `/cards/${cardId}/elements/${elementId}`, {
                element: safeElementJson,
              }, recovery)
              landedElement = safeElement
              recovered = true
            } catch (retryErr) {
              if (bypassInlineRecovery(retryErr)) throw retryErr
              activeErr = retryErr
              reqErr = retryErr as CardKitRequestError
            }
          }
          if (!recovered) {
            let compactResolved = false
            let cachedCompact: object | null = null
            const getCompact = (): object | null => {
              if (!compactResolved) {
                compactResolved = true
                cachedCompact = resolveCompact()
              }
              return cachedCompact
            }
            const reinsert = async (placement: ElementPlacement, allowFull: boolean): Promise<boolean> => {
              if (s.confirmedAdds.delete(elementId)) {
                s.elementCount = Math.max(0, s.elementCount - 1)
              }
              s.failedAdds.set(elementId, placement)
              if (allowFull) {
                try {
                  await addElementMutation(safeElement, placement, recovery)
                  landedElement = safeElement
                  return true
                } catch (addErr) {
                  if (bypassInlineRecovery(addErr)) throw addErr
                }
              }
              const safeCompact = getCompact()
              if (!safeCompact) return false
              try {
                await addElementMutation(safeCompact, placement, recovery)
                landedElement = safeCompact
                return true
              } catch (e2) {
                if (bypassInlineRecovery(e2)) throw e2
                return false
              }
            }
            if (isMissingElementFailure(reqErr?.code, reqErr)) {
              const placement = resolvePlacement()
              if (placement) recovered = await reinsert(placement, true)
            } else {
              const safeCompact = getCompact()
              if (safeCompact) {
                try {
                  await callStateMutation('PUT', `/cards/${cardId}/elements/${elementId}`, {
                    element: JSON.stringify(safeCompact),
                  }, recovery)
                  landedElement = safeCompact
                  recovered = true
                } catch (compactPutErr) {
                  if (bypassInlineRecovery(compactPutErr)) throw compactPutErr
                  activeErr = compactPutErr
                  reqErr = compactPutErr as CardKitRequestError
                  if (isMissingElementFailure(reqErr?.code, reqErr)) {
                    const placement = resolvePlacement()
                    if (placement) recovered = await reinsert(placement, false)
                  }
                }
              }
              if (!recovered && (opts.allowDeleteReinsert || isOpaqueReplaceFailure(reqErr?.code, reqErr))) {
                const placement = resolvePlacement()
                if (placement) {
                  let deletedOrMissing = false
                  try {
                    await call('DELETE', `/cards/${cardId}/elements/${elementId}`, { sequence: recovery.nextSeq() }, recovery)
                    deletedOrMissing = true
                  } catch (delErr) {
                    if (isStreamingClosed(delErr)) throw delErr
                    if (isMissingElementFailure((delErr as CardKitRequestError)?.code, delErr as CardKitRequestError)) {
                      deletedOrMissing = true
                    }
                  }
                  if (deletedOrMissing) {
                    recovered = await reinsert(placement, true)
                  }
                }
              }
            }
          }
          if (!recovered) throw activeErr
          logDiagnostic('cardkit replace recovered', {
            op: 'replace_element',
            ...(typeof reqErr?.code === 'number' ? { code: reqErr.code } : {}),
          })
        }
      }
      settle?.(true, Buffer.byteLength(JSON.stringify(landedElement)) + 1)
      s.deadElements.delete(elementId)
      s.failedAdds.delete(elementId)
      s.uncertainAdds.delete(elementId)
      s.failedReplacements.delete(elementId)
      if (elementId !== ELEMENTS.footer) s.contentFingerprints.set(elementId, contentFingerprint(landedElement))
    },
    failure => {
      // 工具已完成不代表结果已写入。标记失败的更新，避免换卡时把最新结果
      // 留在旧卡。公式增强等局部事务自行处理失败，保留原始元素可写。
      settle?.(false)
      if (notifyCardFailure) rejected()
      onFailure?.(failure.code, failure)
    },
    !notifyCardFailure,
    { elementId, contentFingerprint: fingerprint, op: 'replace_element', fallbackText: opts.fallbackText },
  ))
  return s.queue
}

/** Checked variants for callers that must know whether the write actually
 *  landed (math render: only mark a segment "rendered" when every write
 *  succeeded — a false marker would swallow the formula entirely, review #4).
 *  Resolves false on: card disposed, element deleted, or the
 *  API call failing after retries. Never throws. */
export async function replaceElementChecked(
  cardId: string,
  elementId: string,
  element: object,
  opts: ReplaceElementOptions & { onFailure?: (failure: CardWriteFailure) => void } = {},
): Promise<boolean> {
  if (isDisposed(cardId)) return false
  const s = state(cardId)
  if (s.closing) return false
  let failed = false
  const { onFailure, ...replaceOpts } = opts
  await replaceElement(
    cardId,
    elementId,
    element,
    (_code, failure) => { failed = true; if (failure) onFailure?.(failure) },
    replaceOpts,
  )
  return !failed && !s.deadElements.has(elementId)
}

/** Preserve failure classification for callers that rotate only on capacity. */
export async function replaceElementResult(cardId: string, elementId: string, element: object): Promise<CardWriteResult> {
  if (isDisposed(cardId)) return { landed: false }
  const s = state(cardId)
  if (s.closing) return { landed: false }
  let failure: CardWriteFailure | undefined
  await replaceElement(cardId, elementId, element, (_code, detail) => { failure = detail })
  return { landed: !failure && !s.deadElements.has(elementId), ...(failure ? { failure } : {}) }
}

export async function addElementChecked(
  cardId: string,
  element: object,
  opts: { type?: 'append' | 'insert_before' | 'insert_after'; targetElementId?: string; onFailure?: (failure: CardWriteFailure) => void } = {},
): Promise<boolean> {
  const result = await addElementResult(cardId, element, opts)
  if (result.failure) opts.onFailure?.(result.failure)
  return result.landed
}

export async function addElementResult(
  cardId: string,
  element: object,
  opts: { type?: 'append' | 'insert_before' | 'insert_after'; targetElementId?: string } = {},
): Promise<CardWriteResult> {
  if (isDisposed(cardId)) return { landed: false }
  const s = state(cardId)
  if (s.closing) return { landed: false }
  const elementId = (element as { element_id?: string }).element_id
  let failure: CardWriteFailure | undefined
  await addElement(cardId, element, opts, (_code, detail) => { failure = detail })
  return {
    landed: !failure && !(elementId && s.deadElements.has(elementId)),
    ...(failure ? { failure } : {}),
  }
}

/** Delete an element by id. */
export function deleteElement(
  cardId: string,
  elementId: string,
  onFailure?: (code?: number, failure?: CardWriteFailure) => void,
): Promise<void> {
  if (isDisposed(cardId)) return Promise.resolve()
  const s = state(cardId)
  if (s.closing) return Promise.resolve()
  const deleted = () => s.deadElements.has(elementId)
    && !s.failedAdds.has(elementId) && !s.failedReplacements.has(elementId)
  s.queue = s.queue.then(() => withReopenOnStreamingClosed(
    s,
    `deleteElement ${elementId}`,
    async recovery => {
      if (deleted()) return
      // 插入被明确拒绝、远端从未创建过的元素没有可删的对象：只在本地记为已删除。发 DELETE 必然失败并占住本卡队列
      // 整个恢复窗口，保留 failedAdds 又会让之后的更新把它重新插入。结果未知的插入（uncertainAdds）可能已落地，照常删除。
      const uncounted = s.failedAdds.has(elementId) && !s.confirmedAdds.has(elementId)
      if (uncounted && !s.uncertainAdds.has(elementId)) {
        s.failedAdds.delete(elementId)
        s.failedReplacements.delete(elementId)
        s.contentFingerprints.delete(elementId)
        markElementDead(s, elementId)
        return
      }
      await call('DELETE', `/cards/${cardId}/elements/${elementId}`, {
        sequence: recovery.nextSeq(),
      }, recovery)
      if (!uncounted) s.elementCount = Math.max(0, s.elementCount - 1)
      s.page?.remove(elementId)
      s.contentFingerprints.delete(elementId)
      s.failedAdds.delete(elementId)
      s.uncertainAdds.delete(elementId)
      s.confirmedAdds.delete(elementId)
      s.failedReplacements.delete(elementId)
      markElementDead(s, elementId)
    },
    failure => onFailure?.(failure.code, failure),
    true,
    { elementId, op: 'delete_element' },
  ))
  return s.queue
}

export async function deleteElementChecked(
  cardId: string,
  elementId: string,
  onFailure?: (failure: CardWriteFailure) => void,
): Promise<boolean> {
  if (isDisposed(cardId)) return false
  const s = state(cardId)
  if (s.closing) return false
  let failed = false
  await deleteElement(cardId, elementId, (_code, failure) => {
    failed = true
    if (failure) onFailure?.(failure)
  })
  return !failed && s.deadElements.has(elementId)
}

/** Throttled card-summary update. The summary text is what Feishu shows
 * in the chat list as the message preview. We coalesce writes on a
 * SUMMARY_FLUSH_MS window so assistant deltas don't blow up
 * the settings-PATCH endpoint. Whitespace is collapsed and the input
 * is trimmed; empty content is ignored. */
export function patchSummaryThrottled(cardId: string, content: string): void {
  if (isDisposed(cardId) || cards.get(cardId)?.closing) return
  const trimmed = (content ?? '').replace(/\s+/g, ' ').trim()
  if (!trimmed) return
  let s = summaryStates.get(cardId)
  if (!s) {
    s = { latest: trimmed, lastSent: '', timer: null, inFlight: false }
    summaryStates.set(cardId, s)
  } else {
    if (s.latest === trimmed) return
    s.latest = trimmed
  }
  scheduleSummary(cardId, s)
}

/** Keep one summary request in flight. New deltas replace its pending
 * successor; completion alone must never retry an unchanged failed preview. */
function scheduleSummary(cardId: string, s: SummaryState): void {
  if (s.timer || s.inFlight || s.latest === s.lastSent) return
  s.timer = setTimeout(() => {
    if (summaryStates.get(cardId) !== s) return
    s.timer = null
    if (isDisposed(cardId) || cards.get(cardId)?.closing) { summaryStates.delete(cardId); return }
    if (s.latest === s.lastSent) return
    const toSend = s.latest
    s.inFlight = true
    void patchSettingsChecked(cardId, { config: { summary: { content: toSend } } })
      .then(landed => {
        const current = summaryStates.get(cardId)
        if (current !== s) return
        s.inFlight = false
        if (landed) s.lastSent = toSend
        if (s.latest !== toSend && !isDisposed(cardId) && !cards.get(cardId)?.closing) scheduleSummary(cardId, s)
      })
  }, SUMMARY_FLUSH_MS)
}

/** Cancel any pending throttled summary write. Call before emitting
 * a terminal summary (e.g. "✅ ⏱ 12.3s · 4.2K tokens") so a stale
 * in-flight update can't fire after and clobber the final preview. */
export function cancelSummary(cardId: string): void {
  const s = summaryStates.get(cardId)
  if (!s) return
  if (s.timer) { clearTimeout(s.timer); s.timer = null }
  summaryStates.delete(cardId)
}

/** Patch settings — used to flip streaming_mode off when a turn finishes.
 *
 * `nextSeq` is called inside the queued task (not at enqueue time) to
 * match addElement/replaceElement/deleteElement above. Mixing
 * call-time and execution-time seq allocation interleaves badly: a
 * patchSettings enqueued right after a replaceElement would grab the
 * smaller seq number, but the replaceElement's then-block would grab
 * the larger one when it ran first, so the patchSettings PATCH lands
 * with a stale seq and Feishu rejects 300317 "sequence number compare
 * failed". Keeping all writes on execution-time allocation makes the
 * seq order match the queue order. */
export function patchSettings(cardId: string, settings: object): Promise<void> {
  return patchSettingsChecked(cardId, settings).then(() => {})
}

/** Checked settings mutation for terminal/static-card transactions. Unlike
 * the legacy fire-and-forget wrapper, callers can distinguish a landed PATCH
 * from a timeout/rejection and must not dispose bookkeeping on false. */
export async function patchSettingsChecked(
  cardId: string,
  settings: object,
  onFailure?: (failure: CardWriteFailure) => void,
): Promise<boolean> {
  if (isDisposed(cardId)) return false
  const s = state(cardId)
  if (s.closing) return false
  let landed = false
  let failed = false
  s.queue = s.queue.then(() => withReopenOnStreamingClosed(
    s,
    'patchSettings',
    async recovery => {
      if (isDisposed(cardId)) return
      await callStateMutation('PATCH', `/cards/${cardId}/settings`, {
        settings: JSON.stringify(settings),
      }, recovery)
      landed = true
    },
    failure => { failed = true; onFailure?.(failure) },
    true,
    { op: 'patch_settings' },
  ))
  await s.queue
  return landed && !failed && !isDisposed(cardId)
}

/** Drop in-memory bookkeeping for a finished card. */
export async function dispose(cardId: string): Promise<void> {
  const s = cards.get(cardId)
  if (!s) {
    cancelSummary(cardId)
    return
  }
  if (s.closing) {
    await s.queue
    return
  }
  // Close the enqueue gate synchronously. Operations already in s.queue are
  // allowed to finish; later callers observe closing and cannot extend it.
  s.closing = true
  cancelSummary(cardId)
  await s.queue
  if (cards.get(cardId) === s) cards.delete(cardId)
}

/** 终态写入失败的卡先保留状态（失败后仍可补写、诊断），但不能永久驻留：它的 onFailure 闭包还引着轮次与 Session。
 *  到期后照常 dispose（飞书自己的 streaming 也在 10 分钟后关闭）；期间同 id 重新登记的卡不受影响。 */
export const RETAINED_CARD_TTL_MS = 30 * 60_000
export function disposeLater(cardId: string, delayMs = RETAINED_CARD_TTL_MS): void {
  const s = cards.get(cardId)
  if (!s) return
  const timer = setTimeout(() => {
    if (cards.get(cardId) === s) void dispose(cardId).catch(error => logError('cardkit retained card dispose failed', error))
  }, delayMs)
  timer.unref?.()
}
