import { logError, logDiagnostic } from './log'
import { feishuErrorDetails, formatFeishuError } from './feishu-errors'

const RETRY_DELAYS_MS = [1000, 4000]
const RECOVERY_DELAYS_MS = [3000, 8000, 15000]
/**
 * 所有文件上传（聊天附件文件与图片、卡片内嵌图片、通知配图、云空间交付的每个请求）及上传后的附件消息发送
 * 共用这一恢复窗口：瞬态错误按 3s、8s、之后 15s 退避，不设次数上限，几分钟的断网也能续上；明确的拒绝与
 * 取消立即结束，不为凑满窗口继续等待。窗口短于飞书消息 uuid 的 1 小时去重期。
 */
export const UPLOAD_RECOVERY_MS = 32 * 60_000
/** 上传单次请求上限，照顾慢上行链路；按剩余窗口裁剪。 */
export const UPLOAD_REQUEST_TIMEOUT_MS = 5 * 60_000
const TRANSIENT_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504])
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN',
  'ConnectionRefused', // Bun fetch uses this instead of Node's ECONNREFUSED.
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
])

export class FeishuRequestError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: number | string,
    readonly retryAfter?: string | null,
    readonly logId?: string,
    readonly apiMessage: string = message,
  ) {
    super(message)
    this.name = 'FeishuRequestError'
  }
}

export interface FeishuRetryOptions {
  api?: 'cardkit'
  recovery?: FeishuRecoveryWindow
  /** Caller cancellation: no further attempt or retry wait; the abort reason is thrown and not logged as a failure. */
  signal?: AbortSignal
}

/** A retry wait that ends early when `signal` aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

export function isTransientFeishuError(error: unknown, options: FeishuRetryOptions = {}): boolean {
  if (!error || typeof error !== 'object') return false
  const { status, code, message } = feishuErrorDetails(error)
  // A card cannot be written during an interaction. Internal errors can also
  // arrive with HTTP 200/400. Do not generalize to layout or sequence errors.
  if (options.api === 'cardkit') {
    if (code === 200810) return true
    if ((code === 300308 || code === 300120) && /^server internal error[.!]?$/i.test(message.trim())) return true
  }
  // Drive explicitly marks 1061045 as retryable; rate limits may also use HTTP 400.
  if (code === 99991400 || code === 230020 || code === 1061045
    || (status !== undefined && TRANSIENT_HTTP_STATUS.has(status))) return true
  if (typeof status === 'number' && status >= 400) return false
  if ((typeof code === 'string' && TRANSIENT_NETWORK_CODES.has(code))
    || ('name' in error && error.name === 'TimeoutError')) return true
  // Native fetch wraps socket errors in cause; do not retry arbitrary TypeErrors,
  // caller cancellation, certificate failures, local I/O or configuration errors.
  return 'cause' in error && error.cause !== error && isTransientFeishuError(error.cause, options)
}

export function feishuRetryAfterMs(error: unknown): number {
  const value = feishuErrorDetails(error).retryAfter
  if (typeof value !== 'string' || !value.trim()) return 0
  const seconds = Number(value)
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now()
  return Number.isFinite(delay) ? Math.max(0, delay) : 0
}

/** One output operation, including transport retries and explicit reconciliation,
 * shares this deadline. Callers must also cap each request with timeoutMs(). */
export class FeishuRecoveryWindow {
  private deadline: number
  private retries = 0
  private lastFailure: unknown

  constructor(private readonly durationMs = 60_000, private readonly maxRetries = Infinity) {
    this.deadline = Date.now() + durationMs
  }

  /** Measure the same duration from `startedAt` instead: time spent queued is not part of the window. */
  restart(startedAt: number): void {
    this.deadline = startedAt + this.durationMs
  }

  remainingMs(): number {
    return Math.max(0, this.deadline - Date.now())
  }

  timeoutMs(maxMs: number): number {
    const remaining = this.remainingMs()
    if (remaining <= 0) {
      throw this.lastFailure ?? new DOMException('Feishu output recovery window expired', 'TimeoutError')
    }
    return Math.min(maxMs, remaining)
  }

  async waitUntilDeadline(): Promise<void> {
    while (this.remainingMs() > 0) {
      await new Promise(resolve => setTimeout(resolve, this.remainingMs()))
    }
  }

  async waitForRetry(_label: string, error: unknown, minimumDelayMs = 0, signal?: AbortSignal): Promise<boolean> {
    this.lastFailure = error
    const remaining = this.remainingMs()
    if (remaining <= 0 || this.retries >= this.maxRetries || signal?.aborted) return false
    const backoff = RECOVERY_DELAYS_MS[Math.min(this.retries++, RECOVERY_DELAYS_MS.length - 1)]!
    const delay = Math.max(backoff, minimumDelayMs, feishuRetryAfterMs(error))
    const retryAt = Date.now() + delay
    const retryFits = retryAt < this.deadline
    const wakeAt = Math.min(this.deadline, retryAt)
    // Recheck the clock after waking so an early timer cannot skip Retry-After
    // or cause a final failure notification before the shared deadline.
    // Caller cancellation ends the wait at once and never retries.
    while (Date.now() < wakeAt && !signal?.aborted) {
      await pause(wakeAt - Date.now(), signal)
    }
    return retryFits && this.remainingMs() > 0 && !signal?.aborted
  }
}

/** Retry a known transient failure until an explicitly shared recovery window
 * expires, or use the default three-attempt policy when no window was supplied.
 * Callers must make message creation idempotent and recreate upload bodies. */
export async function withFeishuRetry<T>(
  label: string, operation: () => Promise<T>, options: FeishuRetryOptions = {},
): Promise<T> {
  const startedAt = Date.now()
  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted()
    options.recovery?.timeoutMs(60_000)
    try {
      const result = await operation()
      if (attempt > 0) logDiagnostic('feishu request recovered', { attempt: attempt + 1, durationMs: Date.now() - startedAt })
      return result
    }
    catch (error) {
      // Cancelled by the caller (including a request aborted by its signal): stop without retrying.
      options.signal?.throwIfAborted()
      const transient = isTransientFeishuError(error, options)
      if (options.recovery) {
        if (transient && await options.recovery.waitForRetry(label, error, 0, options.signal)) continue
        options.signal?.throwIfAborted()
        logError('feishu request failed', error)
      } else {
        const delay = Math.max(RETRY_DELAYS_MS[attempt] ?? 0, feishuRetryAfterMs(error))
        const retry = transient && attempt < RETRY_DELAYS_MS.length && delay <= 60_000
        if (!retry) logError('feishu request failed', error)
        if (retry) {
          await pause(delay, options.signal)
          continue
        }
      }
      // SDK HTTP exceptions often expose only "Request failed with status ..."
      // through Error.message. Preserve Feishu's body diagnostics for callers.
      if (!(error instanceof FeishuRequestError) && error && typeof error === 'object' && 'response' in error) {
        const details = feishuErrorDetails(error)
        const failure = new FeishuRequestError(`${label}: ${formatFeishuError(error)}`,
          details.status, details.code, details.retryAfter, details.logId, details.message)
        failure.cause = error
        throw failure
      }
      throw error
    }
  }
}

/** Keep HTTP failures (including non-JSON gateway responses) distinguishable
 * from permanent API rejections and malformed success responses. */
export async function readFeishuResponse(response: Response, label: string): Promise<any> {
  const raw = await response.text()
  const retryAfter = response.headers.get('retry-after') ?? response.headers.get('x-ogw-ratelimit-reset')
  const headerDetails = feishuErrorDetails({ headers: response.headers })
  let data: any
  try { data = JSON.parse(raw) }
  catch {
    const message = `invalid JSON — ${raw.slice(0, 200)}`
    const details = { message, logId: headerDetails.logId }
    throw new FeishuRequestError(`${label} HTTP ${response.status}: ${formatFeishuError(details)}`,
      response.status, undefined, retryAfter, details.logId, message)
  }
  if (!response.ok || data?.code !== 0) {
    const details = feishuErrorDetails({ response: { data, headers: response.headers, status: response.status } })
    throw new FeishuRequestError(`${label} HTTP ${response.status}: ${formatFeishuError(details)}`,
      response.status, details.code, retryAfter, details.logId, details.message)
  }
  return data
}
