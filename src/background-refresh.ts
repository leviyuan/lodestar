import { formatLogDiagnostic, log, logError } from './log'
import { boundedRetryAfterMs } from './usage-cache'

const resources = new Set<BackgroundRefresh>()
let running = false
// Node and Bun run a longer timer after 1 ms; a far due time must not become a busy loop.
const MAX_TIMER_MS = 2 ** 31 - 1

/** A refresh owns its I/O; readers never receive or await this promise. */
export class BackgroundRefresh {
  private pending: Promise<void> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private dueAt: number
  private failures = 0
  private retired = false

  /** `source` 是来源类型（`log.ts` 的固定枚举），只用于日志。 */
  constructor(readonly label: string, private readonly interval: number,
    private readonly load: () => Promise<void>, dueAt = 0,
    private readonly minimumRetryMs = 0, private readonly source?: string) {
    this.dueAt = dueAt
    resources.add(this)
    this.schedule()
  }

  get nextRefreshAt(): number { return this.dueAt }

  refresh(): Promise<void> {
    if (this.retired) return Promise.resolve()
    if (this.pending) return this.pending
    clearTimeout(this.timer)
    const pending = Promise.resolve().then(() => this.retired ? undefined : this.load()).then(() => {
      if (this.failures) log(formatLogDiagnostic(this.label === 'usage' ? 'usage refresh recovered' : 'model catalog refresh recovered', { source: this.source }))
      this.failures = 0
      this.dueAt = Date.now() + this.interval
    }, error => {
      this.failures++
      this.dueAt = Date.now() + Math.max(
        this.minimumRetryMs,
        Math.min(300_000, 60_000 * 2 ** Math.min(this.failures - 1, 3)),
        boundedRetryAfterMs((error as { retryAfterMs?: unknown })?.retryAfterMs) ?? 0,
      )
      if (this.failures === 1) logError(this.label === 'usage' ? 'usage refresh failed' : 'model catalog refresh failed', error, { source: this.source })
      throw error
    }).finally(() => {
      if (this.pending === pending) this.pending = undefined
      this.schedule()
    })
    this.pending = pending
    return pending
  }

  schedule(): void {
    clearTimeout(this.timer)
    if (!running || this.retired || this.pending) return
    this.timer = setTimeout(() => {
      // The error is recorded above; cached readers keep their own explicit state.
      void this.refresh().catch(() => {})
    }, Math.min(MAX_TIMER_MS, Math.max(0, this.dueAt - Date.now())))
    this.timer.unref?.()
  }

  dispose(): void {
    this.retired = true
    clearTimeout(this.timer)
    resources.delete(this)
  }
}

export function startBackgroundRefresh(): void {
  running = true
  for (const resource of resources) resource.schedule()
}

export function stopBackgroundRefresh(): void {
  running = false
  for (const resource of resources) resource.schedule()
}
