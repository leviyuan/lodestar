export type ActionClaim = 'started' | 'inflight' | 'completed'
export type ActionCompletion = 'complete' | 'retry'

export type ActorEnqueueResult<T> =
  | { accepted: true; completion: Promise<T> }
  | { accepted: false; reason: 'closed' | 'invalid-key' }

export const SUPPORTED_CARD_ACTION_KINDS = new Set([
  'permission', 'menu', 'provider_select', 'relay_site_select', 'model_select', 'model_custom_prompt',
  'model_panel_cancel', 'model_effort_select', 'ask', 'worktree_disband',
  'temp_fork_select', 'temp_back_select', 'temp_resume_select',
  'token_source_enable',
  'agent_identity_page', 'model_page', 'notify_callback', 'notify_reply', 'notify_reply_cancel',
  'model_list_open', 'model_add', 'model_remove', 'model_custom_remove', 'agent_project_cancel',
  'p2p_panel_refresh', 'p2p_token_stats', 'background_detail', 'background_detail_refresh',
])

/** Admission validation runs synchronously before actor/dedupe reservation;
 * malformed callbacks must never reach business handlers. */
export function validateCardActionAdmission(data: any): string | null {
  const value = data?.action?.value ?? {}
  const kind = value.kind
  if (typeof kind !== 'string' || !kind.trim()) return '无效操作'
  if (!SUPPORTED_CARD_ACTION_KINDS.has(kind)) return `不支持的操作: ${kind.slice(0, 64)}`
  const validId = (id: unknown) => typeof id === 'string' && id.trim() !== '' && id === id.trim()
  const notification = kind === 'notify_callback' || kind === 'notify_reply' || kind === 'notify_reply_cancel'
  const chat = data?.context?.open_chat_id
  const message = data?.context?.open_message_id
  if ((!notification || chat) && !validId(chat)) {
    return '回调缺少 chat_id，操作未执行'
  }
  if ((!notification || message) && !validId(message)) {
    return '回调缺少原卡 message_id，操作未执行'
  }
  if (kind === 'p2p_token_stats' && value.chat_id !== chat) {
    return '请在收到面板的原单聊里查看统计'
  }
  if (notification && (!validId(value.notify_id)
    || (kind === 'notify_callback' && !validId(value.button_id))
    || (kind === 'notify_reply_cancel' && !validId(value.reply_id)))) {
    return '通知按钮缺少有效标识，操作未执行'
  }
  if (kind === 'permission' && !['allow', 'allow_always', 'deny'].includes(value.decision)) {
    return '无效的权限决定，操作未执行'
  }
  if ((kind === 'background_detail' || kind === 'background_detail_refresh') && !validId(value.detail_id)) {
    return '任务详情按钮缺少有效标识，操作未执行'
  }
  return null
}

/** `enqueueWithin` gave up its slot: the target key stayed busy past the bound and the task did not run. */
export class ActorWaitTimeoutError extends Error {
  constructor(readonly waitMs: number) {
    super(`目标群还有正在处理的消息或操作，${Math.round(waitMs / 1000)} 秒内没有轮到；请稍后重试`)
    this.name = 'ActorWaitTimeoutError'
  }
}

/** Per-key actor used by both chat messages and card actions. Each key is
 * strictly FIFO while unrelated chats remain concurrent. */
export class PerKeyActor {
  private readonly tails = new Map<string, Promise<void>>()
  private accepting = true

  tryEnqueue<T>(keyRaw: string, task: () => Promise<T>): ActorEnqueueResult<T> {
    if (!this.accepting) return { accepted: false, reason: 'closed' }
    const key = keyRaw.trim()
    if (!key) return { accepted: false, reason: 'invalid-key' }
    const previous = this.tails.get(key) ?? Promise.resolve()
    const result = previous.then(task)
    let tail!: Promise<void>
    tail = result.then(
      () => {},
      () => {},
    ).finally(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    this.tails.set(key, tail)
    return { accepted: true, completion: result }
  }

  enqueue<T>(keyRaw: string, task: () => Promise<T>): Promise<T> {
    const admitted = this.tryEnqueue(keyRaw, task)
    return admitted.accepted
      ? admitted.completion
      : Promise.reject(new Error(`per-key actor ${admitted.reason}`))
  }

  /** Run `task` in this key's FIFO on behalf of another key's task (a wt deletion entering the groups it removes).
   * Holding one key while waiting for another can form a cycle, so the wait is bounded: past `waitMs` the slot is
   * given up — the task never runs — and the call rejects with ActorWaitTimeoutError. Once started it runs to the end. */
  enqueueWithin<T>(keyRaw: string, task: () => Promise<T>, waitMs: number): Promise<T> {
    let state: 'waiting' | 'running' | 'abandoned' = 'waiting'
    let timer: ReturnType<typeof setTimeout> | undefined
    const completion = this.enqueue(keyRaw, async () => {
      if (state === 'abandoned') return undefined as T
      state = 'running'
      clearTimeout(timer)
      return task()
    })
    return new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        if (state !== 'waiting') return
        state = 'abandoned'
        reject(new ActorWaitTimeoutError(waitMs))
      }, waitMs)
      completion.then(value => { if (state === 'running') resolve(value) }, error => {
        clearTimeout(timer)
        if (state !== 'abandoned') reject(error)
      })
    })
  }

  /** Stop accepting new roots synchronously. Already-admitted tails keep
   * running and remain visible through pending() for shutdown drain. */
  close(): void {
    this.accepting = false
  }

  isAccepting(): boolean {
    return this.accepting
  }

  pending(): Iterable<Promise<void>> {
    return this.tails.values()
  }
}

export interface PerChatAdmission<TData> {
  accept(data: TData): ActorEnqueueResult<void>
}

/** Minimal message-side ingress using the same actor as card actions. Capture
 * arrival time before queueing so FIFO delay never makes a fresh event stale. */
export function createPerChatAdmission<TData>(deps: {
  actor: PerKeyActor
  key(data: TData): string
  execute(data: TData, acceptedAt: number): Promise<void>
  now?: () => number
}): PerChatAdmission<TData> {
  const now = deps.now ?? Date.now
  return {
    accept(data: TData): ActorEnqueueResult<void> {
      const acceptedAt = now()
      return deps.actor.tryEnqueue(
        deps.key(data),
        () => deps.execute(data, acceptedAt),
      )
    },
  }
}

/** Short-lived in-memory idempotency for Feishu callback retries and rapid
 * double-clicks. Failed handlers may be retried; completed actions remain
 * suppressed only for the configured TTL. */
export class ActionDeduper {
  private readonly inflight = new Set<string>()
  private readonly completed = new Map<string, number>()

  constructor(
    private readonly completedTtlMs = 30_000,
    private readonly now: () => number = Date.now,
    private readonly maxCompletedEntries = 4096,
  ) {}

  claim(key: string): ActionClaim {
    return this.claimAll([key])
  }

  claimAll(keys: string[]): ActionClaim {
    this.prune()
    if (keys.some(key => this.inflight.has(key))) return 'inflight'
    if (keys.some(key => this.completed.has(key))) return 'completed'
    for (const key of keys) this.inflight.add(key)
    return 'started'
  }

  complete(key: string): void {
    this.completeAll([key])
  }

  completeAll(keys: string[]): void {
    this.prune()
    const expiresAt = this.now() + this.completedTtlMs
    for (const key of keys) {
      this.inflight.delete(key)
      // Refresh insertion order so bounded eviction removes the oldest claim.
      this.completed.delete(key)
      this.completed.set(key, expiresAt)
    }
    while (this.completed.size > this.maxCompletedEntries) {
      const oldest = this.completed.keys().next().value
      if (oldest === undefined) break
      this.completed.delete(oldest)
    }
  }

  fail(key: string): void {
    this.failAll([key])
  }

  failAll(keys: string[]): void {
    for (const key of keys) this.inflight.delete(key)
  }

  private prune(): void {
    const now = this.now()
    for (const [key, expiresAt] of this.completed) {
      if (expiresAt <= now) this.completed.delete(key)
    }
  }
}

function stableValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`
  if (value === undefined) return 'undefined'
  if (!value || typeof value !== 'object') return JSON.stringify(value)
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableValue(item)}`)
    .join(',')}}`
}

/** One logical choice per visible action stage. Choice values themselves are
 * deliberately omitted for one-shot panels, so two different buttons clicked
 * rapidly cannot both execute. Resource identifiers remain for cards that
 * contain several independent rows/questions. */
function cardActionSemanticKey(data: any): string {
  const value = data?.action?.value ?? {}
  const kind = String(value?.kind ?? 'unknown')
  const chatId = String(data?.context?.open_chat_id ?? '')
  const messageId = String(data?.context?.open_message_id ?? '')
  // 同一单聊从不同面板点统计也只开一个任务，结束后允许重新扫描。
  if (kind === 'p2p_token_stats') return `${chatId}\u0000${kind}`
  let resource: unknown = null
  switch (kind) {
    case 'menu': resource = { request_id: value.request_id }; break
    case 'permission': resource = { request_id: value.request_id }; break
    case 'ask': resource = { tool_use_id: value.tool_use_id, question_idx: value.question_idx }; break
    case 'worktree_disband': resource = { slug: value.slug }; break
    case 'temp_fork_select':
    case 'temp_back_select':
    case 'temp_resume_select': resource = { panel_id: value.panel_id }; break
    case 'token_source_enable': resource = { source_id: value.source_id }; break
    case 'agent_project_cancel': resource = { run_id: value.run_id }; break
    case 'background_detail':
    case 'background_detail_refresh': resource = { detail_id: value.detail_id }; break
    case 'agent_identity_page': resource = { panel_id: value.panel_id, page: value.page }; break
    case 'model_page': resource = { panel_id: value.panel_id, source_id: value.source_id, page: value.page }; break
    case 'model_list_open': resource = { panel_id: value.panel_id, source_id: value.source_id, mode: value.mode }; break
    case 'model_add':
    case 'model_remove':
    case 'model_custom_remove': resource = { panel_id: value.panel_id, source_id: value.source_id, model: value.model }; break
    case 'notify_callback': resource = { notify_id: value.notify_id }; break
    case 'notify_reply': resource = { notify_id: value.notify_id }; break
    case 'notify_reply_cancel': resource = { notify_id: value.notify_id, reply_id: value.reply_id }; break
    case 'provider_select': resource = { panel_id: value.panel_id }; break
    case 'relay_site_select': resource = { panel_id: value.panel_id, source_id: value.source_id }; break
    case 'model_select':
    case 'model_custom_prompt':
    case 'model_panel_cancel':
    case 'model_effort_select': resource = { panel_id: value.panel_id }; break
    default: resource = value
  }
  return `${chatId}\u0000${messageId}\u0000${kind}\u0000${stableValue(resource)}`
}

export interface CardActionDedupeIdentity {
  deliveryKey?: string
  businessKey: string
  repeatable?: boolean
}

export function cardActionDedupeIdentity(data: any): CardActionDedupeIdentity {
  const eventId = String(
    data?.event_id
    ?? data?.header?.event_id
    ?? data?.event?.event_id
    ?? '',
  )
  return {
    ...(eventId ? { deliveryKey: `event\u0000${eventId}` } : {}),
    businessKey: `semantic\u0000${cardActionSemanticKey(data)}`,
    // 单聊面板的刷新可以一再点：处理中的双击仍按 inflight 合并，处理完马上能再刷。
    // 「启用」只是重查并给出下一步，处理好之后要能在原卡上再点。
    // 「详情」和「刷新」都允许再点，同一次投递只发送或更新一次。
    ...([
      'token_source_enable', 'agent_identity_page', 'model_page', 'model_list_open', 'model_add', 'model_remove',
      'model_custom_remove', 'notify_reply', 'p2p_panel_refresh', 'p2p_token_stats', 'background_detail', 'background_detail_refresh',
    ].includes(data?.action?.value?.kind) ? { repeatable: true } : {}),
  }
}

export function cardActionDedupeKeys(data: any): string[] {
  const identity = cardActionDedupeIdentity(data)
  return identity.deliveryKey
    ? [identity.deliveryKey, identity.businessKey]
    : [identity.businessKey]
}

export function cardActionDedupeKey(data: any): string {
  return cardActionDedupeKeys(data).at(-1)!
}

/** Ensure the dispatcher can resolve and the SDK can send its toast ACK before
 * any queued handler is allowed to patch the original card. An action whose ACK
 * waits for its handler skips this wait (its ACK is still open); its `answer`
 * resolves only after it instead. */
export function afterCardActionAck(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

/** Lets a handler whose ACK waits for it (`answerWithinMs`) answer the callback
 * itself: a card swap and/or toast while the ACK is still open. Resolves true
 * once that response is the ACK and has been handed to the dispatcher (one tick
 * later, so the original card may be patched from then on); false when the ACK
 * already went out (the wait ran out, or the action never waits) and the handler
 * presents its result itself. */
export type CardActionAnswer<TResponse> = (response: TResponse) => Promise<boolean>

interface PendingAnswer<TResponse> {
  readonly response: Promise<TResponse>
  /** ACK with `response` if it is still open; false once it has been given. */
  give(response: TResponse): boolean
}

function pendingAnswer<TResponse>(waitMs: number, fallback: () => TResponse): PendingAnswer<TResponse> {
  let resolve!: (response: TResponse) => void
  const response = new Promise<TResponse>(done => { resolve = done })
  let open = true
  const give = (value: TResponse): boolean => {
    if (!open) return false
    open = false
    clearTimeout(timer)
    resolve(value)
    return true
  }
  const timer = setTimeout(() => { give(fallback()) }, waitMs)
  return { response, give }
}

export interface CardActionAdmissionResponses<TResponse> {
  accepted(data: any): TResponse
  inflight(data: any): TResponse
  completed(data: any): TResponse
  closed(data: any): TResponse
  invalid(data: any, message: string): TResponse
}

export interface CardActionAdmissionDeps<TResult, TResponse> {
  actor: PerKeyActor
  deduper: ActionDeduper
  /** Ordinary actions use chat_id; callback-only notifications may supply a
   * dedicated non-empty scope when Feishu omitted chat context. */
  scope(data: any): string
  execute(data: any, answer: CardActionAnswer<TResponse>): Promise<TResult>
  present(data: any, result: TResult): Promise<void>
  presentExecutionFailure(data: any, error: unknown): Promise<void>
  presentPresentationFailure(data: any, error: unknown): Promise<void>
  businessSucceeded(data: any, result: TResult): boolean
  completion(data: any, result: TResult): Promise<ActionCompletion> | null
  track(work: Promise<unknown>): void
  afterAck?: () => Promise<void>
  /** How long an accepted action's ACK may wait for its handler to `answer` it
   * (Feishu wants the reply within about 3 s), or null to ACK at once. When the
   * wait runs out, or the handler finishes without answering, the ACK is
   * `responses.accepted`. */
  answerWithinMs?(data: any): number | null
  onBackgroundError?: (error: unknown) => void
  responses: CardActionAdmissionResponses<TResponse>
}

export interface CardActionAdmission<TResponse> {
  /** Synchronous admission: validates, claims idempotency keys and registers
   * the complete actor promise before returning the Feishu ACK — or, for an
   * action that waits for its handler's answer, a promise of it. */
  accept(data: any): TResponse | Promise<TResponse>
}

function settleAction(
  deduper: ActionDeduper,
  identity: CardActionDedupeIdentity,
  businessCompleted: boolean,
): void {
  if (identity.deliveryKey) deduper.complete(identity.deliveryKey)
  if (businessCompleted && !identity.repeatable) deduper.complete(identity.businessKey)
  else deduper.fail(identity.businessKey)
}

/** Admission/runtime split for card actions. The module owns concurrency and
 * idempotency only; daemon injects the existing business handler, presentation
 * and user-visible response text. */
export function createCardActionAdmission<TResult, TResponse>(
  deps: CardActionAdmissionDeps<TResult, TResponse>,
): CardActionAdmission<TResponse> {
  const afterAck = deps.afterAck ?? afterCardActionAck
  const report = (error: unknown) => {
    try { deps.onBackgroundError?.(error) } catch { /* reporting is best effort */ }
  }
  const bestEffort = async (work: () => Promise<void>): Promise<void> => {
    try { await work() } catch (error) { report(error) }
  }

  return {
    accept(data: any): TResponse | Promise<TResponse> {
      if (!deps.actor.isAccepting()) return deps.responses.closed(data)
      const admissionError = validateCardActionAdmission(data)
      if (admissionError) return deps.responses.invalid(data, admissionError)

      const identity = cardActionDedupeIdentity(data)
      const keys = identity.deliveryKey
        ? [identity.deliveryKey, identity.businessKey]
        : [identity.businessKey]
      const claim = deps.deduper.claimAll(keys)
      if (claim === 'inflight') return deps.responses.inflight(data)
      if (claim === 'completed') return deps.responses.completed(data)

      const waitMs = deps.answerWithinMs?.(data) ?? null
      const early = waitMs === null ? null : pendingAnswer(waitMs, () => deps.responses.accepted(data))
      const answer: CardActionAnswer<TResponse> = async response => {
        const given = early?.give(response) ?? false
        // Either way the ACK is out of the handler's hands now; patch the card only after the dispatcher sent it.
        await afterAck().catch(report)
        return given
      }
      // A handler that finished (or threw) without answering: ACK now, before anything is presented.
      const closeAnswer = async (): Promise<void> => {
        if (early?.give(deps.responses.accepted(data))) await afterAck().catch(report)
      }

      const admitted = deps.actor.tryEnqueue(deps.scope(data), async () => {
        // An ACK that waits for the handler is still open here; the handler answers it.
        if (!early) {
          try {
            await afterAck()
          } catch (error) {
            deps.deduper.failAll(keys)
            report(error)
            return
          }
        }

        let result: TResult
        try {
          result = await deps.execute(data, answer)
        } catch (error) {
          // The handler may have thrown after an external side effect. Keep a
          // short tombstone for both keys rather than risking destructive replay.
          settleAction(deps.deduper, identity, true)
          await closeAnswer()
          await bestEffort(() => deps.presentExecutionFailure(data, error))
          return
        }
        await closeAnswer()

        await bestEffort(async () => {
          try {
            await deps.present(data, result)
          } catch (error) {
            await deps.presentPresentationFailure(data, error)
          }
        })

        let completion: Promise<ActionCompletion> | null
        try {
          completion = deps.completion(data, result)
        } catch (error) {
          settleAction(deps.deduper, identity, false)
          report(error)
          return
        }
        if (completion) {
          const settlement = completion.then(
            outcome => { settleAction(deps.deduper, identity, outcome === 'complete') },
            error => {
              settleAction(deps.deduper, identity, false)
              report(error)
            },
          )
          deps.track(settlement)
          return
        }

        settleAction(deps.deduper, identity, deps.businessSucceeded(data, result))
      })

      if (!admitted.accepted) {
        const closed = deps.responses.closed(data)
        early?.give(closed)
        deps.deduper.failAll(keys)
        return closed
      }
      deps.track(admitted.completion)
      void admitted.completion.catch(report)
      return early ? early.response : deps.responses.accepted(data)
    },
  }
}
