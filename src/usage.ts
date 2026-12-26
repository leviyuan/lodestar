/**
 * ChatGPT/Codex usage snapshot for the `hi` console panel.
 *
 * Source: Codex app-server `account/read` + `account/rateLimits/read`.
 * This stays on the same auth path as the daemon itself: the user's
 * local `codex login` ChatGPT session.
 */

import type { ChildProcessByStdio } from 'node:child_process'
import { spawn } from 'cross-spawn'
import type { Readable, Writable } from 'node:stream'
import { resolveCodexBin } from './codex-process'
import { buildCodexSpawnPath } from './codex-spawn-path'
import { scrubAgentHostEnv } from './agent-env'
import { terminateProcessTree } from './process-tree'
import { log, logError, logDiagnostic } from './log'
import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'
import { createHash } from 'node:crypto'
import { config } from './config'
import { bindProcessCodexAccount, codexAccounts, DEFAULT_CODEX_ACCOUNT, liveCodexQuotaReaders } from './codex-accounts'
import { getTokenSourceForAccount, type TokenSource } from './token-source'
import { UsageReadCache, UsageReadSupersededError, isUsageAuthError, isUsageRateLimitError, type UsageReadOptions } from './usage-cache'
import { observeCodexAccountEmail } from './codex-account-info'
import { parseCodexCredits, type CodexCredits } from './codex-credits'

const API_TIMEOUT_MS = 10_000

export interface UsageWindow {
  percent: number | null
  resetsAt: Date | null
  durationMins?: number | null
}

/** 额度快照里单个计量桶(read 端点 rateLimitsByLimitId 的一个条目)。 */
export interface UsageBucket {
  limitId: string
  limitName: string | null
  fiveHour: UsageWindow | null
  weekly: UsageWindow | null
  normalModelSlug?: string | null
  rateLimitReachedType?: string | null
  spendControlReached?: boolean | null
  credits?: CodexCredits | null
}

export type UsageSnapshot =
  /** Nothing is signed in: never logged in, logged out, or an API key Lodestar does not use. */
  | { state: 'no_credentials' }
  /** A login is saved but no longer works; only signing in again helps. `reason` keeps the native message. */
  | { state: 'auth_failed'; reason?: string }
  | { state: 'rate_limited' }
  | { state: 'network'; reason?: string }
  | {
      state: 'ok'
      subscriptionType?: string
      /** Native account identity, hashed before it enters scheduling/state. Supports OS keyring auth. */
      accountFingerprint?: string
      /** Permission for ordinary included usage on the main meter, not credit-funded usage. */
      ordinaryUsageAllowed?: boolean
      rateLimitReachedType?: string | null
      spendControlReached?: boolean | null
      /** Consumable credits on the main meter; null means unavailable data, not zero. */
      credits?: CodexCredits | null
      fiveHour: UsageWindow | null
      weekly: UsageWindow | null
      /** read 端点全量桶 map(按服务端 limitId 键控)。权威状态,每次 read 整体替换。 */
      buckets?: UsageBucket[]
      /** 服务端在 read 响应里指定的默认桶 limitId(顶层 rateLimits 指针)。 */
      defaultLimitId?: string
      /** 账号可用的额度重置卡次数；null 表示接口没有返回有效数值。 */
      resetCredits?: number | null
      /** Start of the successful native read attempt; together with fetchedAt bounds transport delay. */
      readStartedAt?: number
      fetchedAt: number
    }

const caches = new Map<string, UsageSnapshot>()
// Startup and footer displays may use the last successful read.
// Keep it separate from the latest result so live quota queries still report failures.
const successfulCaches = new Map<string, Extract<UsageSnapshot, { state: 'ok' }>>()
const usageReads = new UsageReadCache<UsageSnapshot>()

function cacheUsage(accountId: string, snapshot: UsageSnapshot): void {
  if (snapshot.state === 'ok') {
    caches.set(accountId, snapshot)
    successfulCaches.set(accountId, snapshot)
    return
  }
  // A timeout, rate limit, or malformed upstream response must not replace
  // the last usable quota. Keep the failure as the live return value while
  // leaving the display cache intact; authentication/invalidation is handled
  // explicitly below and is allowed to clear it.
  if (snapshot.state === 'no_credentials' || snapshot.state === 'auth_failed') {
    caches.set(accountId, snapshot)
    successfulCaches.delete(accountId)
  } else if (!successfulCaches.has(accountId)) {
    caches.set(accountId, snapshot)
  }
}

export type CodexResetOutcome = 'reset' | 'alreadyRedeemed' | 'nothingToReset' | 'noCredit'
export interface CodexResetResult {
  outcome: CodexResetOutcome
  usage: UsageSnapshot
  cleanupError?: string
}
type CodexResetClient = Pick<AppServerOnce, 'initialize' | 'request' | 'close'>
const resetInFlights = new Map<string, { key: string; promise: Promise<CodexResetResult> }>()

/** One logical redemption keeps its key across transport retries. Never infer the new quota. */
export function consumeCodexResetCredit(
  accountId: string,
  idempotencyKey: string,
  createClient: (accountId: string) => CodexResetClient = id => new AppServerOnce({ accountId: id }),
): Promise<CodexResetResult> {
  if (!accountId || !idempotencyKey.trim()) return Promise.reject(new Error('重置卡请求缺少账号或幂等标识'))
  const pending = resetInFlights.get(accountId)
  if (pending) return pending.key === idempotencyKey ? pending.promise
    : Promise.reject(new Error('该账号正在使用重置卡，请等待结果后再操作'))
  const promise = Promise.resolve().then(async () => {
    const app = createClient(accountId)
    let result: CodexResetResult | undefined
    let failure: unknown
    try {
      await app.initialize('lodestar-codex-reset')
      const account = (await app.request('account/read', {}))?.account
      if (!account || account.type !== 'chatgpt') throw new Error('该账号未登录 ChatGPT 订阅，不能使用重置卡')
      invalidateCodexUsage(accountId)
      let response: any
      try {
        response = await requestCodexControlWithRetry(() => app.request('account/rateLimitResetCredit/consume', { idempotencyKey }), '重置卡请求')
      } catch (error) {
        throw new Error(`重置卡请求未确认结果：${error instanceof Error ? error.message : String(error)}；请用 codex-accounts 核对额度与重置卡次数`, { cause: error })
      } finally {
        // A quota read started during redemption must not restore the pre-reset cache.
        invalidateCodexUsage(accountId)
      }
      if (!['reset', 'alreadyRedeemed', 'nothingToReset', 'noCredit'].includes(response?.outcome)) {
        throw new Error(`Codex 重置卡返回未知结果：${JSON.stringify(response)}；请用 codex-accounts 核对后再操作`)
      }
      const generation = usageGenerations.get(accountId)
      let usage: UsageSnapshot
      try {
        usage = await usageReads.read(accountId, async () => {
          // The reset week is stamped from the server's read time; activation needs the real read interval.
          let readStartedAt: number | undefined
          const response = await requestCodexQuotaWithRetry(() => {
            readStartedAt = Date.now()
            return app.request('account/rateLimits/read', {})
          })
          return snapshotFromReadResponse(response, account.planType, readStartedAt)
        })
      } catch (error) {
        usage = { state: 'network', reason: error instanceof Error ? error.message : String(error) }
      }
      if (usageGenerations.get(accountId) !== generation) usage = SUPERSEDED_USAGE
      else cacheUsage(accountId, usage)
      if (usage.state !== 'ok') logDiagnostic('codex reset quota refresh failed', { reason: usage.state })
      result = { outcome: response.outcome, usage }
    } catch (error) {
      failure = error
      logError('codex quota reset failed', error)
    }
    try { await app.close() }
    catch (error) {
      const message = `控制连接关闭失败：${error instanceof Error ? error.message : String(error)}`
      logError('codex quota reset connection close failed', error)
      // Preserve a confirmed redemption even if cleanup fails, so the receipt cannot suggest using another card.
      if (result) result.cleanupError = message
      else throw new AggregateError([failure, error], `${String(failure)}；${message}`)
    }
    if (!result) throw failure
    return result
  }).finally(() => { if (resetInFlights.get(accountId)?.promise === promise) resetInFlights.delete(accountId) })
  resetInFlights.set(accountId, { key: idempotencyKey, promise })
  return promise
}

export class AppServerOnce extends EventEmitter {
  private proc: ChildProcessByStdio<Writable, Readable, Readable>
  private buf = ''
  private decoder = new StringDecoder('utf8')
  private flushedTail = false
  private nextId = 1
  private alive = true
  private exitPromise: Promise<void>
  private resolveExit!: () => void
  private pending = new Map<number, {
    resolve: (v: any) => void
    reject: (e: Error) => void
    method: string
    timer: ReturnType<typeof setTimeout>
  }>()

  constructor(opts: { accountId?: string; env?: Record<string, string | undefined>; args?: string[]; bin?: string; login?: boolean; cwd?: string } = {}) {
    super()
    const accountId = opts.accountId ?? DEFAULT_CODEX_ACCOUNT
    // Account/model control RPCs do not need plugins or apps. Disable their
    // startup work only in this process; task processes keep native features.
    this.proc = spawn(opts.bin ?? resolveCodexBin(), ['app-server', '--listen', 'stdio://', ...(opts.args ?? codexAccounts.cliArgs(accountId)),
      '-c', 'features.plugins=false', '-c', 'features.apps=false'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      cwd: opts.cwd,
      // Same host-variable scrub and Node PATH resolution as the Codex task process; the account home is set afterwards.
      env: opts.env ?? codexAccounts.env(accountId, scrubAgentHostEnv({
        ...process.env,
        PATH: buildCodexSpawnPath(),
        ...config.codex.env,
      }), true, opts.login),
    }) as ChildProcessByStdio<Writable, Readable, Readable>
    this.exitPromise = new Promise(resolve => { this.resolveExit = resolve })
    this.proc.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk))
    // Native stderr may contain account data; protocol/exit failures retain safe diagnostics.
    this.proc.stderr.resume()
    this.proc.on('error', error => this.finish(new Error(`codex app-server spawn failed: ${error.message}`)))
    this.proc.stdin.on('error', error => {
      logError('codex control input failed', error)
      this.emit('protocolError', error)
    })
    // Drain stdout before rejecting requests; exit can precede buffered JSON-RPC responses.
    this.proc.on('close', (code, signal) => {
      this.finish(new Error(`codex app-server exited code=${code} signal=${signal}`))
    })
    // Quota/model probes can refresh auth too; deletion must wait for their native process to close.
    bindProcessCodexAccount(this, accountId)
  }

  private finish(error: Error): void {
    if (!this.alive) return
    // Child `close` guarantees stdio has drained, but the final JSON record is
    // not required to end with a newline (CodexProcess flushes the same tail).
    // Settle it before rejecting whatever is left.
    this.flushStdoutTail()
    this.alive = false
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error(`${error.message}; pending ${p.method} id=${id}`))
    }
    this.pending.clear()
    this.resolveExit()
    this.emit('exit')
    this.emit('closed', error)
  }

  private onStdout(chunk: Buffer): void {
    this.onStdoutText(this.decoder.write(chunk))
  }

  /** Feed the decoder's remaining bytes and one synthetic delimiter so a final
   * record without a trailing newline is still parsed once. */
  private flushStdoutTail(): void {
    if (this.flushedTail) return
    this.flushedTail = true
    this.onStdoutText(this.decoder.end())
    this.onStdoutText('\n')
  }

  private onStdoutText(text: string): void {
    this.buf += text
    let nl: number
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim()
      this.buf = this.buf.slice(nl + 1)
      if (!line) continue
      let msg: any
      try { msg = JSON.parse(line) } catch { this.emit('protocolError', new Error('Codex app-server returned invalid JSON')); continue }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        this.emit('protocolError', new Error('Codex app-server returned invalid RPC object'))
        continue
      }
      const hasId = Object.prototype.hasOwnProperty.call(msg, 'id')
      if (typeof msg.method === 'string') {
        if (!hasId) this.emit('notification', msg.method, msg.params)
        else {
          // Server request IDs are a different namespace. Never consume a pending client read with the same ID.
          log('codex control request unsupported')
          this.proc.stdin.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: `Unsupported server request: ${msg.method}` } }) + '\n')
        }
        continue
      }
      if (!hasId || (!Object.prototype.hasOwnProperty.call(msg, 'result') && !Object.prototype.hasOwnProperty.call(msg, 'error'))) {
        this.emit('protocolError', new Error('Codex app-server returned an incomplete RPC response'))
        continue
      }
      const pending = this.pending.get(msg.id)
      if (!pending) continue
      this.pending.delete(msg.id)
      clearTimeout(pending.timer)
      if (msg.error) pending.reject(new Error(rpcErrorText(msg.error)))
      else pending.resolve(msg.result)
    }
  }

  async initialize(name: string): Promise<void> {
    await this.request('initialize', { clientInfo: { name, version: '0.0.0' },
      capabilities: { experimentalApi: true, requestAttestation: false } })
    await new Promise<void>((resolve, reject) => {
      this.proc.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n', error => error ? reject(error) : resolve())
    })
  }

  isAlive(): boolean { return this.alive }

  request(method: string, params: any, timeoutMs = API_TIMEOUT_MS): Promise<any> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      if (!this.alive) {
        reject(new Error(`codex app-server is not alive; cannot request ${method}`))
        return
      }
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`codex app-server ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, method, timer })
      try {
        this.proc.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => {
          if (!error) return
          const pending = this.pending.get(id)
          if (!pending) return
          this.pending.delete(id)
          clearTimeout(pending.timer)
          pending.reject(new Error(`codex app-server write failed for ${method}: ${error.message}`))
        })
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async close(timeoutMs = 2000): Promise<void> {
    if (!this.alive) return
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
      if (!await this.waitForExit(timeoutMs)) throw new Error('codex app-server stdio did not close after exit')
      return
    }
    if (!terminateProcessTree(this.proc, 'SIGTERM') && !this.proc.kill('SIGTERM')) {
      throw new Error('codex app-server rejected SIGTERM')
    }
    const exited = await this.waitForExit(timeoutMs)
    if (exited) return
    if (!terminateProcessTree(this.proc, 'SIGKILL') && !this.proc.kill('SIGKILL')) {
      throw new Error('codex app-server rejected SIGKILL')
    }
    const killed = await this.waitForExit(timeoutMs)
    if (!killed) throw new Error(`codex app-server did not exit after SIGKILL (${timeoutMs}ms)`)
  }
  private async waitForExit(timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([this.exitPromise.then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) })])
    } finally { if (timer !== undefined) clearTimeout(timer) }
  }
}

/** Control errors reach the user (cards, `md`), so show the native message instead of the raw RPC object. */
function rpcErrorText(error: any): string {
  if (typeof error?.message !== 'string' || !error.message.trim()) return JSON.stringify(error)
  const details = [...(error.code === undefined ? [] : [`code ${error.code}`]), ...(error.data == null ? [] : [JSON.stringify(error.data)])]
  return error.message + (details.length ? ` (${details.join(', ')})` : '')
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)
    p.then(v => { clearTimeout(timer); resolve(v) }, e => { clearTimeout(timer); reject(e) })
  })
}

function validPct(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null
}

function windowFromRateLimit(w: any): UsageWindow | null {
  if (!w) return null
  return {
    percent: validPct(w.usedPercent),
    resetsAt: typeof w.resetsAt === 'number' ? new Date(w.resetsAt * 1000) : null,
    durationMins: typeof w.windowDurationMins === 'number' ? w.windowDurationMins : null,
  }
}

/** 按接口实际返回的时长归类：短窗归 fiveHour，长窗归 weekly；
 * 时长不能区分两个窗口时保留 primary/secondary 位置，不创建未返回的窗口。 */
function classifyWindows(limits: any): { fiveHour: UsageWindow | null; weekly: UsageWindow | null } {
  const primary = windowFromRateLimit(limits?.primary)
  const secondary = windowFromRateLimit(limits?.secondary)
  const isShort = (w: UsageWindow | null): boolean =>
    w?.durationMins != null && w.durationMins > 0 && w.durationMins <= 720
  const isLong = (w: UsageWindow | null): boolean =>
    w?.durationMins != null && w.durationMins > 720
  if (isShort(primary) && isLong(secondary)) return { fiveHour: primary, weekly: secondary }
  if (isShort(secondary) && isLong(primary)) return { fiveHour: secondary, weekly: primary }
  if (isShort(secondary) && !primary) return { fiveHour: secondary, weekly: null }
  if (isLong(primary) && !secondary) return { fiveHour: null, weekly: primary }
  if (isLong(secondary) && !primary) return { fiveHour: null, weekly: secondary }
  // 时长缺失或均为短窗:按位置(primary=5h 档,secondary=周)
  return { fiveHour: primary, weekly: secondary }
}

/** read 端点响应 → 桶列表。空形态(has neither window)跳过,保持 map 干净。 */
function bucketsFromReadResponse(limitsRes: any): { buckets: UsageBucket[]; defaultLimitId: string | undefined } {
  const byId = limitsRes?.rateLimitsByLimitId
  const entryList: [string, any][] = byId && typeof byId === 'object'
    ? Object.entries(byId)
    : limitsRes?.rateLimits ? [[limitsRes.rateLimits.limitId ?? 'codex', limitsRes.rateLimits]] : []
  const buckets: UsageBucket[] = []
  for (const [id, raw] of entryList) {
    const { fiveHour, weekly } = classifyWindows(raw)
    if (!fiveHour && !weekly) continue
    buckets.push({ limitId: id, limitName: raw?.limitName ?? null, fiveHour, weekly,
      normalModelSlug: raw?.normalModelSlug ?? null,
      rateLimitReachedType: raw?.rateLimitReachedType ?? null,
      spendControlReached: raw?.spendControlReached ?? null,
      credits: parseCodexCredits(raw?.credits) })
  }
  return { buckets, defaultLimitId: limitsRes?.rateLimits?.limitId ?? undefined }
}

async function fetchUsage(accountId: string): Promise<UsageSnapshot> {
  const revision = codexAccounts.revision(accountId)
  const app = new AppServerOnce({ accountId })
  try {
    await app.initialize('lodestar-usage')

    const accountRes = await withTimeout(app.request('account/read', {}), API_TIMEOUT_MS)
    const account = accountRes?.account
    observeCodexAccountEmail(accountId, account, revision)
    // An expired login that can no longer be refreshed reads as "no account", but it is still saved on this device.
    if (!account) return { state: codexAccounts.hasSavedLogin(accountId) ? 'auth_failed' : 'no_credentials' }
    if (account.type !== 'chatgpt') return { state: 'no_credentials' }

    let readStartedAt: number | undefined
    const limitsRes = await requestCodexQuotaWithRetry(() => {
      readStartedAt = Date.now()
      return app.request('account/rateLimits/read', {})
    })
    return snapshotFromReadResponse(limitsRes, account.planType, readStartedAt)
  } catch (e: any) {
    logError('codex quota read failed', e)
    if (isUsageAuthError(e)) return authFailure(e)
    if (isUsageRateLimitError(e)) return { state: 'rate_limited' }
    return { state: 'network', reason: e?.message ?? String(e) }
  } finally {
    await app.close()
  }
}

/** read 端点响应 → 权威快照。默认桶跟随服务端顶层 rateLimits 指针;
 * 桶 map 整体替换(OpenAI 加/删桶自动跟上)。 */
export function snapshotFromReadResponse(limitsRes: any, planType?: string | null, readStartedAt?: number): UsageSnapshot {
  const { buckets, defaultLimitId } = bucketsFromReadResponse(limitsRes)
  // Without a default pointer a single bucket is the main quota. Otherwise the main bucket
  // must be the one the server names: an additional model bucket never stands in for it.
  const def = buckets.find(b => b.limitId === defaultLimitId)
    ?? (defaultLimitId === undefined && buckets.length === 1 ? buckets[0] : undefined)
  if (!def) return { state: 'network', reason: 'empty rate limit response' }
  const quotaPlanType = limitsRes?.rateLimits?.planType
  const subscriptionType = quotaPlanType ?? planType ?? undefined
  const accountFingerprint = typeof limitsRes?.accountId === 'string' && limitsRes.accountId
    ? createHash('sha256').update(limitsRes.accountId).digest('hex') : undefined
  return {
    state: 'ok',
    subscriptionType,
    ...(accountFingerprint ? { accountFingerprint } : {}),
    ...(typeof limitsRes?.ordinaryUsageAllowed === 'boolean' ? { ordinaryUsageAllowed: limitsRes.ordinaryUsageAllowed } : {}),
    rateLimitReachedType: def.rateLimitReachedType,
    spendControlReached: def.spendControlReached,
    credits: def.credits,
    fiveHour: def.fiveHour,
    weekly: def.weekly,
    buckets,
    defaultLimitId: def.limitId,
    resetCredits: Number.isInteger(limitsRes?.rateLimitResetCredits?.availableCount) && limitsRes.rateLimitResetCredits.availableCount >= 0
      ? limitsRes.rateLimitResetCredits.availableCount : null,
    ...(readStartedAt !== undefined ? { readStartedAt } : {}), fetchedAt: Date.now(),
  }
}

function authFailure(error: unknown): UsageSnapshot {
  return { state: 'auth_failed', reason: error instanceof Error ? error.message : String(error) }
}
/** The account was signed in to, deleted or reset while this read was on its way: it says nothing about the login. */
const SUPERSEDED_USAGE: UsageSnapshot = { state: 'network', reason: '额度读取所属连接或账号已变化' }

/** 最近一次可用额度；瞬态失败不覆盖成功快照，认证失效仍返回失败态。 */
export function peekUsage(accountId = DEFAULT_CODEX_ACCOUNT): UsageSnapshot | null {
  return caches.get(accountId) ?? null
}

/** Last successful read for startup scheduling and footer displays. */
export function peekSuccessfulUsage(accountId = DEFAULT_CODEX_ACCOUNT): Extract<UsageSnapshot, { state: 'ok' }> | null {
  return successfulCaches.get(accountId) ?? null
}

/** Bind a closing footer to its account; login, deletion or quota reset invalidates the reader. */
export function captureCodexUsageCache(accountId = DEFAULT_CODEX_ACCOUNT) {
  const generation = usageGenerations.get(accountId) ?? 0
  return {
    accountId,
    read: () => (usageGenerations.get(accountId) ?? 0) === generation ? peekSuccessfulUsage(accountId) : null,
  }
}

export function readUsage(accountId = DEFAULT_CODEX_ACCOUNT, options: Pick<UsageReadOptions, 'force'> = {}): Promise<UsageSnapshot> {
  const generation = usageGenerations.get(accountId) ?? 0
  let live = liveCodexQuotaReaders(accountId)[0]
  let revision: string | undefined
  const ownsRead = () => !live || live.isCurrent() && (revision === undefined || codexAccounts.revision(accountId) === revision)
  const isCurrent = () => (usageGenerations.get(accountId) ?? 0) === generation && ownsRead()
  return usageReads.read(accountId, async () => {
    try {
      // A selected connection may not fall back to cold startup after exit.
      // If none existed, include a process registered while this call was queued.
      live ??= liveCodexQuotaReaders(accountId)[0]
      if (live) {
        revision = codexAccounts.revision(accountId)
        const reader = live.reader
        return await fetchUsageFromConnection(() => reader.readRateLimits(), isCurrent)
      }
      return await fetchUsage(accountId)
    }
    catch (error) {
      if (!(error instanceof UsageReadSupersededError)) logError('codex quota fetch failed', error)
      throw error
    }
  }, { force: options.force, isCurrent }).then((snapshot): UsageSnapshot => {
      if ((usageGenerations.get(accountId) ?? 0) !== generation || !ownsRead()) return SUPERSEDED_USAGE
      cacheUsage(accountId, snapshot)
      return snapshot
    }, (error): UsageSnapshot => {
      if ((usageGenerations.get(accountId) ?? 0) !== generation) return SUPERSEDED_USAGE
      const snapshot: UsageSnapshot = isUsageAuthError(error) ? authFailure(error)
        : isUsageRateLimitError(error) ? { state: 'rate_limited' }
        : { state: 'network', reason: String(error) }
      if (!(error instanceof UsageReadSupersededError) && ownsRead()) cacheUsage(accountId, snapshot)
      return snapshot
    })
}

/** Query for a user-visible panel while retaining the last successful quota on transient failure. */
export async function readUsageForDisplay(accountId = DEFAULT_CODEX_ACCOUNT): Promise<UsageSnapshot> {
  return peekUsage(accountId) ?? codexUsageFromCatalog(getTokenSourceForAccount('codex-sub', accountId))
}

/** What an account without any cached quota shows. The model catalog is read with the same login, and its failure
 * clears the quota cache, so its error is what tells a dead or missing login from a read that is still pending. */
export function codexUsageFromCatalog(source: TokenSource | undefined): UsageSnapshot {
  const error = source?.modelCatalogState?.error
  if (source && !source.enabled) {
    return !error || isUsageAuthError(error) ? { state: 'no_credentials' } : { state: 'network', reason: error }
  }
  if (error && isUsageAuthError(error)) return { state: 'auth_failed', reason: error }
  return { state: 'network', reason: '额度缓存尚未就绪，后台刷新中' }
}

/** 用现有连接刷新额度；请求失败返回 null 并记录安全诊断。
 * 成功快照另存供启动与页脚使用，页脚沿用原额度格式。 */
export function refreshUsageFromConnection(
  request: (method: string, params: any) => Promise<any>, accountId = DEFAULT_CODEX_ACCOUNT,
  options: UsageReadOptions = {},
): Promise<UsageSnapshot | null> {
  const generation = usageGenerations.get(accountId) ?? 0
  const isCurrent = () => (usageGenerations.get(accountId) ?? 0) === generation && (options.isCurrent?.() ?? true)
  return usageReads.read(accountId, async () => {
    try {
      return await fetchUsageFromConnection(() => request('account/rateLimits/read', {}), isCurrent)
    } catch (error) {
      if (!(error instanceof UsageReadSupersededError)) logError('codex live quota refresh failed', error)
      throw error
    }
  }, { force: options.force, isCurrent }).then((snap) => {
      if (!isCurrent()) return null
      cacheUsage(accountId, snap)
      return snap
    })
    .catch((e: any) => {
      if (!(e instanceof UsageReadSupersededError) && isCurrent()) {
        if (isUsageAuthError(e)) {
          caches.set(accountId, authFailure(e))
          successfulCaches.delete(accountId)
        } else if (!successfulCaches.has(accountId)) {
          caches.set(accountId, { state: isUsageRateLimitError(e) ? 'rate_limited' : 'network', reason: String(e) })
        }
      }
      return null
    })
}

async function fetchUsageFromConnection(request: () => Promise<any>, isCurrent: () => boolean): Promise<UsageSnapshot> {
  let readStartedAt: number | undefined
  const response = await requestCodexQuotaWithRetry(async () => {
    if (!isCurrent()) throw new UsageReadSupersededError()
    readStartedAt = Date.now()
    try { return await request() }
    catch (error) {
      if (!isCurrent()) throw new UsageReadSupersededError()
      throw error
    }
  })
  if (!isCurrent()) throw new UsageReadSupersededError()
  const snapshot = snapshotFromReadResponse(response, undefined, readStartedAt)
  if (snapshot.state !== 'ok') logDiagnostic('codex live quota refresh failed', { reason: snapshot.state })
  return snapshot
}

const usageGenerations = new Map<string, number>()
let usageRevision = 0
export function codexUsageCacheRevision(): number { return usageRevision }
export function invalidateCodexUsage(accountId: string): void {
  usageRevision++
  usageGenerations.set(accountId, (usageGenerations.get(accountId) ?? 0) + 1)
  caches.delete(accountId)
  successfulCaches.delete(accountId)
  usageReads.invalidate(accountId)
}

/** The account's quota was just changed by a request of ours. Reads that began before it
 * are superseded and their freshness and failure cooldown are dropped, so the next read
 * is a real one. Unlike invalidation, the last successful snapshot stays: if that read
 * fails, selection, `hi` and the activation scan still see the account's quota. */
export function supersedeCodexUsageReads(accountId: string): void {
  usageRevision++
  usageGenerations.set(accountId, (usageGenerations.get(accountId) ?? 0) + 1)
  usageReads.invalidate(accountId)
}

function requestCodexQuotaWithRetry<T>(request: () => Promise<T>): Promise<T> {
  return requestCodexControlWithRetry(request, '额度查询')
}

/** Spacing between Codex control retries; tests replace `wait` to observe the delays without sleeping. */
export const codexControlRetryTiming = {
  wait: (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms)),
}

/** 网络抖动重试同一个 Codex 控制请求；命中限流立即返回，不把限流继续打成重试风暴。 */
export async function requestCodexControlWithRetry<T>(request: () => Promise<T>, operation = '额度查询'): Promise<T> {
  const delays = [1000, 4000]
  for (let attempt = 0; ; attempt++) {
    try { return await withTimeout(request(), API_TIMEOUT_MS) }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (isUsageAuthError(error)) throw error
      if (isUsageRateLimitError(error)) throw error
      const transient = /error sending request|timed? ?out|timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|connection (?:reset|closed)|\b(?:502|503|504)\b/i.test(message)
      if (!transient) throw error
      if (attempt >= delays.length) throw new Error(`Codex ${operation}失败（已尝试 ${attempt + 1} 次）：${message}`, { cause: error })
      await codexControlRetryTiming.wait(delays[attempt])
    }
  }
}
