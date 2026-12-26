import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { CODEX_ACCOUNTS_DIR, CODEX_ACCOUNTS_FILE } from './paths'
import { writeJsonStateAtomic } from './state-store'
import { prepareCodexPluginDirectory } from './codex-plugin-cache.cjs'
import { logError } from './log'

export const DEFAULT_CODEX_ACCOUNT = 'default'
type Env = Record<string, string | undefined>
export interface CodexAccount {
  id: string
  name: string
  email?: string | null
  planType?: string
  /** Changes only after explicit login, not when Codex refreshes its tokens. */
  revision?: string
}
/** What to send to sign this very account in. */
export function codexLoginCommand(account: Pick<CodexAccount, 'id' | 'name'>): string {
  return account.id === DEFAULT_CODEX_ACCOUNT ? 'codex-login' : `codex-login ${account.name}`
}
/** The one sentence for a saved login that no longer works; `detail` is the native message, `extra` another way out. */
export function codexLoginExpired(account: Pick<CodexAccount, 'id' | 'name'>, detail?: string, extra = ''): string {
  // A catalog error already carries this sentence.
  return detail?.startsWith('登录已失效') ? detail
    : `登录已失效，发送 ${codexLoginCommand(account)} 重新登录${extra}${detail ? `（${detail}）` : ''}`
}
interface AccountState {
  version: 1
  accounts: CodexAccount[]
  selections: Record<string, string>
}

const SHARED_DIRS = [
  'sessions', 'archived_sessions', 'skills', 'rules', 'prompts',
  'memories', 'generated_images', 'thread-writer-locks',
]
const SHARED_FILES = ['config.toml', 'AGENTS.md', 'AGENTS.override.md', 'hooks.json',
  'history.jsonl', 'session_index.jsonl', 'installation_id']

/** Credentials never enter this registry. Constructing/reading it does not alter native Codex state. */
export class CodexAccounts {
  // Caches are process-local, so native login only needs a process-local epoch.
  private defaultLoginRevision: string | undefined
  /** Native account emails are display data; keep them in memory only so the
   * account registry never becomes a person-identifier store. */
  private readonly loginEmails = new Map<string, string | null>()

  constructor(
    readonly defaultHome = resolve(process.env.CODEX_HOME || join(homedir(), '.codex')),
    readonly root = CODEX_ACCOUNTS_DIR,
    readonly stateFile = CODEX_ACCOUNTS_FILE,
  ) {}

  private read(): AccountState {
    if (!existsSync(this.stateFile)) return { version: 1, accounts: [], selections: {} }
    const state = JSON.parse(readFileSync(this.stateFile, 'utf8')) as AccountState
    if (!state || state.version !== 1 || !Array.isArray(state.accounts) || !state.selections
      || typeof state.selections !== 'object' || Array.isArray(state.selections)) {
      throw new Error('Codex 账号记录格式无效')
    }
    const ids = new Set<string>()
    const names = new Set<string>()
    for (const account of state.accounts) {
      if (!account || !/^[a-f0-9-]{36}$/.test(account.id) || typeof account.name !== 'string'
        || ids.has(account.id) || names.has(this.nameKey(account.name))) throw new Error('Codex 账号记录重复或无效')
      this.validateName(account.name)
      ids.add(account.id)
      names.add(this.nameKey(account.name))
    }
    for (const id of Object.values(state.selections)) {
      if (id !== DEFAULT_CODEX_ACCOUNT && !ids.has(id)) throw new Error('Codex 账号选择指向不存在的账号')
    }
    // Older registries stored the native email. Strip it (and rewrite the file)
    // so no person identifier survives on disk.
    let scrubbed = false
    for (const account of state.accounts) {
      if ('email' in account) { delete account.email; scrubbed = true }
    }
    if (scrubbed) {
      try { writeJsonStateAtomic(this.stateFile, state) }
      catch (e) { logError('codex-accounts: email scrub failed', e) }
    }
    return state
  }

  private nameKey(name: string): string { return name.normalize('NFC').trim().toLowerCase() }
  private validateName(name: string): void {
    if (!name.trim() || name.length > 80 || /[\x00-\x1f\x7f/\\]/.test(name)
      || ['default', '默认', '.', '..'].includes(this.nameKey(name))) {
      throw new Error('备注名须为 1–80 个字符，不能包含换行或路径分隔符；default/默认为保留名称')
    }
  }

  list(): CodexAccount[] {
    const emailOf = (id: string): { email?: string | null } => {
      const email = this.loginEmails.get(id)
      return email === undefined ? {} : { email }
    }
    return [{ id: DEFAULT_CODEX_ACCOUNT, name: '默认',
      ...(this.defaultLoginRevision ? { revision: this.defaultLoginRevision } : {}), ...emailOf(DEFAULT_CODEX_ACCOUNT) },
    ...this.read().accounts.map(a => ({ ...a, ...emailOf(a.id) }))]
  }
  get(id: string): CodexAccount {
    const account = this.list().find(a => a.id === id)
    if (!account) throw new Error(`Codex 账号不存在：${id}`)
    return account
  }
  find(name = ''): CodexAccount {
    const account = this.lookup(name)
    if (!account) throw new Error(`Codex 账号不存在：${name}；先发送 codex-login ${name}`)
    return account
  }
  /** Like `find`, for a name that may not have been added yet. */
  lookup(name = ''): CodexAccount | undefined {
    if (!name.trim() || ['default', '默认'].includes(this.nameKey(name))) return this.get(DEFAULT_CODEX_ACCOUNT)
    return this.list().find(a => this.nameKey(a.name) === this.nameKey(name))
  }
  ensure(name = ''): CodexAccount {
    if (!name.trim() || ['default', '默认'].includes(this.nameKey(name))) return this.get(DEFAULT_CODEX_ACCOUNT)
    this.validateName(name)
    const state = this.read()
    const existing = state.accounts.find(a => this.nameKey(a.name) === this.nameKey(name))
    if (existing) return { ...existing }
    const account = { id: randomUUID(), name: name.normalize('NFC').trim() }
    state.accounts.push(account)
    writeJsonStateAtomic(this.stateFile, state)
    return account
  }
  /** Nothing may be using or signing in to an account whose credentials are about to go. */
  assertRemovable(id: string): CodexAccount {
    const account = this.get(id)
    if (isCodexLoginPending(id)) {
      throw new Error(`账号正在登录；先发送 codex-login-cancel ${id === DEFAULT_CODEX_ACCOUNT ? 'default' : account.name}`)
    }
    if (codexAccountInUse(id, true)) throw new Error('账号正在使用中；请先结束使用该账号的会话或委派任务，额度及模型查询结束后重试')
    return account
  }
  /** Drop every group's explicit choice of an account; those groups return to automatic selection. */
  private clearSelections(state: AccountState, id: string): number {
    let cleared = 0
    for (const [sessionName, selectedId] of Object.entries(state.selections)) {
      if (selectedId !== id) continue
      delete state.selections[sessionName]
      cleared++
    }
    return cleared
  }
  /** The device was signed out natively (`logoutDefaultCodexAccount`). Its home stays: named accounts share the
   * history and configuration kept there. A new revision retires everything cached for the old login. */
  forgetDefaultLogin(): { account: CodexAccount; clearedSelections: number } {
    this.loginEmails.delete(DEFAULT_CODEX_ACCOUNT)
    this.defaultLoginRevision = randomUUID()
    const state = this.read()
    const clearedSelections = this.clearSelections(state, DEFAULT_CODEX_ACCOUNT)
    if (clearedSelections) writeJsonStateAtomic(this.stateFile, state)
    return { account: this.get(DEFAULT_CODEX_ACCOUNT), clearedSelections }
  }
  /** Remove only a managed account home; recursive removal unlinks shared paths without following them. */
  remove(id: string): { account: CodexAccount; clearedSelections: number } {
    if (id === DEFAULT_CODEX_ACCOUNT) throw new Error('默认账号使用设备原生目录，只能退出登录，不能删除目录')
    const account = this.assertRemovable(id)
    const state = this.read()
    const home = this.home(id)
    let stat
    try { stat = lstatSync(home) } catch (error: any) { if (error.code !== 'ENOENT') throw error }
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('额外账号目录不是独立目录，拒绝删除')
      if (existsSync(this.defaultHome)) {
        const nativeRelative = relative(realpathSync(home), realpathSync(this.defaultHome))
        if (!nativeRelative || (!isAbsolute(nativeRelative) && nativeRelative !== '..' && !nativeRelative.startsWith(`..${sep}`))) {
          throw new Error('额外账号目录包含默认认证目录，拒绝删除')
        }
      }
      try { rmSync(home, { recursive: true }) }
      catch (error) { throw new Error(`账号文件删除失败，账号记录已保留；${error}`) }
    }
    this.loginEmails.delete(id)
    state.accounts = state.accounts.filter(a => a.id !== id)
    const clearedSelections = this.clearSelections(state, id)
    try { writeJsonStateAtomic(this.stateFile, state) }
    catch (error) { throw new Error(`账号文件已移除，但账号记录保存失败；请重试 codex-account-delete ${account.name}；${error}`) }
    return { account, clearedSelections }
  }
  selected(sessionName: string): string {
    const selections = this.read().selections
    return Object.prototype.hasOwnProperty.call(selections, sessionName) ? selections[sessionName] : DEFAULT_CODEX_ACCOUNT
  }
  /** No explicit preference means automatic selection at process startup. */
  preferred(sessionName: string): string | null {
    const selections = this.read().selections
    return Object.prototype.hasOwnProperty.call(selections, sessionName) ? selections[sessionName] : null
  }
  selectAuto(sessionName: string): void {
    const state = this.read()
    delete state.selections[sessionName]
    writeJsonStateAtomic(this.stateFile, state)
  }
  select(sessionName: string, id: string): void {
    this.get(id)
    const state = this.read()
    Object.defineProperty(state.selections, sessionName, { value: id, enumerable: true, writable: true, configurable: true })
    writeJsonStateAtomic(this.stateFile, state)
  }
  /** `account` is null when the new login was saved but could not be read back yet. Either way the new revision
   * retires everything cached for the old login. */
  recordLogin(id: string, account: { email?: string | null; planType?: string } | null): void {
    if (account) this.loginEmails.set(id, account.email ?? null)
    else this.loginEmails.delete(id)
    const state = this.read()
    if (id === DEFAULT_CODEX_ACCOUNT) {
      this.defaultLoginRevision = randomUUID()
      return
    }
    const row = state.accounts.find(a => a.id === id)
    if (!row) throw new Error('登录完成时账号记录已不存在')
    Object.assign(row, { planType: account?.planType, revision: randomUUID() })
    writeJsonStateAtomic(this.stateFile, state)
  }
  home(id = DEFAULT_CODEX_ACCOUNT): string {
    return id === DEFAULT_CODEX_ACCOUNT ? this.defaultHome : join(this.root, this.get(id).id)
  }
  revision(id: string): string {
    const account = this.get(id)
    return JSON.stringify([this.home(id), account.revision ?? null])
  }

  /** Share native thread history and locks, but keep auth, model and plugin caches account-local.
   * Native Codex exits with code 1 when an explicit `CODEX_HOME` does not exist yet on disk. */
  prepareHome(id: string): string {
    const home = this.home(id)
    if (id === DEFAULT_CODEX_ACCOUNT) {
      mkdirSync(home, { recursive: true, mode: 0o700 })
      return home
    }
    let existingHome
    try { existingHome = lstatSync(home) } catch (error: any) { if (error.code !== 'ENOENT') throw error }
    if (existingHome?.isSymbolicLink()) throw new Error('额外账号目录不能是软链接')
    mkdirSync(home, { recursive: true, mode: 0o700 })
    mkdirSync(this.defaultHome, { recursive: true, mode: 0o700 })
    if (realpathSync(home) === realpathSync(this.defaultHome)) throw new Error('额外账号不能使用默认认证目录')
    let auth
    try { auth = lstatSync(join(home, 'auth.json')) } catch (error: any) { if (error.code !== 'ENOENT') throw error }
    if (auth?.isSymbolicLink() || (auth && !auth.isFile())) throw new Error('额外账号的 auth.json 必须为独立文件')
    prepareCodexPluginDirectory(home, this.defaultHome)
    // Ensure a single shared config even on a machine that has never created config.toml.
    try { writeFileSync(join(this.defaultHome, 'config.toml'), '', { flag: 'wx', mode: 0o600 }) }
    catch (error: any) { if (error.code !== 'EEXIST') throw error }
    for (const name of SHARED_DIRS) {
      const target = join(this.defaultHome, name)
      mkdirSync(target, { recursive: true, mode: 0o700 })
      this.link(target, join(home, name), true)
    }
    const files = new Set([...SHARED_FILES, ...readdirSync(this.defaultHome).filter(n => n.endsWith('.config.toml'))])
    for (const name of files) {
      const target = join(this.defaultHome, name)
      if (existsSync(target)) this.link(target, join(home, name), false)
    }
    return home
  }
  private link(target: string, path: string, directory: boolean): void {
    let stat
    try { stat = lstatSync(path) }
    catch (e: any) { if (e.code !== 'ENOENT') throw e }
    if (stat) {
      if (!stat.isSymbolicLink() || realpathSync(path) !== realpathSync(target)) {
        throw new Error(`Codex 共享路径已被替换或指向其他位置：${path}`)
      }
      return
    }
    symlinkSync(target, path, directory && process.platform === 'win32' ? 'junction' : directory ? 'dir' : 'file')
  }

  env(id: string, base: Env, prepare = true, login = false): Env {
    if (!login && isCodexLoginPending(id)) throw new Error('该 Codex 账号正在登录，请等待授权完成')
    const home = prepare ? this.prepareHome(id) : this.home(id)
    const env: Env = { ...base, CODEX_HOME: home }
    if (id !== DEFAULT_CODEX_ACCOUNT) {
      // Native config.sqlite_home, when present, remains authoritative. Otherwise use the same DB directory.
      env.CODEX_SQLITE_HOME = base.CODEX_SQLITE_HOME || this.defaultHome
      for (const key of ['CODEX_API_KEY', 'OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN',
        'OPENAI_FEDERATION_RULE_ID', 'OPENAI_IDENTITY_TOKEN_FILE', 'OPENAI_WORKLOAD_IDENTITY_CONTEXT']) delete env[key]
    }
    return env
  }
  cliArgs(id: string): string[] {
    this.get(id)
    return id === DEFAULT_CODEX_ACCOUNT ? [] : ['-c', 'cli_auth_credentials_store="file"', '-c', 'forced_login_method="chatgpt"']
  }

  /** True when `auth.json` holds ChatGPT subscription credentials, or can no longer be read (its failure stays visible).
   * An API key or an empty object is not a subscription login; one kept in an OS keyring leaves no file at all. */
  hasSavedLogin(id: string): boolean {
    const file = join(this.home(id), 'auth.json')
    if (!existsSync(file)) return false
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true
      if (parsed.auth_mode === 'apikey') return false
      if ('tokens' in parsed) return Boolean(parsed.tokens && typeof parsed.tokens === 'object')
      if ('OPENAI_API_KEY' in parsed) return false
      return Object.keys(parsed).length > 0
    } catch {
      return true
    }
  }

  /** Hash only stable account/workspace identity; never return the token bundle or token-derived secrets. */
  fingerprint(id: string): string | null {
    const file = join(this.home(id), 'auth.json')
    if (!existsSync(file)) return null // Native keyring credentials have no file identity.
    const auth = JSON.parse(readFileSync(file, 'utf8'))
    const tokens = auth?.tokens
    if (!tokens?.account_id || typeof tokens.id_token !== 'string') return null
    const part = tokens.id_token.split('.')[1]
    if (!part) throw new Error('Codex 身份 Token 格式无效')
    const identity = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    if (typeof identity.sub !== 'string' || !identity.sub) return null
    return createHash('sha256').update(JSON.stringify([tokens.account_id, identity.sub])).digest('hex')
  }
}

export const codexAccounts = new CodexAccounts()
const processAccounts = new WeakMap<object, string>()
interface OwnedCodexProcess { isAlive(): boolean; once(event: 'exit', listener: () => void): unknown }
const boundProcesses = new Map<OwnedCodexProcess, { id: string; ownsNativeProcess: boolean }>()
export interface CodexQuotaReader extends OwnedCodexProcess {
  readRateLimits(): Promise<any>
  on(event: 'rate_limits_updated' | 'result', listener: (...args: any[]) => void): unknown
  off(event: 'rate_limits_updated' | 'result', listener: (...args: any[]) => void): unknown
}
const quotaReaderWatchers = new Set<() => void>()
function isQuotaReader(proc: OwnedCodexProcess): proc is CodexQuotaReader {
  const reader = proc as Partial<CodexQuotaReader>
  return typeof reader.readRateLimits === 'function' && typeof reader.on === 'function' && typeof reader.off === 'function'
}
function notifyQuotaReaderWatchers(): void {
  for (const listener of [...quotaReaderWatchers]) {
    try { listener() } catch (error) { logError('codex quota reader observer failed', error) }
  }
}
export function bindProcessCodexAccount(proc: OwnedCodexProcess, id: string, ownsNativeProcess = true): void {
  processAccounts.set(proc, id)
  const previous = boundProcesses.get(proc)
  if (previous?.id === id && previous.ownsNativeProcess === ownsNativeProcess) return
  if (!previous) proc.once('exit', () => {
    const removed = boundProcesses.get(proc)
    boundProcesses.delete(proc)
    if (removed?.ownsNativeProcess && isQuotaReader(proc)) notifyQuotaReaderWatchers()
  })
  boundProcesses.set(proc, { id, ownsNativeProcess })
  if ((previous?.ownsNativeProcess || ownsNativeProcess) && isQuotaReader(proc)) notifyQuotaReaderWatchers()
}

/** Only native subscription task processes can lend their authenticated RPC
 * connection. Short-lived control clients have no readRateLimits capability;
 * logical account wrappers do not own a native process, and API tasks never bind. */
export function liveCodexQuotaReaders(accountId?: string): Array<{
  accountId: string; reader: CodexQuotaReader; isCurrent(): boolean
}> {
  return [...boundProcesses].flatMap(([reader, binding]) => {
    if (!binding.ownsNativeProcess || (accountId !== undefined && binding.id !== accountId)
      || !reader.isAlive() || !isQuotaReader(reader)) return []
    return [{ accountId: binding.id, reader,
      isCurrent: () => boundProcesses.get(reader) === binding && binding.ownsNativeProcess && reader.isAlive() }]
  })
}

/** This registry owns no timers and starts no queries. */
export function watchCodexQuotaReaders(listener: () => void): () => void {
  quotaReaderWatchers.add(listener)
  return () => { quotaReaderWatchers.delete(listener) }
}
export function codexAccountInUse(id: string, includeWaitingTasks = false, except?: object): boolean {
  return [...boundProcesses].some(([proc, account]) => proc !== except && account.id === id
    && (account.ownsNativeProcess || includeWaitingTasks) && proc.isAlive())
}
const loginLeases = new Map<string, symbol>()
export function isCodexLoginPending(id: string): boolean { return loginLeases.has(id) }
export function reserveCodexLogin(id: string): () => void {
  if (loginLeases.has(id)) throw new Error('该账号已有登录任务')
  if (codexAccountInUse(id)) throw new Error('该 Codex 账号正在使用中')
  const lease = Symbol(id)
  loginLeases.set(id, lease)
  return () => { if (loginLeases.get(id) === lease) loginLeases.delete(id) }
}
export function processCodexAccount(proc: object | null | undefined): string {
  return proc ? processAccounts.get(proc) ?? DEFAULT_CODEX_ACCOUNT : DEFAULT_CODEX_ACCOUNT
}

/** Unlike the legacy display helper, an unbound/API process has no account. */
export function boundCodexAccount(proc: object | null | undefined): string | null {
  return proc ? processAccounts.get(proc) ?? null : null
}
