import { existsSync, readFileSync } from 'node:fs'
import { codexAccounts, codexLoginCommand, codexLoginExpired, DEFAULT_CODEX_ACCOUNT, isCodexLoginPending, type CodexAccount } from './codex-accounts'
import { peekSuccessfulUsage, readUsage, readUsageForDisplay, type UsageSnapshot, type UsageWindow } from './usage'
import { codexModelQuota, codexQuotaMeter, codexWeekUsedSince, compareCodexQuota, rankCodexQuota, type CodexQuotaRank } from './codex-quota'
import { getTokenSourceForAccount, tokenSourceRuntimeModel, type TokenSource } from './token-source'
import type { AgentReasoningEffort } from './agent-process'
import { CODEX_QUOTA_BLOCKS_FILE } from './paths'
import { writeJsonStateAtomic } from './state-store'
import { codexCreditsReplenished, parseCodexCredits, type CodexCredits } from './codex-credits'
import { logError } from './log'

export interface CodexAccountCandidate extends CodexQuotaRank {
  account: CodexAccount
  usage: UsageSnapshot | null
  identity: string
  duplicateOf?: string
}
export interface CodexAccountDecision {
  selected: CodexAccountCandidate | null
  candidates: CodexAccountCandidate[]
  retryAt?: number
}
interface Block {
  key: string
  identity: string
  meter: string
  blockedAt?: number
  credits?: CodexCredits | null
  creditsObservedAt?: number
  windows: Array<{ kind: 'fiveHour' | 'weekly'; percent: number | null; reset: number | null }>
}
export interface CodexSelectionOptions {
  model: string
  effort?: AgentReasoningEffort
  preferred?: string | null
  signal?: AbortSignal
  /** Launch from the last successful cached quota if possible; all reads share the same cooldown. */
  preferCachedUsage?: boolean
  /** One task-start fallback, or accounts whose observed reset time just arrived.
   * Ordinary quota-wait iterations must not opt into network I/O. */
  refreshUsage?: true | readonly string[]
  /** Native quota error from a manually chosen process whose quota had not been read. Only used once. */
  failedAccountId?: string
}

/** Shared by main sessions and workers. Only hashes/limit observations enter the private block file. */
export class CodexAccountScheduler {
  // Like quota caches, these observations live only in this daemon. Restarting reads a new native snapshot.
  private readonly lastUses = new Map<string, number>()

  constructor(private readonly deps: {
    accounts: () => CodexAccount[]
    usage: (id: string) => Promise<UsageSnapshot>
    refreshUsage?: (id: string) => Promise<UsageSnapshot>
    cachedUsage: (id: string) => UsageSnapshot | null
    identity: (id: string) => string | null
    compatible: (id: string, model: string, effort?: AgentReasoningEffort) => Promise<string | null>
    pendingLogin: (id: string) => boolean
    now: () => number
    stateFile: string
  }) {}

  /** Real foreground or activation usage; never merely viewing/selecting an account. */
  recordUsage(accountId: string, model: string, observed?: UsageSnapshot): void {
    const usage = observed ?? this.deps.cachedUsage(accountId)
    // A manual launch may not have queried quota yet; its first read will observe the running window.
    if (usage?.state !== 'ok') return
    // Called from a process event listener: an unreadable auth.json must not escape into the emitter.
    // Losing one observation only weakens the redundant-activation guard for this week.
    try {
      const identity = usage.accountFingerprint ?? this.deps.identity(accountId)
      if (!identity) return
      this.lastUses.set(JSON.stringify([identity, codexQuotaMeter(usage, model)]), this.deps.now())
    } catch (error) {
      logError('codex account usage record failed', error)
    }
  }

  weekWasUsed(identity: string, usage: Extract<UsageSnapshot, { state: 'ok' }>, model: string): boolean {
    const usedAt = this.lastUses.get(JSON.stringify([identity, codexQuotaMeter(usage, model)]))
    return usedAt !== undefined && codexWeekUsedSince(usage, model, usedAt)
  }

  private blocks(): Block[] {
    if (!existsSync(this.deps.stateFile)) return []
    const data = JSON.parse(readFileSync(this.deps.stateFile, 'utf8'))
    if (data?.version !== 1 || !Array.isArray(data.blocks) || data.blocks.some((b: any) =>
      typeof b?.key !== 'string' || typeof b?.identity !== 'string' || typeof b?.meter !== 'string' || !Array.isArray(b?.windows)
      || (b.credits != null && (!parseCodexCredits(b.credits)
        || (b.credits.balance !== null && !Number.isFinite(b.credits.balance))))
      || (b.creditsObservedAt !== undefined && !Number.isFinite(b.creditsObservedAt))
      || b.windows.some((w: any) => !['fiveHour', 'weekly'].includes(w?.kind)
        || (w.percent !== null && !Number.isFinite(w.percent)) || (w.reset !== null && !Number.isFinite(w.reset))))) {
      throw new Error('Codex 额度耗尽记录格式无效')
    }
    return data.blocks
  }

  block(candidate: CodexAccountCandidate, model: string): void {
    if (!candidate.usage) throw new Error('未读取额度，不能记录耗尽窗口')
    const quota = candidate.usage.state === 'ok' ? codexModelQuota(candidate.usage, model) : null
    const windows = (['fiveHour', 'weekly'] as const).flatMap(kind => {
      const w = quota?.[kind]
      return w ? [{ kind, percent: w.percent, reset: w.resetsAt?.getTime() ?? null }] : []
    })
    const meter = codexQuotaMeter(candidate.usage, model)
    const key = JSON.stringify([candidate.identity, meter])
    const blocks = this.blocks().filter(b => b.key !== key)
    blocks.push({ key, identity: candidate.identity, meter, windows, credits: quota?.credits ?? null, blockedAt: this.deps.now() })
    writeJsonStateAtomic(this.deps.stateFile, { version: 1, blocks })
  }

  async choose(opts: CodexSelectionOptions): Promise<CodexAccountDecision> {
    opts.signal?.throwIfAborted()
    const accounts = this.deps.accounts()
    if (opts.preferred) {
      const account = accounts.find(a => a.id === opts.preferred)
      if (!account) throw new Error(`指定 Codex 账号不存在：${opts.preferred}`)
      return { selected: { account, identity: `record:${account.id}`, usage: null, state: 'manual',
        score: null, shares: null, remaining: null, hours: null }, candidates: [] }
    }
    // Cached and live quota passes belong to one decision. Recheck each account's catalog only once.
    const checkedModels = new Map<string, Promise<string | null>>()
    if (opts.preferCachedUsage || opts.refreshUsage) {
      const cached = await this.chooseAutomatic(accounts, opts, true, checkedModels)
      if (cached.selected) return cached
    }
    return this.chooseAutomatic(accounts, opts, false, checkedModels)
  }

  private async chooseAutomatic(accounts: CodexAccount[], opts: CodexSelectionOptions, cached: boolean,
    checkedModels: Map<string, Promise<string | null>>): Promise<CodexAccountDecision> {
    opts.signal?.throwIfAborted()
    const rows = await Promise.all(accounts.map(async account => {
      let usage: UsageSnapshot | null
      let reason: string | null = null
      let identity: string = `record:${account.id}`
      if (this.deps.pendingLogin(account.id)) {
        usage = { state: 'network', reason: '正在登录' }
      } else {
        try {
          const refresh = opts.refreshUsage === true || Array.isArray(opts.refreshUsage) && opts.refreshUsage.includes(account.id)
          usage = cached ? this.deps.cachedUsage(account.id)
            : refresh && this.deps.refreshUsage ? await this.deps.refreshUsage(account.id) : await this.deps.usage(account.id)
          const fingerprint = usage?.state === 'ok' ? usage.accountFingerprint ?? this.deps.identity(account.id) : null
          if (fingerprint) identity = fingerprint
          else if (usage?.state === 'ok') reason = '账号身份 MISS'
          if (usage?.state === 'ok' && !reason) {
            let checked = checkedModels.get(account.id)
            if (!checked) {
              checked = this.deps.compatible(account.id, opts.model, opts.effort)
              checkedModels.set(account.id, checked)
            }
            reason = await checked
          }
        } catch (error) { usage = { state: 'network', reason: String(error) } }
      }
      return { account, usage, identity, reason }
    }))
    opts.signal?.throwIfAborted()
    const failed = opts.failedAccountId && rows.find(r => r.account.id === opts.failedAccountId)
    if (failed && failed.usage?.state === 'ok') this.block({ account: failed.account, usage: failed.usage, identity: failed.identity,
      ...rankCodexQuota(failed.usage, opts.model, this.deps.now(), opts.effort) }, opts.model)
    // Read after network awaits so concurrent exhaustion reports cannot be overwritten.
    const blocks = this.blocks()
    const now = this.deps.now()
    const recovered = new Set<string>()
    const observations = new Map<string, Block>()
    const seen = new Map<string, string>()
    const candidates = rows.map(({ account, usage, identity, reason }): CodexAccountCandidate => {
      let rank = rankCodexQuota(usage ?? { state: 'network', reason: '尚无额度缓存' }, opts.model, now, opts.effort)
      if (reason) rank = { ...rank, state: 'miss', score: null, reason }
      // These two are settled by signing in, so name the command for this very account.
      if (usage?.state === 'auth_failed') rank.reason = codexLoginExpired(account, usage.reason)
      else if (usage?.state === 'no_credentials') rank.reason = `未登录，发送 ${codexLoginCommand(account)} 登录`
      const duplicateOf = seen.get(identity)
      seen.set(identity, duplicateOf ?? account.name)
      if (duplicateOf) rank = { ...rank, state: 'miss', score: null, reason: `重复账号：${duplicateOf}` }
      const meter = usage?.state === 'ok' ? codexQuotaMeter(usage, opts.model) : null
      const block = blocks.find(b => (b.identity === identity || b.identity === `record:${account.id}`) && b.meter === meter)
      if (block && usage?.state === 'ok' && !duplicateOf) {
        const quota = codexModelQuota(usage, opts.model)
        // Cached observations may predate the native failure; only a fresh read can clear it.
        const readAt = usage.readStartedAt ?? usage.fetchedAt
        const fresh = readAt > (block.blockedAt ?? 0)
        const freshCredits = fresh && readAt > (block.creditsObservedAt ?? 0)
        const replenished = freshCredits && codexCreditsReplenished(block.credits, quota.credits)
        // A window that had already reset when the block was written came from an older cached read;
        // it describes a previous window, so neither its reset nor its percentage is recovery evidence.
        // Only a fresh window that started after the block proves the exhausted window rolled over.
        const blockedAt = block.blockedAt
        const staleAtBlock = (old: Block['windows'][number]) =>
          blockedAt !== undefined && old.reset !== null && old.reset <= blockedAt
        const startedAfterBlock = (old: Block['windows'][number], w: UsageWindow) => {
          if (blockedAt === undefined || w.percent === null || w.resetsAt === null) return false
          const reset = w.resetsAt.getTime()
          if (w.durationMins != null && w.durationMins > 0) return reset - w.durationMins * 60_000 > blockedAt
          // The protocol may omit the duration. A window that started after the block is separated from the
          // stale reset by at least the whole window current at the block, and it has at most one window
          // left, so its remaining time cannot exceed the time since the stale reset. A longer remaining time
          // proves it is still the window current at the block; otherwise treat it as rolled over rather than
          // block an extra cycle (before this rule, any fresh read cleared such a block).
          return old.reset !== null && reset - readAt <= readAt - old.reset
        }
        const resetObserved = fresh && rank.funding !== 'credits' && block.windows.some(old => {
          const w = quota[old.kind]
          // A successful read can remove a limit; do not wait for that absent window to reset.
          if (w === null) return true
          if (staleAtBlock(old)) return !!w && startedAfterBlock(old, w)
          return w && w.percent !== null && ((old.percent !== null && w.percent < old.percent)
            || (old.reset !== null && old.reset <= now && (w.resetsAt?.getTime() ?? 0) > old.reset))
        })
        if (rank.state === 'ready') {
          if (resetObserved || replenished) recovered.add(block.key)
          else {
            const reset = Math.min(...block.windows.map(window => window.reset)
              .filter((value): value is number => value !== null && Number.isFinite(value) && value > now))
            rank = { ...rank, state: 'exhausted', score: null, reason: '上次请求已确认额度耗尽，等待接口确认恢复',
              ...(Number.isFinite(reset) ? { retryAt: reset } : {}) }
          }
        }
        // Observe an actually depleted balance before a later, possibly smaller replenishment.
        // Unknown credit data never erases the last observation or becomes a zero baseline.
        let observed: Block | undefined
        if (!recovered.has(block.key) && freshCredits && !replenished && quota.credits != null) {
          observed = { ...block, credits: quota.credits, creditsObservedAt: readAt }
        }
        // A fresh read of the window that was current at the block replaces the stale baseline.
        // A window without a reset time could never prove recovery later, so it stays stale and is re-read.
        const baseline = (old: Block['windows'][number]) => {
          const w = quota[old.kind]
          return staleAtBlock(old) && w && w.resetsAt !== null && !startedAfterBlock(old, w) ? w : null
        }
        if (!recovered.has(block.key) && fresh && block.windows.some(baseline)) {
          observed = { ...(observed ?? block), windows: block.windows.map(old => {
            const w = baseline(old)
            return w ? { kind: old.kind, percent: w.percent, reset: w.resetsAt!.getTime() } : old
          }) }
        }
        if (observed) observations.set(block.key, observed)
      }
      return { account, usage, identity, ...rank, ...(duplicateOf ? { duplicateOf } : {}) }
    })
    if (recovered.size || observations.size) writeJsonStateAtomic(this.deps.stateFile, {
      version: 1, blocks: blocks.filter(b => !recovered.has(b.key)).map(b => observations.get(b.key) ?? b),
    })
    const ready = candidates.filter(c => c.state === 'ready')
    ready.sort(compareCodexQuota)
    const selected = ready[0] ?? null
    const exhausted = candidates.filter(c => c.state === 'exhausted' || c.state === 'waiting')
    const retryAt = exhausted.length ? Math.min(...exhausted.map(c => c.retryAt ?? now + 60_000)) : undefined
    return { selected, candidates, ...(retryAt !== undefined ? { retryAt } : {}) }
  }
}

function modelCatalogMismatch(source: TokenSource, model: string, effort?: AgentReasoningEffort): string | null {
  const entry = tokenSourceRuntimeModel(source, model)
  if (!entry) return `模型目录缺少 ${model}`
  if (entry.unavailableReason) return `${model} 不可用：${entry.unavailableReason}`
  if (effort && !entry.efforts.includes(effort)) {
    return `${model} 缺少推理档位 ${effort}（目录档位：${entry.efforts.join('、') || 'MISS'}）`
  }
  return null
}

/** Automatic selection reads only the account's committed catalog, even during a refresh. */
export async function checkCodexModelCompatibility(source: TokenSource, model: string,
  effort?: AgentReasoningEffort, _now = Date.now()): Promise<string | null> {
  if (!source.enabled || source.modelCatalogState?.status !== 'ready') {
    return `模型目录查询失败：${source.modelCatalogState?.error ?? (source.enabled ? '模型目录 MISS' : '订阅来源未启用')}`
  }
  return modelCatalogMismatch(source, model, effort)
}

export const codexAccountScheduler = new CodexAccountScheduler({
  accounts: () => codexAccounts.list(), usage: readUsageForDisplay, cachedUsage: peekSuccessfulUsage,
  refreshUsage: id => readUsage(id, { force: true }),
  identity: id => codexAccounts.fingerprint(id), pendingLogin: isCodexLoginPending,
  now: Date.now, stateFile: CODEX_QUOTA_BLOCKS_FILE,
  compatible: async (id, model, effort) => {
    const source = getTokenSourceForAccount('codex-sub', id)
    if (!source) return '订阅来源 MISS'
    return checkCodexModelCompatibility(source, model, effort)
  },
})

const catalogStatus = (source: TokenSource) => source.modelCatalogState?.status ?? 'ready'
function usableCatalog(id: string): boolean {
  const source = getTokenSourceForAccount('codex-sub', id)
  return !!source?.enabled && !!source.defaultModel && catalogStatus(source) === 'ready'
}

/** Before the scheduler has picked an account, a group on automatic selection takes its model, history and quota from
 * one account. That is the device's default login; while it is signed out or its login is dead, it is the first named
 * account that works. Groups pinned to an account never come here. */
export function automaticCodexAccountId(): string {
  const source = getTokenSourceForAccount('codex-sub', DEFAULT_CODEX_ACCOUNT)
  if (source?.enabled && source.defaultModel && !['failed', 'disabled'].includes(catalogStatus(source))) return DEFAULT_CODEX_ACCOUNT
  return codexAccounts.list().find(({ id }) => id !== DEFAULT_CODEX_ACCOUNT && usableCatalog(id))?.id ?? DEFAULT_CODEX_ACCOUNT
}

/** Whether automatic selection has somewhere else to go than this account. */
export function hasOtherCodexAccount(accountId: string): boolean {
  return codexAccounts.list().some(({ id }) => id !== accountId && usableCatalog(id))
}

/** An automatic start needs at least one account with a readable catalog. The cached answer can be two hours old, and
 * the login may have been repaired since, so look once more before refusing; the refusal says what each account needs. */
export async function requireUsableCodexAccount(waitMs = 10_000): Promise<void> {
  if (!getTokenSourceForAccount('codex-sub') || usableCatalog(automaticCodexAccountId())) return
  const accounts = codexAccounts.list()
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.allSettled(accounts.map(({ id }) => getTokenSourceForAccount('codex-sub', id)!.refreshModels())),
    new Promise(resolve => { timer = setTimeout(resolve, waitMs) }),
  ])
  clearTimeout(timer)
  if (usableCatalog(automaticCodexAccountId())) return
  const reasons = accounts.map(({ id }) => {
    const source = getTokenSourceForAccount('codex-sub', id)!
    return source.modelCatalogState?.error
      ?? (['idle', 'loading'].includes(catalogStatus(source)) ? '模型目录还在加载，请稍后再试' : '模型目录未提供默认模型')
  })
  // Not installed or disabled in the configuration: one reason for every account.
  const shared = reasons.length > 1 && new Set(reasons).size === 1
  throw new Error(['没有可用的 Codex 账号',
    ...(shared ? [reasons[0]!] : accounts.map((account, i) => `${account.name}：${reasons[i]}`))].join('；'))
}
