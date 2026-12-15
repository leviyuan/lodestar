import type { PerKeyActor } from './card-action-runtime'

/** 原会话恢复了，只是续接它的 Codex 进程在等全部账号的额度：这次没有发自动续接请求，也不重试。 */
export class RestartContinuationQuotaWaitError extends Error {
  constructor() { super('所有 Codex 账号额度暂时用尽，未发送自动续接请求') }
}

/** 自动续接没有发出时发到群里的提示：等额度不是故障，说清楚之后怎么继续；其他原因照旧带上原文。 */
export function restartContinuationFailureText(error: unknown): string {
  if (error instanceof RestartContinuationQuotaWaitError) {
    return '⚠️ 重启后未自动续接：所有 Codex 账号额度暂时用尽，额度恢复后在本群发一条消息即可在原会话继续。'
  }
  return `⚠️ 重启自动续接失败：${error instanceof Error ? error.message : error}`
}

export interface RecoverableSession {
  readonly sessionName: string
  shouldRevive(): boolean
  restoreAfterDaemonRestart(): Promise<boolean>
}

/** Owns the durable restart intent, independently of process teardown. */
export class DaemonSessionRecovery {
  private pending: Set<string> | null = null
  private shutdownSnapshot: string[] | null = null
  private revival: Promise<void> | null = null
  private restartContinuationAttempted = false

  constructor(private readonly deps: {
    readMarker(): string[]
    writeMarker(names: string[]): void
    sessions(): Iterable<RecoverableSession>
    chatIdForSession(name: string): string | null
    /** Already in the target actor, before constructing a Session or launching a backend. */
    skipRestore?(chatId: string, name: string): Promise<boolean>
    sessionFor(chatId: string, name: string): RecoverableSession
    actor: PerKeyActor
    isShuttingDown(): boolean
    log(message: string): void
    logError(event: string, error: unknown): void
    /** Explicit local opt-in for one chat; never replays the previous input. */
    restartContinuation?: {
      chatId: string
      send(session: RecoverableSession): Promise<void>
    }
  }) {}

  /** Must run before the first boot await, including model catalog loading. */
  load(): void {
    if (this.pending) throw new Error('session recovery already loaded')
    this.pending = new Set(this.deps.readMarker())
  }

  /** Also covers a chat first discovered by an inbound event after boot.
   * Transfer intent only after its Session constructor succeeds. */
  transferPending(session: { sessionName: string; requireDaemonRestore(): void }): void {
    if (!this.pending) throw new Error('session recovery not loaded')
    if (!this.pending.has(session.sessionName)) return
    session.requireDaemonRestore()
    this.pending.delete(session.sessionName)
  }

  private currentNames(): string[] {
    const names = new Set(this.pending)
    for (const session of this.deps.sessions()) {
      if (session.shouldRevive()) names.add(session.sessionName)
    }
    return [...names]
  }

  persist(): void {
    // A failed read must never be replaced with an empty startup snapshot.
    if (!this.pending) return
    this.deps.writeMarker(this.shutdownSnapshot ?? this.currentNames())
  }

  /** Call after admitted commands drain, before daemon-owned Session.stop().
   * A user kill in that queue still takes effect; teardown callbacks and even
   * SIGKILL during teardown cannot erase the frozen revival intent. */
  freezeForShutdown(): void {
    if (!this.pending) return
    this.shutdownSnapshot ??= this.currentNames()
    this.persist()
  }

  /** Reserve every chat's FIFO slot synchronously, before opening ingress.
   * Recovery is then included in the actor's normal shutdown drain. */
  enqueue(): Promise<void> {
    if (!this.pending) throw new Error('session recovery not loaded')
    if (this.revival) return this.revival
    if (this.deps.isShuttingDown()) return Promise.resolve()
    const names = [...this.pending]
    this.revival = Promise.all(names.map(name => {
      const chatId = this.deps.chatIdForSession(name)
      if (!chatId) {
        // Keep the unresolved intent for the next boot; do not silently lose
        // a saved conversation because its chat binding is unavailable.
        this.deps.log('session.recovery.binding_missing')
        return Promise.resolve()
      }
      return this.deps.actor.enqueue(chatId, async () => {
        if (this.deps.isShuttingDown()) return
        let session: RecoverableSession | undefined
        try {
          if (this.deps.skipRestore) {
            const skip = await this.deps.skipRestore(chatId, name)
            if (skip) {
              this.pending!.delete(name)
              return
            }
            if (this.deps.isShuttingDown()) return
            // A same-name chat can rebind while the old chat awaits Feishu. Never start the old
            // backend under the new binding or consume the pending intent for its replacement.
            if (this.deps.chatIdForSession(name) !== chatId) {
              this.deps.log('session.recovery.binding_changed')
              return
            }
          }
          session = this.deps.sessionFor(chatId, name)
          const ok = await session.restoreAfterDaemonRestart()
          if (!ok) this.deps.log('session.recovery.did_not_start')
          const continuation = this.deps.restartContinuation
          if (ok && !this.deps.isShuttingDown() && !this.restartContinuationAttempted
            && continuation?.chatId === chatId) {
            // Claim before the write: uncertain submission must not be replayed,
            // even if multiple saved names resolve to the same configured chat.
            this.restartContinuationAttempted = true
            try {
              await continuation.send(session)
              this.deps.log('session.recovery.continuation_submitted')
            } catch (error) {
              this.deps.logError('session.recovery.continuation_failed', error)
            }
          }
        } catch (error) {
          this.deps.logError('session.recovery.failed', error)
        } finally {
          // Once constructed, Session owns failed recovery intent as well as
          // a running process. Construction failure leaves our intent intact.
          if (session) this.pending!.delete(name)
          this.persist()
        }
      })
    })).then(() => { if (names.length) this.deps.log('session.recovery.finished') })
    return this.revival
  }
}
