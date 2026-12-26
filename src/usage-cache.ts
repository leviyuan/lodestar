import { createHash } from 'node:crypto'

export const USAGE_FRESH_MS = 60_000
export const USAGE_MAX_COOLDOWN_MS = 5 * 60_000
/** Longer upstream retry delays are honored up to one day. Node and Bun run a timer
 * longer than 2^31-1 ms after 1 ms, so an epoch-second Retry-After must never reach one. */
export const USAGE_MAX_RETRY_AFTER_MS = 24 * 60 * 60_000

/** A finite non-negative retry delay, capped at one day; anything else counts as missing. */
export function boundedRetryAfterMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.min(value, USAGE_MAX_RETRY_AFTER_MS) : undefined
}

interface UsageResult {
  state: string
  reason?: string
  retryAfterMs?: number
}
interface Entry<T> {
  value?: T
  /** The last authoritative successful snapshot survives transient failures. */
  successfulValue?: T
  error?: unknown
  failed: boolean
  failures: number
  retryAt: number
  pending?: Promise<T>
}

export interface UsageReadOptions {
  /** Skip only successful freshness; pending reads and failure cooldowns still win. */
  force?: boolean
  /** Reject late results when the connection/account that owns this read changes. */
  isCurrent?: () => boolean
}

export class UsageReadSupersededError extends Error {
  readonly code = 'USAGE_READ_SUPERSEDED'
  constructor() { super('额度读取所属连接或账号已变化'); this.name = 'UsageReadSupersededError' }
}

/** Lazy account reads: one request at a time, one minute freshness, bounded failure backoff. */
export class UsageReadCache<T extends UsageResult> {
  private readonly entries = new Map<string, Entry<T>>()
  constructor(private readonly now: () => number = () => Date.now()) {}

  read(key: string, load: () => Promise<T>, options: UsageReadOptions = {}): Promise<T> {
    const assertCurrent = () => {
      if (options.isCurrent && !options.isCurrent()) throw new UsageReadSupersededError()
    }
    try { assertCurrent() } catch (error) { return Promise.reject(error) }
    let entry = this.entries.get(key)
    if (entry?.pending) return entry.pending
    const refreshSuccess = options.force && !entry?.failed
      && (entry?.value?.state === 'ok' || entry?.value?.state === 'not_applicable')
    if (entry && this.now() < entry.retryAt && !refreshSuccess) {
      return entry.failed ? Promise.reject(entry.error) : Promise.resolve(entry.value!)
    }
    entry ??= { failed: false, failures: 0, retryAt: 0 }
    this.entries.set(key, entry)
    const current = entry
    const finish = (ok: boolean, retryAfterMs?: unknown) => {
      current.failures = ok ? 0 : current.failures + 1
      const delay = ok ? USAGE_FRESH_MS
        : Math.min(USAGE_MAX_COOLDOWN_MS, USAGE_FRESH_MS * 2 ** Math.min(current.failures - 1, 3))
      current.retryAt = this.now() + Math.max(delay, boundedRetryAfterMs(retryAfterMs) ?? 0)
    }
    const pending = Promise.resolve().then(() => { assertCurrent(); return load() }).then(value => {
      assertCurrent()
      if (this.entries.get(key) === current) {
        current.value = value
        if (value.state === 'ok') current.successfulValue = value
        else if (value.state === 'no_credentials' || value.state === 'auth_failed' || isUsageAuthError(value.reason)) current.successfulValue = undefined
        current.failed = false
        current.error = undefined
        finish(value.state === 'ok' || value.state === 'not_applicable', value.retryAfterMs)
      }
      return value
    }, error => {
      assertCurrent()
      if (error instanceof UsageReadSupersededError) throw error
      if (this.entries.get(key) === current) {
        current.value = undefined
        if (isUsageAuthError(error)) current.successfulValue = undefined
        current.failed = true
        current.error = error
        finish(false, (error as { retryAfterMs?: unknown })?.retryAfterMs)
      }
      throw error
    }).finally(() => { if (current.pending === pending) current.pending = undefined })
    current.pending = pending
    return pending
  }

  /**
   * Read a quota/balance while keeping the last successful value visible when
   * a transient refresh fails. The underlying read still returns its failure
   * to callers that need to make a live decision; this helper is for displays
   * that must remain populated during a timeout or short outage.
   */
  readStale(key: string, load: () => Promise<T>): Promise<T> {
    return this.read(key, load).then(value => {
      if (value.state === 'ok') return value
      const stale = this.peekSuccessful(key)
      return stale && (value.state === 'network' || value.state === 'rate_limited') && !isUsageAuthError(value.reason) ? stale : value
    }).catch(error => {
      const stale = this.peekSuccessful(key)
      if (stale && isUsageTransientError(error)) return stale
      throw error
    })
  }

  /** Return the last successful value without starting or extending a read. */
  peekSuccessful(key: string): T | undefined {
    return this.entries.get(key)?.successfulValue
  }

  prime(key: string, value: T): void {
    this.entries.set(key, {
      value,
      ...(value.state === 'ok' ? { successfulValue: value } : {}),
      failed: false,
      failures: 0,
      retryAt: this.now() + USAGE_FRESH_MS,
    })
  }

  invalidate(key: string): void { this.entries.delete(key) }
  clear(): void { this.entries.clear() }
}

function isUsageTransientError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  // `error sending request` is the transport failure text of Codex's own HTTP client (also retried by the Codex control path).
  return /abort|timed? ?out|timeout|fetch failed|network|error sending request|ECONNRESET|ETIMEDOUT|EAI_AGAIN|connection (?:reset|closed)|\b(?:408|429|500|502|503|504)\b/i.test(message)
}

/** A transient network or server failure by the same rule as `readStale`, worth an early re-read. A real rate limit
 * or an authentication loss is not: those wait for the normal interval. */
export function isUsageNetworkFailure(error: unknown): boolean {
  return isUsageTransientError(error) && !isUsageRateLimitError(error) && !isUsageAuthError(error)
}

/** A 403 that is no verdict on the login: the exit address is in an unsupported region (Antigravity: `not currently
 * available in your location`, as in agy.ts; OpenAI: `unsupported_country_region_territory`), or a gateway page came
 * back instead of the service's own answer (native Codex quotes its `content-type=text/html`). */
const ACCESS_BLOCKED = /not (?:currently )?available in your (?:location|country|region)|unsupported[ _](?:location|country|region)|country, region, or territory not supported|content-type=text\/html/i

/** Codex's own verdict that a saved login is finished (its refresh token expired, was revoked or already used): only
 * signing in again helps. "…because you have since logged out or signed in to another account" is not one: the
 * account is fine and only that running process is out of date. */
export function isCodexLoginDead(error: unknown): boolean {
  return /log out and (?:sign|log) in again/i.test(error instanceof Error ? error.message : String(error ?? ''))
}

/** Authentication loss invalidates both model and quota snapshots, regardless of error shape.
 * A bare 401/403 status does not count when the same failure shows that the access itself was blocked. */
export function isUsageAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /\b(?:401|403)\b/.test(message) && !ACCESS_BLOCKED.test(message) || isCodexLoginDead(message)
    || /unauthori[sz]ed|authentication (?:failed|required)|not authenticated|not logged in|未登录|登录已失效|not (?:a )?first[- ]party|subscription (?:expired|missing)|(?:invalid|expired|revoked).*(?:key|token)|(?:key|token).*(?:invalid|expired|revoked)|认证(?:失败|失效|不是)|(?:不是|非).*(?:第一方|订阅)/i.test(message)
}

/** Only a credential hash becomes a cache key; protocol paths on the same service share quota. */
export function usageCredentialKey(service: string, endpoint: string, credential: string): string {
  return createHash('sha256').update(JSON.stringify([service, endpoint, credential])).digest('hex')
}

export function usageRetryAfter(headers: Headers, now = Date.now()): number | undefined {
  const raw = headers.get('retry-after')?.trim()
  if (!raw) return undefined
  const seconds = Number(raw)
  return boundedRetryAfterMs(Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - now)
}

export function isUsageRateLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /\b429\b|too many requests|\brate[ _-]?limit(?:ed|[ _-](?:exceeded|reached))\b/i.test(message)
}
