import { codexAccounts, DEFAULT_CODEX_ACCOUNT, type CodexAccount } from './codex-accounts'
import { readUsageForDisplay, type UsageSnapshot, type UsageWindow } from './usage'
import { peekCodexAccountEmail } from './codex-account-info'
import { codexQuotaAccess } from './codex-quota'

export interface CodexAccountUsage {
  account: CodexAccount
  usage: UsageSnapshot
  fingerprint: string | null
  duplicateOf?: string
  /** Read from this record's native account/read, independently of quota deduplication. */
  email?: string | null
  emailError?: string
}
export interface CodexUsageTotal {
  entries: CodexAccountUsage[]
  complete: boolean
  available: number | null
  resetCredits: number | null
  /** Sum of per-account remaining fractions; one full account window is one share, never a token estimate. */
  windows: Array<{ kind: 'fiveHour' | 'weekly'; remaining: number | null; count: number }>
}

export function aggregateCodexUsage(input: CodexAccountUsage[]): CodexUsageTotal {
  const seen = new Map<string, string>()
  const entries = input.map(entry => {
    const duplicateOf = entry.fingerprint ? seen.get(entry.fingerprint) : undefined
    if (entry.fingerprint && !duplicateOf) seen.set(entry.fingerprint, entry.account.name)
    return { ...entry, ...(duplicateOf ? { duplicateOf } : {}) }
  })
  const distinct = entries.filter(entry => !entry.duplicateOf)
  const identityKnown = distinct.length <= 1 || distinct.every(entry => entry.fingerprint !== null)
  const complete = identityKnown && distinct.every(entry => entry.usage.state === 'ok')
  const snapshots = distinct.flatMap(entry => entry.usage.state === 'ok' ? [entry.usage] : [])
  const availability = snapshots.map(s => {
    const access = codexQuotaAccess(s)
    if (access.state === 'exhausted') return false
    if (access.state === 'miss') return null
    if (access.state === 'credits') return true
    const windows = [s.fiveHour, s.weekly].filter((w): w is UsageWindow => w !== null)
    return windows.length ? true : null
  })
  const available = complete && availability.every(value => value !== null) ? availability.filter(Boolean).length : null
  const resetCredits = complete && snapshots.every(s => s.resetCredits != null)
    ? snapshots.reduce((sum, s) => sum + s.resetCredits!, 0) : null
  const windows = (['fiveHour', 'weekly'] as const).map(kind => {
    const rows = snapshots.map(s => s[kind]).filter((w): w is UsageWindow => w !== null)
    const known = complete && rows.every(w => w.percent !== null && w.percent >= 0 && w.percent <= 100)
    return { kind, count: rows.length, remaining: known ? rows.reduce((sum, w) => sum + (100 - w.percent!) / 100, 0) : null }
  }).filter(w => w.count || !complete)
  return { entries, complete, available, resetCredits, windows }
}

/** Account inspection is a projection of the background cache, including a genuine MISS. */
export async function readCodexAccountEmails(total: CodexUsageTotal): Promise<CodexUsageTotal> {
  return { ...total, entries: total.entries.map(entry => {
    const cached = peekCodexAccountEmail(entry.account.id)
    return { ...entry, email: cached?.email ?? null, emailError: cached?.error
      ?? (!cached ? '账号信息缓存尚未就绪，后台刷新中' : undefined) }
  }) }
}

/** The accounts shown to the user. Once there are named accounts, a default account that is signed out
 * (`codex-account-delete` without a name, or a native logout) is no longer listed next to them. */
export async function listedCodexAccounts(): Promise<CodexAccount[]> {
  const accounts = codexAccounts.list()
  if (accounts.length <= 1 || (await readUsageForDisplay(DEFAULT_CODEX_ACCOUNT)).state !== 'no_credentials') return accounts
  return accounts.filter(account => account.id !== DEFAULT_CODEX_ACCOUNT)
}

export async function readAllCodexUsage(): Promise<CodexUsageTotal> {
  return aggregateCodexUsage(await Promise.all((await listedCodexAccounts()).map(async (account): Promise<CodexAccountUsage> => {
    const usage = await readUsageForDisplay(account.id)
    // Like the scheduler: only a readable quota says whose it is. A dead login must not hide the same person's
    // working one under another name as its duplicate.
    if (usage.state !== 'ok') return { account, usage, fingerprint: null }
    try { return { account, usage, fingerprint: usage.accountFingerprint ?? codexAccounts.fingerprint(account.id) } }
    catch (error) {
      return { account, fingerprint: null, usage: { state: 'network', reason: `账号身份读取失败：${String(error)}` } }
    }
  })))
}
