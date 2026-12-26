import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearedResumes, externalChatIds, modelSelections, resetFeishuMock, resumeRefs, sentCards, sentRawTexts, sentTexts, setExternalChatError, turnAnchorsBySession } from './feishu-test-mock'
import { Session } from './session'
import { bindProcessCodexAccount, codexAccounts, CodexAccounts, isCodexLoginPending, reserveCodexLogin } from './codex-accounts'
import { codexLogins } from './codex-login'
import * as loginModule from './codex-login'
import * as builtins from './token-source-builtins'
import * as accountCommands from './session-codex-accounts'
import * as accountUsageModule from './codex-account-usage'
import { peekCodexAccountEmail } from './codex-account-info'
import { CodexAccountProcess } from './codex-account-process'
import type { AgentProcess } from './agent-process'
import { resolveAgentProject } from './agent-project'
import { CodexAccountCard } from './codex-account-card'
import type { CodexAccountCardView } from './cards/codex-account'
import { getTokenSourceForAccount, listTokenSources, refreshAllTokenSourceModels, registerTokenSource, resetTokenSourceRegistry, type TokenSource } from './token-source'
import { peekUsage, peekSuccessfulUsage, refreshUsageFromConnection } from './usage'
import * as usageModule from './usage'
import { codexAccountScheduler, requireUsableCodexAccount } from './codex-account-scheduler'
import { codexAccountCard } from './cards/codex-account'
import * as logModule from './log'
import { pendingSourceCommands } from './session-commands'

async function runAndSettle(session: Session, ...args: Parameters<Session['runCommand']>) {
  const result = await session.runCommand(...args)
  await Promise.all(pendingSourceCommands())
  return result
}

let root: string
let quotaNow: number
let store: CodexAccounts
const spies: Array<{ mockRestore(): void }> = []
let previous: TokenSource[]
const sessions: Session[] = []
const procs: Proc[] = []
const cardViews: CodexAccountCardView[] = []
class Proc extends EventEmitter {
  provider = 'codex' as const
  tokenSourceId = 'codex-sub'
  sessionId = 'shared-thread'
  lastModel = 'shared-model'
  lastEffort = 'high' as const
  alive = true
  killCalls = 0
  launchKind = 'resume'
  isAlive() { return this.alive }
  isConversationResumable() { return true }
  conversationMaterializationBarrier() { return null }
  initializationPromise() { return Promise.resolve() }
  sendInitialize() {}
  async kill() { this.killCalls++; this.alive = false; this.emit('exit', { code: 0, signal: null, expected: true }) }
}
function source(): TokenSource {
  return { id: 'codex-sub', kind: 'codex-subscription', agent: 'codex', display: 'Codex 订阅', enabled: true,
    models: [{ model: 'shared-model', display: 'Shared', efforts: ['high'], defaultEffort: 'high' }],
    defaultModel: 'shared-model', modelCatalogState: { status: 'ready', updatedAt: 1 },
    refreshModels: async () => {}, spawnEnv: env => env, resolveSpawnModel: model => model,
    readUsage: async () => ({ state: 'ok', windows: [] }) }
}
function session(): any {
  const s = new Session(`account-test-${sessions.length}`, 'chat-account') as any
  s.selectedProvider = 'codex'; s.selectedTokenSourceId = 'codex-sub'
  s.selectedModel = 'shared-model'; s.selectedEffort = 'high'
  sessions.push(s)
  return s
}

function idleSubscription(id = 'default') {
  const s = session()
  const old = new Proc()
  procs.push(old)
  bindProcessCodexAccount(old, id)
  s.proc = old
  s.status = 'idle'
  s.wireProc(old)
  const launches: Array<{ id: string; thread?: string }> = []
  s.spawnAgent = (ref?: { sessionId: string }) => {
    const account = s.codexStartAccountOverride
    if (isCodexLoginPending(account)) throw new Error('login writer still alive')
    launches.push({ id: account, thread: ref?.sessionId })
    const proc = new Proc()
    procs.push(proc)
    bindProcessCodexAccount(proc, account)
    return proc
  }
  return { s, old, launches }
}

function deviceLogin() {
  let alive = true
  const client = Object.assign(new EventEmitter(), {
    initialize: async () => {}, isAlive: () => alive, close: async () => { alive = false },
    async request(method: string) {
      if (method === 'account/login/start') return { type: 'chatgptDeviceCode', loginId: 'login',
        verificationUrl: 'https://example.test/device', userCode: 'TEST' }
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'new@example.test', planType: 'plus' } }
      if (method === 'account/login/cancel') return { status: 'canceled' }
      throw new Error(`unexpected command ${method}`)
    },
  })
  const manager = new loginModule.CodexLogins(() => client, undefined, undefined, 5)
  spies.push(spyOn(codexLogins, 'start').mockImplementation(manager.start.bind(manager)),
    spyOn(codexLogins, 'cancel').mockImplementation(manager.cancel.bind(manager)),
    spyOn(codexLogins, 'pending').mockImplementation(manager.pending.bind(manager)),
    spyOn(builtins, 'buildTokenSourcesFromConfig').mockReturnValue(1),
    spyOn(loginModule, 'requireDefaultCodexLogin').mockResolvedValue(undefined))
  /** `saved`: Codex stored the new login and only its own check afterwards failed. */
  return { finish: async (failure?: string, saved = !failure) => {
    client.emit('notification', 'account/login/completed', { loginId: 'login', success: !failure, error: failure })
    if (saved) client.emit('notification', 'account/updated', { authMode: 'chatgpt' })
    await accountCommands.settleCodexAccountCards()
  } }
}
/** Another group whose Codex process is bound to the account; `waiting` = its account is out of quota. */
function holdAccount(name: string, accountId: string, waiting = false): Proc {
  const s = new Session(name, `chat-${name}`) as any
  sessions.push(s)
  const proc = new Proc() as any; procs.push(proc)
  bindProcessCodexAccount(proc, accountId, !waiting)
  if (waiting) proc.turnRetry = { reason: 'quota', phase: 'waiting', message: '等待额度恢复', attempt: 0, delayMs: 60_000 }
  s.proc = proc
  return proc
}
const DEAD_LOGIN = 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.'
/** What the model catalog of an account says once its login is finished. */
function expireCatalog(id: string, name?: string): string {
  const error = `登录已失效，发送 codex-login${name ? ` ${name}` : ''} 重新登录（${DEAD_LOGIN}）`
  Object.assign(getTokenSourceForAccount('codex-sub', id)!, { models: [], defaultModel: '',
    modelCatalogState: { status: 'failed', updatedAt: 1, error } })
  return error
}
function signOutDefault(): void {
  Object.assign(getTokenSourceForAccount('codex-sub')!, { enabled: false, models: [], defaultModel: '',
    modelCatalogState: { status: 'disabled', updatedAt: 1, error: 'Codex 订阅未登录；发送 codex-login 或 codex-login 备注完成授权' } })
}
beforeEach(() => {
  usageModule.invalidateCodexUsage('default')
  quotaNow = Date.now()
  spies.push(spyOn(Date, 'now').mockImplementation(() => quotaNow))
  resetFeishuMock()
  cardViews.length = 0
  spies.push(spyOn(accountUsageModule, 'readCodexAccountEmails').mockImplementation(async total => ({
    ...total, entries: total.entries.map(entry => ({ ...entry, email: `actual-${entry.account.id}@example.test` })),
  })))
  spies.push(spyOn(CodexAccountCard, 'open').mockImplementation(async (_chatId, view) => {
    cardViews.push(view)
    return { cardId: 'codex-card-test',
      update: async (next: CodexAccountCardView) => { cardViews.push(next) },
      finish: async (next: CodexAccountCardView) => { cardViews.push(next) },
    } as unknown as CodexAccountCard
  }))
  root = mkdtempSync(join(tmpdir(), 'session-codex-account-'))
  mkdirSync(join(root, 'native'))
  store = new CodexAccounts(join(root, 'native'), join(root, 'accounts'), join(root, 'state.json'))
  for (const key of ['list', 'get', 'find', 'lookup', 'ensure', 'remove', 'forgetDefaultLogin', 'selected', 'preferred', 'selectAuto', 'select', 'recordLogin', 'home', 'revision', 'hasSavedLogin'] as const) {
    spies.push(spyOn(codexAccounts, key).mockImplementation((...args: any[]) => (store[key] as any)(...args)))
  }
  previous = listTokenSources(); resetTokenSourceRegistry()
  const native = source()
  const bound = new Map<string, TokenSource>()
  native.forAccount = id => {
    if (id === 'default') return native
    if (!bound.has(id)) bound.set(id, { ...source(), spawnRevision: id })
    return bound.get(id)!
  }
  registerTokenSource(native)
})
afterEach(async () => {
  usageModule.invalidateCodexUsage('default')
  for (const proc of procs.splice(0)) if (proc.isAlive()) await proc.kill()
  for (const s of sessions.splice(0)) s.dispose()
  for (const spy of spies.splice(0)) spy.mockRestore()
  resetTokenSourceRegistry(); for (const s of previous) registerTokenSource(s)
  rmSync(root, { recursive: true, force: true })
})

describe('bare Codex account commands', () => {
  test.each([
    '周重置时间 MISS 或已过期',
    'shared-model/high 不可用',
    '模型目录 MISS',
    '额度查询失败：HTTP 503',
    'auth_failed',
  ])('successful account changes do not log account diagnostics: %s', async reason => {
    const account = store.ensure('replacement')
    const s = session(); s.status = 'idle'
    const proc = new Proc(); procs.push(proc); s.wireProc(proc)
    const logged = spyOn(logModule, 'log').mockImplementation(() => {}); spies.push(logged)
    const changes = [
      { accountId: 'default', previousAccountId: null },
      { accountId: account.id, previousAccountId: 'default' },
      { accountId: account.id, previousAccountId: account.id },
    ]
    for (const change of changes) {
      bindProcessCodexAccount(proc, change.accountId)
      proc.emit('codex_account_changed', { ...change, diagnostics: [`备用账号：${reason}`] })
      await Promise.resolve()
      expect(s.codexAccountId()).toBe(change.accountId)
      expect(s.status).toBe('idle'); expect(proc.isAlive()).toBe(true)
      expect(sentCards).toHaveLength(0)
      expect(sentTexts).toHaveLength(0)
      expect(sentRawTexts).toHaveLength(0)
    }
    expect(logged).not.toHaveBeenCalled()
  })

  test('a new turn on a replaced process does not count the resumed history as its own usage', () => {
    const s = session()
    const proc = new Proc() as any; procs.push(proc); s.wireProc(proc)
    const total = (tokens: number) => ({ total_tokens: tokens, input_tokens: tokens })
    const turn = (before: number | null, after: number) => {
      proc.lastTotalUsage = before === null ? null : total(before)
      proc.emit('turn_started', { turn_id: 't', thread_id: 'shared-thread' })
      proc.lastTotalUsage = total(after)
      proc.emit('token_usage', { totalUsage: total(after) })
      proc.lastResult = { subtype: 'success', is_error: false }
      proc.emit('result', { subtype: 'success', is_error: false })
      return (s as any).lastTurnUsage?.input_tokens
    }
    expect(turn(null, 1_000)).toBe(1_000)
    // The next message starts a new process that resumes the thread; it has reported no totals yet.
    proc.emit('codex_account_changed', { accountId: 'b', previousAccountId: 'default', diagnostics: [] })
    expect(turn(null, 1_300)).toBeUndefined()
    expect(turn(1_300, 1_450)).toBe(150)
  })

  describe('an upstream model reroute', () => {
    const notice = { fromModel: 'shared-model', toModel: 'gpt-5.2', reason: 'highRiskCyberActivity' }
    const titles = () => sentCards.map((card: any) => card.header.title.content)
    function rerouted(proc = new Proc()) {
      const s = session()
      procs.push(proc); s.proc = proc; s.wireProc(proc)
      s.currentTurn = { provider: 'codex', model: 'shared-model', effort: 'high' }
      return { s, proc }
    }

    test('shows the answering model in this turn only and alerts once per account and model pair', async () => {
      const { s, proc } = rerouted()
      bindProcessCodexAccount(proc, 'default')
      proc.emit('model_rerouted', notice)
      await Bun.sleep(0)
      expect(titles()).toEqual(['⚠️ 安全改道 · 实际由 gpt-5.2 回答'])
      expect(JSON.stringify(sentCards[0])).toContain('OpenAI 认为账号 Codex·')
      expect(s.modelLine()).toBe('codex · gpt-5.2/high')
      // A flagged account is rerouted again on every turn: the footer says so, the group is not told twice.
      s.currentTurn = null
      expect(s.modelLine()).toBe('codex · shared-model/high')
      s.currentTurn = { provider: 'codex', model: 'shared-model', effort: 'high' }
      proc.emit('model_rerouted', notice)
      await Bun.sleep(0)
      expect(s.modelLine()).toBe('codex · gpt-5.2/high')
      expect(sentCards).toHaveLength(1)
      // Another account, or another answering model, is news.
      bindProcessCodexAccount(proc, store.ensure('replacement').id)
      proc.emit('model_rerouted', notice)
      proc.emit('model_rerouted', { ...notice, toModel: 'gpt-5.1' })
      await Bun.sleep(0)
      expect(titles().slice(1)).toEqual(['⚠️ 安全改道 · 实际由 gpt-5.2 回答', '⚠️ 安全改道 · 实际由 gpt-5.1 回答'])
    })

    test('an API source without a subscription account is not described as flagged', async () => {
      const { proc } = rerouted()
      proc.emit('model_rerouted', notice)
      await Bun.sleep(0)
      expect(titles()).toEqual(['⚠️ 实际由 gpt-5.2 回答'])
      expect(JSON.stringify(sentCards[0])).not.toContain('OpenAI')
    })
  })

  test('explicit account inspection still explains skipped accounts after a successful selection', async () => {
    const account = store.ensure('备用账号')
    const reason = '周重置时间 MISS 或已过期'
    const usage: usageModule.UsageSnapshot = { state: 'ok', subscriptionType: 'pro',
      fiveHour: null, weekly: { percent: 25, resetsAt: new Date(quotaNow + 3600_000) }, fetchedAt: quotaNow }
    const ready = { account: store.get('default'), identity: 'default', usage,
      state: 'ready' as const, score: 15, shares: 20, remaining: 15, hours: 1 }
    const missing = { ...ready, account, identity: account.id, state: 'miss' as const, score: null, reason,
      usage: { ...usage, weekly: { percent: 25, resetsAt: new Date(quotaNow - 3600_000) } } }
    spies.push(spyOn(codexAccountScheduler, 'choose').mockResolvedValue({ selected: ready, candidates: [ready, missing] }))
    const s = session()
    await runAndSettle(s, 'codex-accounts', 'owner')
    const view = cardViews.at(-1)!
    expect(view.phase).toBe('accounts')
    const card = JSON.stringify(codexAccountCard(view))
    expect(card).toContain('#1·默认「15.0/h」')
    expect(card).not.toContain('可调度 1')
    expect(card).toContain('未参与原因'); expect(card).toContain(reason)
  })

  test.each([
    'Codex 账号检查失败，无法自动选账号（MISS）；默认：额度查询失败：HTTP 503',
    '没有配置 Codex 账号',
    '没有符合条件的 Codex 账号；默认：Ultra 自动选择有短窗的 Plus 需要可用积分',
  ])('blocking account selection failures remain visible: %s', async failure => {
    const s = session()
    Object.defineProperty(s, 'workDir', { value: root })
    const proc = new Proc(); procs.push(proc)
    proc.initializationPromise = async () => { throw new Error(failure) }
    s.spawnAgent = () => proc
    expect(await s.start()).toBe(false)
    expect(s.status).toBe('stopped')
    expect(sentTexts.some(text => text.includes('Codex 启动失败') && text.includes(failure))).toBe(true)
  })

  test('account list shows a logged-in named account even when the default account has no model', async () => {
    const account = store.ensure('新登录账号')
    const native = getTokenSourceForAccount('codex-sub')!
    native.enabled = false; native.models = []; native.defaultModel = ''
    native.modelCatalogState = { status: 'disabled', updatedAt: 1, error: 'Codex 订阅未登录' }
    const named = getTokenSourceForAccount('codex-sub', account.id)!
    Object.assign(named, { models: [], defaultModel: '', modelCatalogState: { status: 'loading', updatedAt: 1 } })
    const s = session(); s.selectedProvider = 'claude'; s.selectedTokenSourceId = 'glm'
    const read = spyOn(usageModule, 'peekUsage').mockImplementation(id => id === account.id
      ? { state: 'ok', subscriptionType: 'plus', fiveHour: { percent: 7, resetsAt: null }, weekly: null,
        resetCredits: 0, fetchedAt: 1, accountFingerprint: 'named-identity' }
      : { state: 'no_credentials' })
    const choose = spyOn(codexAccountScheduler, 'choose').mockResolvedValue({ selected: null, candidates: [] })
    spies.push(read, choose)
    await runAndSettle(s, 'codex-accounts', 'owner')
    expect(read.mock.calls.map(([id]) => id)).toEqual(['default', account.id])
    expect(choose).not.toHaveBeenCalled()
    const view = cardViews.at(-1)!
    expect(view.phase).toBe('accounts')
    expect(view.scheduling).toBeUndefined()
    expect(view.message).toContain('调度顺序 MISS')
    expect(view.details).toContain('默认'); expect(view.details).toContain('未登录')
    const card = JSON.stringify(codexAccountCard(view))
    expect(card).toContain('新登录账号'); expect(card).toContain("5h　<font color='green'>▱▱▱▱▱▱</font>　7%")
    expect(card).toContain(`邮箱：actual-${account.id}@example.test`)
    expect(card).toContain('调度顺序 MISS'); expect(card).not.toContain('可调度 0')
    expect(store.preferred(s.sessionName)).toBeNull(); expect(s.proc).toBeNull()

    // Once its catalog is there, automatic selection runs on the named account's model.
    Object.assign(named, { defaultModel: 'named-model', modelCatalogState: { status: 'ready', updatedAt: 2 } })
    await runAndSettle(s, 'codex-accounts', 'owner')
    expect(choose).toHaveBeenCalledWith({ model: 'named-model', effort: undefined })
    expect(cardViews.at(-1)).not.toHaveProperty('message')
    expect(cardViews.at(-1)?.scheduling).toBeDefined()
  })

  test('account list explains a missing order only when some account could still be used', async () => {
    store.ensure('工作')
    const account = store.find('工作')
    const s = session(); s.selectedModel = null
    const choose = spyOn(codexAccountScheduler, 'choose'); spies.push(choose)
    const errors = { default: expireCatalog('default'), [account.id]: expireCatalog(account.id, '工作') }
    await runAndSettle(s, 'codex-accounts', 'owner')
    expect(cardViews.at(-1)?.total?.entries.map(({ account, usage }) => [account.id, usage]))
      .toEqual(Object.entries(errors).map(([id, reason]) => [id, { state: 'auth_failed', reason }]))
    expect(cardViews.at(-1)).not.toHaveProperty('message')
    const card = JSON.stringify(codexAccountCard(cardViews.at(-1)!))
    expect(card).toContain('#—·默认「登录已失效」'); expect(card).toContain('发送 **codex-login** 重新登录')
    expect(card).toContain('#—·工作「登录已失效」'); expect(card).toContain('发送 **codex-login 工作** 重新登录')
    expect(card).not.toContain('MISS')
    // One account whose catalog simply has not loaded: the order is missing for a reason the rows do not show.
    Object.assign(getTokenSourceForAccount('codex-sub', account.id)!, { modelCatalogState: { status: 'failed', updatedAt: 1, error: 'HTTP 503' } })
    await runAndSettle(s, 'codex-accounts', 'owner')
    expect(cardViews.at(-1)?.message).toContain('调度顺序 MISS')
    expect(cardViews.at(-1)?.details).toBe(`默认：${errors.default}`)
    expect(choose).not.toHaveBeenCalled()
  })

  test('a dead login does not hide the same person\'s working login under another name', async () => {
    signOutDefault()
    const [old, fresh] = [store.ensure('旧登录'), store.ensure('新登录')]
    for (const { id } of [old, fresh]) writeFileSync(join(store.prepareHome(id), 'auth.json'), JSON.stringify({ tokens: {
      account_id: 'workspace', id_token: `h.${Buffer.from('{"sub":"same-person"}').toString('base64url')}.s` } }))
    const ok = { state: 'ok' as const, fiveHour: null, weekly: { percent: 7, resetsAt: null }, resetCredits: 0, fetchedAt: 1 }
    let dead: usageModule.UsageSnapshot = { state: 'auth_failed', reason: DEAD_LOGIN }
    spies.push(spyOn(usageModule, 'peekUsage').mockImplementation(id => id === old.id ? dead : id === fresh.id ? ok : null))
    const rows = async () => (await accountUsageModule.readAllCodexUsage()).entries.map(e => [e.account.name, e.usage.state, e.duplicateOf])
    expect(await rows()).toEqual([['旧登录', 'auth_failed', undefined], ['新登录', 'ok', undefined]])
    dead = ok
    expect(await rows()).toEqual([['旧登录', 'ok', undefined], ['新登录', 'ok', '旧登录']])
  })

  test('account list uses the selected named catalog while the current provider is Claude', async () => {
    const account = store.ensure('已指定账号')
    const s = session(); s.selectedProvider = 'claude'; s.selectedTokenSourceId = 'glm'
    store.select(s.sessionName, account.id)
    getTokenSourceForAccount('codex-sub', account.id)!.defaultModel = 'named-model'
    const choose = spyOn(codexAccountScheduler, 'choose').mockResolvedValue({ selected: null, candidates: [] })
    spies.push(choose)
    await runAndSettle(s, 'codex-accounts', 'owner')
    expect(choose).toHaveBeenCalledWith({ model: 'named-model', effort: undefined })
    expect(cardViews.at(-1)?.phase).toBe('accounts')
    expect(s.selectedProvider).toBe('claude')
  })

  test('account list in a relay Codex session ranks subscription accounts by the subscription default model, never the relay model', async () => {
    const relay: TokenSource = { ...source(), id: 'relay:site:codex', kind: 'relay-openai-codex', display: 'Site',
      models: [{ model: 'relay-only-model', display: 'Relay', efforts: ['medium'], defaultEffort: 'medium' }], defaultModel: 'relay-only-model',
      usageAccount: { id: 'relay:site', label: 'Site' },
      codexApiProvider: { id: 'relay-site', name: 'Site', baseUrl: 'https://relay.example.test/v1', envKey: 'RELAY_KEY' } as any }
    registerTokenSource(relay)
    const s = session()
    s.selectedTokenSourceId = relay.id; s.selectedModel = 'relay-only-model'; s.selectedEffort = 'medium'
    const proc = new Proc() as any; procs.push(proc)
    proc.tokenSourceId = relay.id; proc.lastModel = 'relay-only-model'; proc.lastEffort = 'medium'
    s.proc = proc; s.wireProc(proc)
    const choose = spyOn(codexAccountScheduler, 'choose').mockResolvedValue({ selected: null, candidates: [] })
    spies.push(choose)
    await runAndSettle(s, 'codex-accounts', 'owner')
    // What `hi 备注` would start with: the subscription account's own default model and effort.
    expect(choose).toHaveBeenCalledWith({ model: 'shared-model', effort: undefined })
    expect(cardViews.at(-1)?.phase).toBe('accounts')
    // With the subscription itself selected, its selected model and effort rank the accounts as before.
    s.selectedTokenSourceId = 'codex-sub'; s.selectedModel = 'shared-model'; s.selectedEffort = 'high'
    choose.mockClear()
    await runAndSettle(s, 'codex-accounts', 'owner')
    expect(choose).toHaveBeenCalledWith({ model: 'shared-model', effort: 'high' })
  })

  test('switching a relay Codex session to a subscription account takes the subscription default model, never the relay model', async () => {
    const relay: TokenSource = { ...source(), id: 'relay:site:codex', kind: 'relay-openai-codex', display: 'Site',
      models: [{ model: 'relay-only-model', display: 'Relay', efforts: ['medium'], defaultEffort: 'medium' }], defaultModel: 'relay-only-model',
      usageAccount: { id: 'relay:site', label: 'Site' },
      codexApiProvider: { id: 'relay-site', name: 'Site', baseUrl: 'https://relay.example.test/v1', envKey: 'RELAY_KEY' } as any }
    registerTokenSource(relay)
    store.ensure('工作')
    const s = session()
    s.selectedTokenSourceId = relay.id; s.selectedModel = 'relay-only-model'; s.selectedEffort = 'medium'
    await runAndSettle(s, 'codex-account 工作', 'owner')
    expect(s.selectedTokenSourceId).toBe('codex-sub')
    // null = the subscription source's own default model and effort at the next start.
    expect(s.selectedModel).toBeNull()
    expect(s.selectedEffort).toBeNull()
    // Within the subscription, switching accounts keeps the chosen model and effort.
    s.selectedModel = 'shared-model'; s.selectedEffort = 'high'
    await runAndSettle(s, 'codex-account default', 'owner')
    expect(s.selectedModel).toBe('shared-model')
    expect(s.selectedEffort).toBe('high')
  })

  test('account list reports cached catalog errors immediately without querying any upstream', async () => {
    const s = session(); s.selectedModel = null
    const native = getTokenSourceForAccount('codex-sub')!
    native.defaultModel = ''; native.models = []
    native.modelCatalogState = { status: 'failed', updatedAt: 1, error: 'catalog HTTP 503' }
    const refresh = spyOn(native, 'refreshModels').mockImplementation(async () => { throw new Error('must not refresh') })
    const choose = spyOn(codexAccountScheduler, 'choose').mockResolvedValue({ selected: null, candidates: [] })
    const read = spyOn(usageModule, 'readUsage').mockImplementation(async () => { throw new Error('must not fetch usage') })
    spies.push(refresh, choose, read)
    await runAndSettle(s, 'codex-accounts', 'owner')
    expect(refresh).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(choose).not.toHaveBeenCalled()
    expect(cardViews.at(-1)?.phase).toBe('accounts')
    expect(cardViews.at(-1)?.details).toContain('catalog HTTP 503')
  })

  test('account list responds before an existing catalog refresh and uses its result on the next read', async () => {
    const s = session(); s.selectedModel = null
    const native = getTokenSourceForAccount('codex-sub')!
    native.defaultModel = ''
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const refresh = spyOn(native, 'refreshModels').mockImplementation(async () => {
      await gate
      native.defaultModel = 'loaded-model'; native.modelCatalogState = { status: 'ready', updatedAt: 2 }
    })
    const choose = spyOn(codexAccountScheduler, 'choose').mockResolvedValue({ selected: null, candidates: [] })
    spies.push(refresh, choose)
    const loading = refreshAllTokenSourceModels()
    const command = s.runCommand('codex-accounts', 'owner')
    await new Promise(resolve => setTimeout(resolve, 0))
    const waiting = cardViews.at(-1)?.phase
    release(); await loading; await command
    expect(waiting).toBe('accounts')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(choose).not.toHaveBeenCalled()
    await runAndSettle(s, 'codex-accounts', 'owner')
    expect(choose).toHaveBeenCalledWith({ model: 'loaded-model', effort: 'high' })
  })

  test('hi with a remark forces that account for one launch without persisting it or checking its catalog', async () => {
    const account = store.ensure('强制 Plus')
    const s = session(); s.selectedEffort = 'ultra'
    const namedSource = s.tokenSource('codex-sub').forAccount(account.id)
    namedSource.enabled = false; namedSource.models = []; namedSource.modelCatalogState = { status: 'failed', error: 'offline' }
    let override: string | undefined
    s.spawnAgent = () => {
      override = s.codexStartAccountOverride
      const proc = new Proc(); procs.push(proc); bindProcessCodexAccount(proc, override!)
      return proc
    }
    const console = spyOn(s, 'showConsole').mockResolvedValue(undefined); spies.push(console)
    expect(await runAndSettle(s, 'HI 强制 Plus', 'owner')).toBe(true)
    expect(override).toBe(account.id)
    expect(s.codexAccountId()).toBe(account.id)
    expect(store.preferred(s.sessionName)).toBeNull()
    expect(s.codexStartAccountOverride).toBeUndefined()
    expect(cardViews.at(-1)).toMatchObject({ phase: 'current', current: account.name })
    expect(console).toHaveBeenCalledTimes(1)
  })
  test('hi named replaces a running account through native resume; unknown names and failed startup do not select another', async () => {
    const account = store.ensure('next')
    const s = session()
    const old = new Proc(); procs.push(old); bindProcessCodexAccount(old, 'default'); s.proc = old; s.wireProc(old)
    let resumed: any
    s.spawnAgent = (ref: any) => {
      resumed = ref
      const proc = new Proc(); procs.push(proc); bindProcessCodexAccount(proc, s.codexStartAccountOverride)
      return proc
    }
    spies.push(spyOn(s, 'showConsole').mockResolvedValue(undefined))
    await runAndSettle(s, 'hi next', 'owner')
    expect(resumed.sessionId).toBe('shared-thread'); expect(old.killCalls).toBe(1)
    expect(s.codexAccountId()).toBe(account.id)
    await runAndSettle(s, 'hi unknown', 'owner')
    expect(s.codexAccountId()).toBe(account.id); expect(cardViews.at(-1)?.phase).toBe('error')
    await s.stop('cleanup', { announce: false })
    s.spawnAgent = () => { throw new Error('native auth failed') }
    await runAndSettle(s, 'hi next', 'owner')
    expect(cardViews.at(-1)?.message).toContain('native auth failed')
    expect(store.preferred(s.sessionName)).toBeNull(); expect(s.codexStartAccountOverride).toBeUndefined()
  })
  test('rs with a remark restarts onto that account, also when it is the one in use; an unknown remark leaves the process alone', async () => {
    const account = store.ensure('next')
    const s = session()
    const old = new Proc(); procs.push(old); bindProcessCodexAccount(old, 'default'); s.proc = old; s.wireProc(old)
    const launches: Array<{ account: string; thread?: string }> = []
    s.spawnAgent = (ref: any) => {
      launches.push({ account: s.codexStartAccountOverride, thread: ref?.sessionId })
      const proc = new Proc(); procs.push(proc); bindProcessCodexAccount(proc, s.codexStartAccountOverride)
      return proc
    }
    spies.push(spyOn(s, 'showConsole').mockResolvedValue(undefined))
    // hi 备注：账号已在使用时只展示状态，不重启。
    await runAndSettle(s, 'hi default', 'owner')
    expect(old.killCalls).toBe(0); expect(launches).toEqual([])
    // rs 备注：同一个账号也重启，并恢复原 thread。
    expect(await runAndSettle(s, 'rs default', 'owner')).toBe(true)
    expect(old.killCalls).toBe(1)
    expect(launches).toEqual([{ account: 'default', thread: 'shared-thread' }])
    expect(cardViews.at(-1)).toMatchObject({ phase: 'current', title: '已重启到指定账号', current: store.get('default').name })
    const second = s.proc
    expect(await runAndSettle(s, 'RS  next', 'owner')).toBe(true)
    expect(second.killCalls).toBe(1)
    expect(launches.at(-1)).toEqual({ account: account.id, thread: 'shared-thread' })
    expect(s.codexAccountId()).toBe(account.id)
    expect(store.preferred(s.sessionName)).toBeNull(); expect(s.codexStartAccountOverride).toBeUndefined()
    const live = s.proc
    await runAndSettle(s, 'rs unknown', 'owner')
    expect(cardViews.at(-1)?.phase).toBe('error')
    expect(live.killCalls).toBe(0); expect(s.proc).toBe(live)
    expect(s.codexAccountId()).toBe(account.id)
    await s.stop('cleanup', { announce: false })
  })
  test('hi named resumes the stopped conversation without clearing its history or turn anchors', async () => {
    const account = store.ensure('next')
    const s = session()
    const old = new Proc(); procs.push(old); bindProcessCodexAccount(old, 'default'); s.proc = old; s.wireProc(old)
    const ref = { provider: 'codex' as const, sessionId: old.sessionId, cwd: s.workDir }
    const anchor = { checkpoint: { provider: 'codex' as const, kind: 'turn' as const, id: 'completed-turn', source: ref },
      preview: 'completed work', ts: 1, writes: [] }
    turnAnchorsBySession.set(s.sessionName, [anchor])
    await s.stop('已取消额度恢复', { announce: false })
    expect(s.proc).toBeNull()
    let resumed: unknown
    s.spawnAgent = (source: unknown) => {
      resumed = source
      const proc = new Proc(); procs.push(proc); bindProcessCodexAccount(proc, s.codexStartAccountOverride)
      proc.sendInitialize = () => { proc.emit('init', { session_id: proc.sessionId }) }
      return proc
    }
    spies.push(spyOn(s, 'showConsole').mockResolvedValue(undefined))
    await runAndSettle(s, 'hi next', 'owner')
    expect(resumed).toEqual(ref)
    expect(s.lastSessionRef).toEqual(ref)
    expect(resumeRefs.get(`${s.sessionName}:codex`)).toEqual(ref)
    expect(turnAnchorsBySession.get(s.sessionName)).toEqual([anchor])
    expect(clearedResumes).toEqual([])
    expect(s.codexAccountId()).toBe(account.id)
  })
  test.each([
    ['resume', false], ['resume', true], ['fork', false], ['fork', true],
  ] as const)('hi named retains a %s launch waiting for its first account (stopped: %s)', async (kind, stopped) => {
    const account = store.ensure('next')
    const s = session()
    const prior = { provider: 'codex' as const, sessionId: 'prior-thread', cwd: s.workDir }
    s.lastSessionRef = prior; s.lastSessionId = prior.sessionId
    resumeRefs.set(`${s.sessionName}:codex`, prior)
    const launch = { kind, source: { provider: 'codex' as const, sessionId: 'selected-history', cwd: s.workDir } }
    const waiting = new Proc() as any; procs.push(waiting)
    waiting.sessionId = null; waiting.launchKind = kind
    waiting.isConversationResumable = () => false
    waiting.quotaWaitPromise = () => Promise.resolve()
    waiting.initializationPromise = () => new Promise(() => {})
    waiting.turnRetry = { reason: 'quota', phase: 'waiting', message: '等待额度恢复', attempt: 0, delayMs: 60_000 }
    s.spawnAgent = () => waiting
    expect(await s.rollbackTo(launch, undefined, { announce: false })).toBe(true)
    expect(s.status).toBe('starting')
    if (stopped) await s.stop('已取消额度恢复', { announce: false })
    let restarted: unknown
    s.spawnAgent = () => {
      restarted = s.pendingConversationLaunch
      const proc = new Proc(); procs.push(proc); bindProcessCodexAccount(proc, s.codexStartAccountOverride)
      proc.launchKind = kind; proc.sessionId = kind === 'fork' ? 'forked-history' : launch.source.sessionId
      proc.sendInitialize = () => { proc.emit('init', { session_id: proc.sessionId }) }
      return proc
    }
    spies.push(spyOn(s, 'showConsole').mockResolvedValue(undefined))
    await runAndSettle(s, 'hi next', 'owner')
    expect(restarted).toEqual(launch)
    expect(s.lastSessionId).toBe(kind === 'fork' ? 'forked-history' : launch.source.sessionId)
    expect(clearedResumes).toEqual([])
    expect(waiting.killCalls).toBe(1)
    expect(s.codexAccountId()).toBe(account.id)
    const materializedId = s.lastSessionId
    await s.stop('再次换号', { announce: false })
    let resumed: any
    s.spawnAgent = (ref: unknown) => {
      resumed = ref
      expect(s.pendingConversationLaunch).toBeNull()
      const proc = new Proc(); procs.push(proc); bindProcessCodexAccount(proc, s.codexStartAccountOverride)
      proc.sessionId = materializedId
      proc.sendInitialize = () => { proc.emit('init', { session_id: proc.sessionId }) }
      return proc
    }
    await runAndSettle(s, 'hi default', 'owner')
    expect(resumed).toEqual({ provider: 'codex', sessionId: materializedId, cwd: s.workDir })
    expect(clearedResumes).toEqual([])
  })
  test('an explicit fresh start after cancelling a quota wait still clears the old conversation', async () => {
    const s = session()
    const prior = { provider: 'codex' as const, sessionId: 'prior-thread', cwd: s.workDir }
    s.lastSessionRef = prior; s.lastSessionId = prior.sessionId
    resumeRefs.set(`${s.sessionName}:codex`, prior)
    const waiting = new Proc() as any; procs.push(waiting)
    waiting.sessionId = null; waiting.isConversationResumable = () => false
    waiting.quotaWaitPromise = () => Promise.resolve()
    waiting.initializationPromise = () => new Promise(() => {})
    waiting.turnRetry = { reason: 'quota', phase: 'waiting', message: '等待额度恢复', attempt: 0, delayMs: 60_000 }
    s.spawnAgent = () => waiting
    await s.rollbackTo({ kind: 'fork', source: prior }, undefined, { announce: false })
    await s.stop('已取消额度恢复', { announce: false })
    const fresh = new Proc(); procs.push(fresh)
    fresh.launchKind = 'fresh'; fresh.sessionId = 'fresh-thread'; fresh.isConversationResumable = () => false
    fresh.sendInitialize = () => { fresh.emit('init', { session_id: fresh.sessionId }) }
    s.spawnAgent = (ref: unknown) => { expect(ref).toBeUndefined(); expect(s.pendingConversationLaunch).toBeNull(); return fresh }
    expect(await s.start({ announce: false })).toBe(true)
    expect(s.lastSessionRef).toBeNull()
    expect(resumeRefs.has(`${s.sessionName}:codex`)).toBe(false)
    expect(s.codexQuotaWaitLaunch).toBeNull()
  })
  test.each(['resume', 'fork'] as const)('restart retains a pending %s launch after the quota wait is stopped', async kind => {
    const s = session()
    const launch = { kind, source: { provider: 'codex' as const, sessionId: 'selected-history', cwd: s.workDir } }
    const waiting = new Proc() as any; procs.push(waiting)
    waiting.sessionId = null; waiting.isConversationResumable = () => false
    waiting.quotaWaitPromise = () => Promise.resolve()
    waiting.initializationPromise = () => new Promise(() => {})
    waiting.turnRetry = { reason: 'quota', phase: 'waiting', message: '等待额度恢复', attempt: 0, delayMs: 60_000 }
    s.spawnAgent = () => waiting
    await s.rollbackTo(launch, undefined, { announce: false })
    await s.stop('已取消额度恢复', { announce: false })
    let restarted: unknown
    s.spawnAgent = (_ref: unknown, explicitLaunch: unknown) => {
      restarted = explicitLaunch
      const proc = new Proc(); procs.push(proc)
      proc.launchKind = kind; proc.sessionId = kind === 'fork' ? 'forked-history' : launch.source.sessionId
      proc.sendInitialize = () => { proc.emit('init', { session_id: proc.sessionId }) }
      return proc
    }
    expect(await s.restart(true, { announce: false })).toBe(true)
    expect(restarted).toEqual(launch)
    expect(s.lastSessionId).toBe(kind === 'fork' ? 'forked-history' : launch.source.sessionId)
    expect(clearedResumes).toEqual([])
  })
  test.each(['claude', 'codex'] as const)('leaving the subscription for %s discards its unmaterialized fork intent', async provider => {
    const s = session()
    const prior = { provider: 'codex' as const, sessionId: 'prior-thread', cwd: s.workDir }
    s.lastSessionRef = prior; s.lastSessionId = prior.sessionId
    resumeRefs.set(`${s.sessionName}:codex`, prior)
    const waiting = new Proc() as any; procs.push(waiting)
    waiting.sessionId = null; waiting.isConversationResumable = () => false
    waiting.quotaWaitPromise = () => Promise.resolve()
    waiting.initializationPromise = () => new Promise(() => {})
    waiting.turnRetry = { reason: 'quota', phase: 'waiting', message: '等待额度恢复', attempt: 0, delayMs: 60_000 }
    s.spawnAgent = () => waiting
    await s.rollbackTo({ kind: 'fork', source: { ...prior, sessionId: 'discarded-fork-source' } }, undefined, { announce: false })
    await s.stop('切换来源', { announce: false })
    const alternate = { ...source(), id: 'alternate', agent: provider }
    registerTokenSource(alternate)
    await s.applyModelSelection(provider, 'shared-model', 'high', alternate.id)
    let resumed: unknown
    s.spawnAgent = (ref: unknown, explicitLaunch: unknown) => {
      resumed = ref; expect(explicitLaunch).toBeUndefined()
      const proc = new Proc(); procs.push(proc); bindProcessCodexAccount(proc, s.codexStartAccountOverride)
      return proc
    }
    spies.push(spyOn(s, 'showConsole').mockResolvedValue(undefined))
    // Named hi now follows the selected Agent; explicitly return to Codex
    // before testing its preserved resume point after leaving the source.
    if (provider === 'claude') await s.applyModelSelection('codex', 'shared-model', 'high', 'codex-sub')
    await runAndSettle(s, 'hi default', 'owner')
    expect(resumed).toEqual(prior)
  })
  test('named hi with embedded newlines is not consumed as an account command', async () => {
    const s = session()
    const dispatch = spyOn(accountCommands, 'runCodexNamedHi').mockResolvedValue(undefined); spies.push(dispatch)
    expect(await runAndSettle(s, 'hi remark\ncontinue task', 'owner')).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
  })
  test('auto clears manual preference and temporary sessions inherit auto without pinning the running account', async () => {
    const account = store.ensure('manual')
    const s = session(); store.select(s.sessionName, account.id)
    await runAndSettle(s, 'codex-auto', 'owner')
    expect(store.preferred(s.sessionName)).toBeNull()
    expect(cardViews.at(-1)?.selected).toContain('自动')
    const proc = new Proc(); procs.push(proc); bindProcessCodexAccount(proc, account.id); s.proc = proc
    const routing = s.conversationRouting()
    expect(routing).toMatchObject({ codexAccountId: account.id, codexAccountAutomatic: true })
    const next = session(); store.select(next.sessionName, account.id)
    next.applyConversationRouting(routing)
    expect(store.preferred(next.sessionName)).toBeNull()
  })

  test('quota wait releases startup actor with an explicit waiting state, so stop can cancel', async () => {
    const s = session()
    const proc = new Proc() as any; procs.push(proc)
    proc.sessionId = null
    proc.quotaWaitPromise = () => Promise.resolve()
    proc.initializationPromise = () => new Promise(() => {})
    proc.turnRetry = { reason: 'quota', phase: 'waiting', message: '等待额度恢复', attempt: 0, delayMs: 60_000 }
    s.spawnAgent = () => proc
    expect(await s.start({ announce: false })).toBe(true)
    expect(s.status).toBe('starting')
    expect(s.initCount).toBe(0)
    const replacements: string[] = []
    spies.push(spyOn(s, 'replaceStatusCardWithConsole').mockImplementation(async (_card: any, status: string) => { replacements.push(status) }))
    spies.push(spyOn(s, 'openStatusCard').mockResolvedValue(null))
    await runAndSettle(s, 'hi', 'owner')
    expect(replacements).toEqual([])
    await runAndSettle(s, 'stop', 'owner')
    expect(proc.isAlive()).toBe(false)
  })

  test('footer uses only the live account quota even when a different account is selected for restart', async () => {
    const account = store.ensure('next')
    const s = session()
    const proc = new Proc() as any; procs.push(proc)
    bindProcessCodexAccount(proc, 'default')
    s.proc = proc
    store.select(s.sessionName, account.id)
    let reads = 0
    proc.readRateLimits = async () => {
      reads++
      return { rateLimits: { primary: { usedPercent: 11, windowDurationMins: 300 }, secondary: { usedPercent: 23, windowDurationMins: 10080 },
        credits: { hasCredits: true, unlimited: false, balance: '62500' } } }
    }
    await refreshUsageFromConnection(() => proc.readRateLimits(), 'default')
    reads = 0
    const suffix = await s.footerUsageSuffix('codex', proc, 'codex-sub', s.currentTokenSource(), null)
    expect(suffix).toBe('  |  11%·[23%] · 积分 62.5k')
    expect(reads).toBe(0)
    expect(s.codexAccountId()).toBe('default')
    expect(suffix).not.toContain('账号')
    expect(suffix).not.toContain('份额')
  })

  test('footer retains the live account quota across failed refreshes and updates it after recovery', async () => {
    const account = store.ensure('footer-cache')
    const next = store.ensure('footer-next')
    const s = session()
    const proc = new Proc() as any; procs.push(proc)
    bindProcessCodexAccount(proc, account.id)
    s.proc = proc
    store.select(s.sessionName, next.id)
    const response = (percent: number) => ({ rateLimits: {
      primary: { usedPercent: percent, windowDurationMins: 300 },
      secondary: { usedPercent: 23, windowDurationMins: 10080 },
      credits: { hasCredits: true, unlimited: false, balance: String(100 - percent) },
    } })
    const cached = await refreshUsageFromConnection(async () => response(11), account.id)
    await refreshUsageFromConnection(async () => response(99), next.id)
    let reads = 0
    proc.readRateLimits = async () => { reads++; throw new Error('quota read failed') }
    try {
      expect(await s.footerUsageSuffix('codex', proc, 'codex-sub', s.currentTokenSource(), null)).toBe('  |  11%·[23%] · 积分 89')
      expect(reads).toBe(0)
      quotaNow += 60_000
      await refreshUsageFromConnection(() => proc.readRateLimits(), account.id)
      for (let attempt = 0; attempt < 2; attempt++) {
        const suffix = await s.footerUsageSuffix('codex', proc, 'codex-sub', s.currentTokenSource(), null)
        expect(suffix).toBe('  |  11%·[23%] · 积分 89')
        expect(peekUsage(account.id)?.state).toBe('ok')
        expect(cached).toBe(peekSuccessfulUsage(account.id))
      }
      expect(reads).toBe(1)
      proc.readRateLimits = async () => response(15)
      quotaNow += 60_000
      await refreshUsageFromConnection(() => proc.readRateLimits(), account.id)
      expect(await s.footerUsageSuffix('codex', proc, 'codex-sub', s.currentTokenSource(), null))
        .toBe('  |  15%·[23%] · 积分 85')
    } finally {
      usageModule.invalidateCodexUsage(account.id)
      usageModule.invalidateCodexUsage(next.id)
    }
  })

  test('footer keeps MISS for cold caches, invalidated logins and malformed fresh percentages', async () => {
    const account = store.ensure('footer-missing')
    const s = session()
    const proc = new Proc() as any; procs.push(proc)
    bindProcessCodexAccount(proc, account.id); s.proc = proc
    const read = () => s.footerUsageSuffix('codex', proc, 'codex-sub', s.currentTokenSource(), null)
    try {
      proc.readRateLimits = async () => { throw new Error('quota read failed') }
      expect(await read()).toBe('  |  额度 MISS')
      quotaNow += 60_000
      await refreshUsageFromConnection(async () => ({ rateLimits: {
        primary: { usedPercent: 11, windowDurationMins: 300 },
      } }), account.id)
      proc.readRateLimits = async () => { throw new Error('HTTP 401 unauthorized') }
      quotaNow += 60_000
      await refreshUsageFromConnection(() => proc.readRateLimits(), account.id)
      expect(await read()).toBe('  |  额度 MISS')
      proc.readRateLimits = async () => ({ rateLimits: {
        primary: { usedPercent: null, windowDurationMins: 300 },
      } })
      quotaNow += 60_000
      await refreshUsageFromConnection(() => proc.readRateLimits(), account.id)
      expect(await read()).toBe('  |  MISS · 积分 MISS')
    } finally { usageModule.invalidateCodexUsage(account.id) }
  })

  test('a closing footer keeps its original account when the process switches before quota rendering', async () => {
    const account = store.ensure('footer-old')
    const next = store.ensure('footer-new')
    const s = session()
    const proc = new Proc() as any; procs.push(proc)
    bindProcessCodexAccount(proc, account.id); s.proc = proc
    let reads = 0
    proc.readRateLimits = async () => { reads++; throw new Error('must not read the replacement account') }
    try {
      await refreshUsageFromConnection(async () => ({ rateLimits: {
        primary: { usedPercent: 11, windowDurationMins: 300 },
        credits: { hasCredits: true, unlimited: false, balance: '50' },
      } }), account.id)
      const cache = usageModule.captureCodexUsageCache(account.id)
      await refreshUsageFromConnection(async () => ({ rateLimits: {
        primary: { usedPercent: 99, windowDurationMins: 300 },
        credits: { hasCredits: true, unlimited: false, balance: '9000' },
      } }), next.id)
      bindProcessCodexAccount(proc, next.id)
      expect(await s.footerUsageSuffix('codex', proc, 'codex-sub', s.currentTokenSource(), cache))
        .toBe('  |  11% · 积分 50')
      expect(reads).toBe(0)
      usageModule.invalidateCodexUsage(account.id)
      expect(await s.footerUsageSuffix('codex', proc, 'codex-sub', s.currentTokenSource(), cache))
        .toBe('  |  额度 MISS')
    } finally { usageModule.invalidateCodexUsage(account.id) }
  })

  test('a quota reset invalidates the cache and late background response without delaying the footer', async () => {
    const account = store.ensure('footer-reset')
    const s = session()
    const proc = new Proc() as any; procs.push(proc)
    bindProcessCodexAccount(proc, account.id); s.proc = proc
    const response = { rateLimits: { primary: { usedPercent: 11, windowDurationMins: 300 },
      credits: { hasCredits: true, unlimited: false, balance: '50' } } }
    await refreshUsageFromConnection(async () => response, account.id)
    quotaNow += 60_000
    let release!: (value: any) => void
    proc.readRateLimits = () => new Promise(resolve => { release = resolve })
    const pending = refreshUsageFromConnection(() => proc.readRateLimits(), account.id)
    await Promise.resolve()
    expect(await s.footerUsageSuffix('codex', proc, 'codex-sub', s.currentTokenSource(), null)).toBe('  |  11% · 积分 50')
    try {
      usageModule.invalidateCodexUsage(account.id)
      await refreshUsageFromConnection(async () => ({ rateLimits: {
        primary: { usedPercent: 0, windowDurationMins: 300 },
        credits: { hasCredits: false, unlimited: false, balance: '0' },
      } }), account.id)
      release(response)
      expect(await pending).toBeNull()
      expect(await s.footerUsageSuffix('codex', proc, 'codex-sub', s.currentTokenSource(), null)).toBe('  |  0%')
      expect(peekSuccessfulUsage(account.id)?.fiveHour?.percent).toBe(0)
    } finally {
      release(response)
      await pending
      usageModule.invalidateCodexUsage(account.id)
    }
  })

  test('hi peer account names follow the live Codex process, including automatic switches', () => {
    const active = store.ensure('实际账号')
    const pending = store.ensure('下次账号')
    const s = session()
    const proc = new Proc() as any; procs.push(proc)
    s.proc = proc
    proc.codexAccountSelectionMode = () => null
    expect(s.peerSnapshot().codexAccountName).toBeUndefined()
    proc.codexAccountSelectionMode = () => 'automatic'
    bindProcessCodexAccount(proc, active.id)
    store.select(s.sessionName, pending.id)
    expect(s.peerSnapshot().codexAccountName).toBe('实际账号')
    bindProcessCodexAccount(proc, 'default')
    expect(s.peerSnapshot().codexAccountName).toBe('默认')
    proc.turnRetry = { reason: 'quota', phase: 'waiting' }
    expect(s.peerSnapshot().codexAccountName).toBeUndefined()
    proc.turnRetry = null
    for (const provider of ['claude', 'dsh']) {
      proc.provider = provider
      expect(s.peerSnapshot().codexAccountName).toBeUndefined()
    }
    proc.provider = 'codex'
    proc.alive = false
    expect(s.peerSnapshot().codexAccountName).toBeUndefined()
    proc.alive = true
  })

  test('group hi and the 1:1 rows follow the live process\'s own source, not the next-start selection', async () => {
    const balance = { state: 'ok' as const, kind: 'balance' as const, balance: { remaining: 42, currency: 'USD' }, windows: [] }
    const relay: TokenSource = { ...source(), id: 'relay:site:codex', kind: 'relay-openai-codex', display: 'Site',
      usageAccount: { id: 'relay:site', label: 'Site' }, readUsage: async () => balance,
      codexApiProvider: { id: 'relay-site', name: 'Site', baseUrl: 'https://relay.example.test/v1', envKey: 'RELAY_KEY' } as any }
    registerTokenSource(relay)
    const s = session()
    s.selectedTokenSourceId = relay.id
    // A plain Codex API process: never bound to a subscription account.
    const proc = new Proc() as any; procs.push(proc)
    proc.tokenSourceId = relay.id
    s.proc = proc
    const onRelay = { id: 'relay:site', label: 'Site', usage: balance }
    expect(await s.consoleAccount()).toEqual(onRelay)
    // `codex-account 备注` switches only the next start; the running relay process still decides.
    s.selectedTokenSourceId = 'codex-sub'
    expect(await s.consoleAccount()).toEqual(onRelay)
    expect(s.peerSnapshot().codexAccountName).toBeUndefined()
    // The relay leaves the config while its process still runs: no subscription account stands in for it.
    resetTokenSourceRegistry()
    registerTokenSource(source())
    s.selectedTokenSourceId = relay.id
    expect(await s.consoleAccount()).toBeNull()
    expect(s.peerSnapshot().codexAccountName).toBeUndefined()
  })

  test('account cards name a running relay Codex process instead of claiming 默认, and hi default switches away from it', async () => {
    const relay: TokenSource = { ...source(), id: 'relay:site:codex', kind: 'relay-openai-codex', display: 'Site',
      usageAccount: { id: 'relay:site', label: 'Site' },
      codexApiProvider: { id: 'relay-site', name: 'Site', baseUrl: 'https://relay.example.test/v1', envKey: 'RELAY_KEY' } as any }
    registerTokenSource(relay)
    const account = store.ensure('工作')
    const s = session()
    s.selectedTokenSourceId = relay.id
    // A plain Codex API process: never bound to a subscription account.
    const proc = new Proc() as any; procs.push(proc)
    proc.tokenSourceId = relay.id
    s.proc = proc; s.wireProc(proc)
    store.select(s.sessionName, account.id)
    expect(s.codexAccountId()).toBe(account.id)
    await runAndSettle(s, 'codex-account', 'owner')
    expect(cardViews.at(-1)).toMatchObject({ phase: 'current', current: '中转站 · Site', selected: '工作' })
    await runAndSettle(s, 'codex-auto', 'owner')
    expect(cardViews.at(-1)).toMatchObject({ phase: 'selected', current: '中转站 · Site' })
    // `codex-account default` only switches the next start; the relay process keeps running.
    await runAndSettle(s, 'codex-account default', 'owner')
    expect(cardViews.at(-1)).toMatchObject({ phase: 'selected', current: '中转站 · Site', selected: '默认' })
    expect(s.selectedTokenSourceId).toBe('codex-sub')
    expect(proc.killCalls).toBe(0)
    // hi default must not report the relay process as 「默认」: it replaces the process.
    let spawned: any = null
    s.spawnAgent = () => { spawned = new Proc(); procs.push(spawned); bindProcessCodexAccount(spawned, 'default'); return spawned }
    const statuses: string[] = []
    expect(await s.startWithCodexAccount('default', { announce: false, onStatus: (status: string) => statuses.push(status) })).toBe(true)
    expect(statuses.some(status => status.includes('正在使用'))).toBe(false)
    expect(proc.killCalls).toBe(1)
    expect(s.proc).toBe(spawned)
    expect(s.codexAccountId()).toBe('default')
    // The relay leaves the config while its process still runs: still not a subscription account.
    const orphan = new Proc() as any; procs.push(orphan)
    orphan.tokenSourceId = 'relay:gone:codex'
    s.proc = orphan
    await runAndSettle(s, 'codex-account', 'owner')
    expect(cardViews.at(-1)).toMatchObject({ phase: 'current', current: '中转站 · MISS' })
  })

  test('while the subscription process is still choosing its first account the cards say 选号中, as the start card does', async () => {
    const next = store.ensure('下次账号')
    const s = session()
    store.select(s.sessionName, next.id)
    // Started (or waiting for quota) but not yet bound to any account.
    const proc = new Proc() as any; procs.push(proc)
    s.proc = proc; s.wireProc(proc)
    expect(s.accountAssignmentLabel()).toBe('Codex·选号中')
    await runAndSettle(s, 'codex-account', 'owner')
    expect(cardViews.at(-1)).toMatchObject({ phase: 'current', current: '选号中', selected: '下次账号' })
    await runAndSettle(s, 'codex-auto', 'owner')
    expect(cardViews.at(-1)).toMatchObject({ phase: 'selected', current: '选号中' })
    // Once it settles on an account the cards name that account, not the next start's choice.
    store.select(s.sessionName, next.id)
    bindProcessCodexAccount(proc, 'default')
    await runAndSettle(s, 'codex-account', 'owner')
    expect(cardViews.at(-1)).toMatchObject({ phase: 'current', current: '默认', selected: '下次账号' })
  })

  test('group hi shows the cached quota of the account the live Codex process uses, not the next selection', async () => {
    const active = store.ensure('实际账号')
    const next = store.ensure('下次账号')
    const s = session()
    const proc = new Proc() as any; procs.push(proc)
    s.proc = proc
    // Not settled on an account yet: no account, and no other account's quota in its place.
    proc.codexAccountSelectionMode = () => null
    expect(await s.consoleAccount()).toBeNull()
    proc.codexAccountSelectionMode = () => 'automatic'
    bindProcessCodexAccount(proc, active.id)
    store.select(s.sessionName, next.id)
    await refreshUsageFromConnection(async () => ({ rateLimits: {
      primary: { usedPercent: 34, windowDurationMins: 300 },
      credits: { hasCredits: false, unlimited: false, balance: '0' },
    } }), active.id)
    try {
      const account = await s.consoleAccount()
      expect(account).toMatchObject({ id: `codex:${active.id}`, label: 'Codex·实际账号' })
      expect(account.usage.windows.map((window: any) => [window.kind, window.percent])).toEqual([['fiveHour', 34]])
      const opts = await s.buildConsoleOpts()
      expect(opts.account).toEqual(account)
      expect(opts).not.toHaveProperty('peers')
      // Waiting for quota means no settled account either.
      proc.turnRetry = { reason: 'quota', phase: 'waiting' }
      expect(await s.consoleAccount()).toBeNull()
    } finally {
      proc.turnRetry = null
      usageModule.invalidateCodexUsage(active.id)
    }
  })

  test('only codex-prefixed commands enter account management', async () => {
    const s = session()
    const dispatch = spyOn(accountCommands, 'runCodexAccountCommand').mockResolvedValue(undefined)
    spies.push(dispatch)
    for (const raw of ['login', 'login 工作', 'accounts', 'account', 'account default',
      'login-cancel', 'login-cancel 工作', 'codex-login\n工作', 'codex-login 工作\n继续解释',
      'account-delete 工作', 'codex-account-delete 工作\n继续解释', 'reset', 'codex-reset 工作\n继续解释']) {
      expect(await runAndSettle(s, raw, 'owner')).toBe(false)
    }
    expect(dispatch).not.toHaveBeenCalled()
    const commands = [
      ['codex-login', 'login', ''],
      ['codex-login 工作 订阅', 'login', '工作 订阅'],
      ['codex-login-cancel 工作 订阅', 'login-cancel', '工作 订阅'],
      ['codex-accounts', 'accounts', ''],
      ['codex-account', 'account', ''],
      [' CODEX-ACCOUNT\tdefault ', 'account', 'default'],
      ['codex-account-delete', 'account-delete', ''],
      [' CODEX-ACCOUNT-DELETE\t工作 订阅 ', 'account-delete', '工作 订阅'],
      ['codex-reset', 'reset', ''],
      [' CODEX-RESET\t工作 订阅 ', 'reset', '工作 订阅'],
    ]
    for (const [raw, command, argument] of commands) {
      expect(await runAndSettle(s, raw, 'owner', 'message-123')).toBe(true)
      expect(dispatch).toHaveBeenLastCalledWith(s, command, argument, 'owner', 'message-123')
    }
    expect(sentTexts).toHaveLength(0)
    expect(sentCards).toHaveLength(0)
  })

  test('reset targets the running account during a turn and keeps message retries idempotent', async () => {
    const s = session()
    const active = store.ensure('当前账号'); const next = store.ensure('下次账号')
    const proc = new Proc(); procs.push(proc); bindProcessCodexAccount(proc, active.id)
    s.proc = proc; s.turnActive = true; store.select(s.sessionName, next.id)
    const consume = spyOn(usageModule, 'consumeCodexResetCredit').mockResolvedValue({ outcome: 'reset',
      usage: { state: 'ok', fiveHour: null, weekly: { percent: 3, resetsAt: null }, resetCredits: 0, fetchedAt: 1 } })
    spies.push(consume)
    expect(await runAndSettle(s, 'codex-reset', 'owner', 'same-message')).toBe(true)
    const key = consume.mock.calls[0][1]
    expect(consume).toHaveBeenLastCalledWith(active.id, key)
    expect(cardViews.at(-1)).toMatchObject({ phase: 'success', name: active.name, title: '额度已重置', resetUsage: { resetCredits: 0 } })
    await runAndSettle(s, 'codex-reset', 'owner', 'same-message')
    expect(consume).toHaveBeenLastCalledWith(active.id, key)
    await runAndSettle(s, 'codex-reset', 'owner', 'new-message')
    expect(consume.mock.calls[2][1]).not.toBe(key)
    expect(store.preferred(s.sessionName)).toBe(next.id)
    expect(proc.killCalls).toBe(0); expect(s.proc).toBe(proc)
    s.turnActive = false
  })

  test('explicit reset works without a current process and reports every service outcome', async () => {
    const s = session(); const account = store.ensure('工作 订阅')
    const consume = spyOn(usageModule, 'consumeCodexResetCredit'); spies.push(consume)
    for (const [outcome, phase, title] of [
      ['alreadyRedeemed', 'success', '本次重置已完成'], ['nothingToReset', 'current', '无需重置'], ['noCredit', 'warning', '没有可用重置卡'],
    ] as const) {
      consume.mockResolvedValue({ outcome, usage: { state: 'ok', fiveHour: null, weekly: null, resetCredits: 0, fetchedAt: 1 } })
      await runAndSettle(s, 'codex-reset 工作 订阅', 'owner', outcome)
      expect(consume.mock.calls.at(-1)?.[0]).toBe(account.id)
      expect(cardViews.at(-1)).toMatchObject({ phase, title, name: account.name })
    }
    await runAndSettle(s, 'codex-reset default', 'owner', 'default-message')
    expect(consume.mock.calls.at(-1)?.[0]).toBe('default')
    expect(s.proc).toBeNull(); expect(store.preferred(s.sessionName)).toBeNull()
  })

  test('reset refuses an unknown target, missing message ID, or unknown current account', async () => {
    const s = session()
    const consume = spyOn(usageModule, 'consumeCodexResetCredit'); spies.push(consume)
    await runAndSettle(s, 'codex-reset', 'owner', 'not-running')
    expect(JSON.stringify(sentCards.at(-1))).toContain('没有正在使用')
    await runAndSettle(s, 'codex-reset default', 'owner')
    expect(JSON.stringify(sentCards.at(-1))).toContain('缺少消息 ID')
    await runAndSettle(s, 'codex-reset missing', 'owner', 'unknown-name')
    expect(JSON.stringify(sentCards.at(-1))).toContain('不存在')
    const proc = new Proc() as any; procs.push(proc); s.proc = proc
    proc.provider = 'claude'
    await runAndSettle(s, 'codex-reset', 'owner', 'wrong-provider')
    proc.provider = 'codex'; proc.codexAccountSelectionMode = () => null
    await runAndSettle(s, 'codex-reset', 'owner', 'selecting')
    proc.codexAccountSelectionMode = () => 'automatic'; proc.turnRetry = { reason: 'quota', phase: 'waiting' }
    await runAndSettle(s, 'codex-reset', 'owner', 'quota-wait')
    expect(consume).not.toHaveBeenCalled()
  })

  test('bare reset in a relay Codex session never spends the default account credit', async () => {
    const s = session(); s.selectedTokenSourceId = 'relay-x'
    const consume = spyOn(usageModule, 'consumeCodexResetCredit').mockResolvedValue({ outcome: 'reset',
      usage: { state: 'ok', fiveHour: null, weekly: null, resetCredits: 0, fetchedAt: 1 } })
    spies.push(consume)
    // An API relay CodexProcess is never bound to a subscription account and has no selection mode.
    const proc = new Proc() as any; procs.push(proc); proc.tokenSourceId = 'relay-x'; s.proc = proc
    await runAndSettle(s, 'codex-reset', 'owner', 'relay-bare')
    expect(consume).not.toHaveBeenCalled()
    expect(JSON.stringify(sentCards.at(-1))).toContain('没有正在使用')
    await runAndSettle(s, 'codex-reset default', 'owner', 'relay-explicit')
    expect(consume.mock.calls.at(-1)?.[0]).toBe('default')
  })

  test('confirmed reset remains visible when quota refresh or connection cleanup fails', async () => {
    const s = session()
    const consume = spyOn(usageModule, 'consumeCodexResetCredit').mockResolvedValue({ outcome: 'reset',
      usage: { state: 'network', reason: 'quota offline' }, cleanupError: 'close rejected' })
    spies.push(consume)
    await runAndSettle(s, 'codex-reset default', 'owner', 'confirmed')
    expect(cardViews.at(-1)).toMatchObject({ phase: 'warning', title: '额度已重置', message: '已使用 1 次重置卡。' })
    expect(cardViews.at(-1)?.details).toContain('quota offline')
    expect(cardViews.at(-1)?.details).toContain('close rejected')
    consume.mockRejectedValue(new Error('upstream rejected reset'))
    await runAndSettle(s, 'codex-reset default', 'owner', 'failed')
    expect(cardViews.at(-1)).toMatchObject({ phase: 'error', message: 'upstream rejected reset' })
  })

  test('receipt delivery failure propagates without replacing a confirmed redemption with an error card', async () => {
    const s = session()
    spies.push(spyOn(usageModule, 'consumeCodexResetCredit').mockResolvedValue({ outcome: 'reset',
      usage: { state: 'ok', fiveHour: null, weekly: null, resetCredits: 0, fetchedAt: 1 } }))
    const attempts: CodexAccountCardView[] = []
    spies.push(spyOn(CodexAccountCard, 'open').mockResolvedValue({
      finish: async (view: CodexAccountCardView) => { attempts.push(view); throw new Error('receipt write rejected') },
    } as unknown as CodexAccountCard))
    await expect(runAndSettle(s, 'codex-reset default', 'owner', 'receipt-failed')).rejects.toThrow('receipt write rejected')
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({ phase: 'success', title: '额度已重置' })
  })

  test('deletion clears selections and quota caches without requiring a model catalog or touching the live session', async () => {
    const s = session()
    const account = store.ensure('工作 订阅')
    const home = store.prepareHome(account.id)
    writeFileSync(join(home, 'auth.json'), 'temporary test credentials')
    store.select(s.sessionName, account.id)
    store.select('another-group', account.id)
    const proc = new Proc(); procs.push(proc); bindProcessCodexAccount(proc, 'default'); s.proc = proc
    s.tokenSource('codex-sub').models = []
    s.tokenSource('codex-sub').modelCatalogState = { status: 'failed', error: 'offline' }
    await refreshUsageFromConnection(async () => ({ rateLimits: { primary: { usedPercent: 15, windowDurationMins: 300 } } }), account.id)
    expect(peekSuccessfulUsage(account.id)).not.toBeNull()
    quotaNow += 60_000
    let release!: (value: any) => void
    const pending = refreshUsageFromConnection(() => new Promise(resolve => { release = resolve }), account.id)
    await Promise.resolve()

    expect(await runAndSettle(s, 'codex-account-delete 工作 订阅', 'owner')).toBe(true)
    expect(cardViews.at(-1)).toMatchObject({ phase: 'deleted', name: account.name })
    expect(cardViews.at(-1)?.hint).toContain('2 个群')
    expect(existsSync(home)).toBe(false)
    expect(store.preferred(s.sessionName)).toBeNull()
    expect(store.preferred('another-group')).toBeNull()
    expect(proc.killCalls).toBe(0)
    expect(s.proc).toBe(proc)
    expect(peekUsage(account.id)).toBeNull()
    expect(peekSuccessfulUsage(account.id)).toBeNull()
    release({ rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300 } } })
    expect(await pending).toBeNull()
    expect(peekSuccessfulUsage(account.id)).toBeNull()
    expect(sentTexts).toHaveLength(0)
  })

  test('deletion without a name signs the device out of the default account and keeps named accounts', async () => {
    for (const raw of ['codex-account-delete', 'codex-account-delete default', 'codex-account-delete 默认']) {
      const s = session()
      const named = store.ensure('工作 订阅')
      const namedHome = store.prepareHome(named.id)
      const native = join(store.defaultHome, 'config.toml')
      store.select('default-group', 'default'); store.select('named-group', named.id)
      await refreshUsageFromConnection(async () => ({ rateLimits: { primary: { usedPercent: 15, windowDurationMins: 300 } } }), 'default')
      expect(peekSuccessfulUsage('default')).not.toBeNull()
      const revision = store.revision('default')
      const logout = spyOn(loginModule, 'logoutDefaultCodexAccount').mockResolvedValue(true)
      const rebuild = spyOn(builtins, 'buildTokenSourcesFromConfig').mockReturnValue(1)
      try {
        expect(await runAndSettle(s, raw, 'owner')).toBe(true)
        expect(logout).toHaveBeenCalledTimes(1)
        expect(rebuild).toHaveBeenCalledTimes(1)
      } finally { logout.mockRestore(); rebuild.mockRestore() }
      expect(cardViews.at(-1)).toMatchObject({ phase: 'deleted', name: '默认' })
      expect(cardViews.at(-1)?.message).toContain('已退出本机 Codex 登录')
      expect(cardViews.at(-1)?.hint).toBe('已清除 1 个群的指定，下次启动自动选号 · codex-login 重新登录默认账号')
      expect(store.preferred('default-group')).toBeNull()
      expect(store.preferred('named-group')).toBe(named.id)
      expect(store.revision('default')).not.toBe(revision)
      expect(peekUsage('default')).toBeNull()
      expect(existsSync(native) && existsSync(namedHome)).toBe(true)
      store.remove(named.id)
    }
  })

  test('a default account that could not be signed out keeps its selections and quota', async () => {
    const s = session()
    store.select('default-group', 'default')
    const logout = spyOn(loginModule, 'logoutDefaultCodexAccount').mockRejectedValue(new Error('账号正在使用中；请先结束使用该账号的会话'))
    try { await runAndSettle(s, 'codex-account-delete', 'owner') } finally { logout.mockRestore() }
    expect(cardViews.at(-1)).toMatchObject({ phase: 'error', name: '默认', message: '账号正在使用中' })
    expect(store.preferred('default-group')).toBe('default')
  })

  test('deleting a default account without a login still clears the groups pinned to it', async () => {
    const s = session()
    const logout = spyOn(loginModule, 'logoutDefaultCodexAccount').mockResolvedValue(false)
    const rebuild = spyOn(builtins, 'buildTokenSourcesFromConfig').mockReturnValue(1)
    spies.push(logout, rebuild)
    store.select('default-group', 'default')
    await runAndSettle(s, 'codex-account-delete', 'owner')
    expect(cardViews.at(-1)).toMatchObject({ phase: 'deleted', name: '默认', message: '默认账号本来就没有登录。',
      hint: '已清除 1 个群的指定，下次启动自动选号 · codex-login 重新登录默认账号' })
    expect(store.preferred('default-group')).toBeNull()
    await runAndSettle(s, 'codex-account-delete', 'owner')
    expect(cardViews.at(-1)).toMatchObject({ phase: 'error', name: '默认', message: '默认账号未登录，无需删除' })
    // The login may have been removed outside Lodestar: what is cached for it goes either way.
    expect(rebuild).toHaveBeenCalledTimes(2)
  })

  test('a signed-out default account is no longer listed next to named accounts', async () => {
    const native = listTokenSources()[0]!
    Object.assign(native, { enabled: false, modelCatalogState: { status: 'disabled', updatedAt: 1, error: 'Codex 订阅未登录；发送 codex-login 或 codex-login 备注完成授权' } })
    const only = await accountUsageModule.readAllCodexUsage()
    expect(only.entries.map(entry => [entry.account.id, entry.usage.state])).toEqual([['default', 'no_credentials']])
    const named = store.ensure('工作 订阅')
    expect((await accountUsageModule.readAllCodexUsage()).entries.map(entry => entry.account.id)).toEqual([named.id])
    const s = session()
    await runAndSettle(s, 'codex-accounts', 'owner')
    expect(cardViews.at(-1)?.total?.entries.map(entry => entry.account.id)).toEqual([named.id])
    store.remove(named.id)
    // Without named accounts the only row says that nobody is signed in, not that a read is pending.
    await runAndSettle(s, 'codex-accounts', 'owner')
    expect(cardViews.at(-1)?.total?.entries.map(entry => [entry.account.id, entry.usage.state])).toEqual([['default', 'no_credentials']])
  })

  test('deletion rejects unknown, active, and login accounts', async () => {
    const s = session()
    const account = store.ensure('受保护')
    await runAndSettle(s, 'codex-account-delete missing', 'owner')
    expect(cardViews.at(-1)?.phase).toBe('error')
    expect(cardViews.at(-1)?.message).toContain('不存在')
    // A native child can belong to another group or a delegated task, without being this Session's proc.
    const proc = new Proc(); procs.push(proc); bindProcessCodexAccount(proc, account.id)
    await runAndSettle(s, 'codex-account-delete 受保护', 'owner')
    expect(cardViews.at(-1)?.message).toBe('账号正在被委派任务或后台查询使用，请稍后重试')
    expect(proc.killCalls).toBe(0)
    expect(store.get(account.id)).toEqual(account)
    await proc.kill()
    // Waiting tasks keep an account reference after their native child exits, but may still reauthenticate.
    const waiting = new Proc(); procs.push(waiting); bindProcessCodexAccount(waiting, account.id, false)
    const releaseWaitingLogin = reserveCodexLogin(account.id)
    releaseWaitingLogin()
    await runAndSettle(s, 'codex-account-delete 受保护', 'owner')
    expect(cardViews.at(-1)?.message).toBe('账号正在被委派任务或后台查询使用，请稍后重试')
    expect(waiting.killCalls).toBe(0)
    await waiting.kill()
    const release = reserveCodexLogin(account.id)
    try {
      await runAndSettle(s, 'codex-account-delete 受保护', 'owner')
      expect(cardViews.at(-1)?.message).toBe('账号正在登录')
      expect(store.get(account.id)).toEqual(account)
    } finally { release() }
    await runAndSettle(s, 'codex-account-delete 受保护', 'owner')
    expect(cardViews.at(-1)?.phase).toBe('deleted')
    expect(() => store.get(account.id)).toThrow('不存在')
  })

  test('inherited default routing clears a previous named-account selection', () => {
    const account = store.ensure('previous')
    const s = session()
    store.select(s.sessionName, account.id)
    s.applyConversationRouting({ provider: 'codex', tokenSourceId: 'codex-sub', model: 'shared-model', effort: 'high' })
    expect(store.selected(s.sessionName)).toBe('default')
  })

  test('selection stays pending until restart and then resumes the same thread under the named account', async () => {
    const account = store.ensure('工作 订阅')
    const s = session()
    const old = new Proc(); procs.push(old)
    bindProcessCodexAccount(old, 'default')
    s.proc = old; s.wireProc(old)
    expect(await runAndSettle(s, 'codex-account 工作 订阅', 'owner')).toBe(true)
    expect(store.selected(s.sessionName)).toBe(account.id)
    expect(s.codexAccountId()).toBe('default')
    expect(old.killCalls).toBe(0)
    expect(sentCards).toHaveLength(0)
    expect(cardViews.at(-1)).toMatchObject({ phase: 'selected', name: '工作 订阅', hint: 'restart 直接使用 · 不检查调度门槛' })
    let resumed: any = null
    s.spawnAgent = (ref: any) => {
      resumed = ref
      const proc = new Proc(); procs.push(proc)
      bindProcessCodexAccount(proc, store.selected(s.sessionName))
      return proc
    }
    expect(await s.restart(true, { announce: false })).toBe(true)
    expect(resumed.sessionId).toBe('shared-thread')
    expect(s.lastSessionId).toBe('shared-thread')
    expect(s.codexAccountId()).toBe(account.id)
    expect(old.killCalls).toBe(1)
    const other = session()
    expect(other.codexAccountId()).toBe('default')
    expect(await runAndSettle(s, 'codex-account default', 'owner')).toBe(true)
    expect(s.codexAccountId()).toBe(account.id)
    expect(await s.restart(true, { announce: false })).toBe(true)
    expect(s.codexAccountId()).toBe('default')
    expect(s.lastSessionId).toBe('shared-thread')
    await s.stop('test cleanup', { announce: false })
  })

  test('unknown account is rejected, but explicit selection does not require model availability', async () => {
    const s = session()
    await runAndSettle(s, 'codex-account missing', 'owner')
    expect(store.selected(s.sessionName)).toBe('default')
    expect(cardViews.at(-1)?.message).toContain('不存在')
    const a = store.ensure('limited')
    s.tokenSource('codex-sub').forAccount(a.id).models = []
    await runAndSettle(s, 'codex-account limited', 'owner')
    expect(store.selected(s.sessionName)).toBe(a.id)
    expect(cardViews.at(-1)?.phase).toBe('selected')
  })

  test('login on a device without Codex installs it first, then goes on with the same card', async () => {
    const s = session()
    const steps: string[] = []
    let failure: Error | null = new Error('Codex 安装失败，可重新发送 codex-login 再试\nspawn npm ENOENT')
    spies.push(spyOn(codexLogins, 'ensureInstalled').mockImplementation(async onInstall => {
      await onInstall()
      steps.push('install')
      if (failure) throw failure
    }), spyOn(loginModule, 'requireDefaultCodexLogin').mockImplementation(async () => { steps.push('check default') }),
      spyOn(codexLogins, 'start').mockImplementation(async id => { steps.push(`start ${id}`); throw new Error('device-code sentinel') }))
    await runAndSettle(s, 'codex-login', 'owner')
    expect(steps).toEqual(['install'])
    expect(cardViews.map(view => view.message)).toEqual(['正在获取设备码…', '本机还没有 Codex，正在安装，通常需要一两分钟…',
      'Codex 安装失败，可重新发送 codex-login 再试'])
    expect(cardViews.at(-1)).toMatchObject({ phase: 'error', details: expect.stringContaining('spawn npm ENOENT') })

    failure = null; steps.length = 0; cardViews.length = 0
    await runAndSettle(s, 'codex-login', 'owner')
    expect(steps).toEqual(['install', 'start default'])
    expect(cardViews.map(view => view.message)).toEqual(['正在获取设备码…', '本机还没有 Codex，正在安装，通常需要一两分钟…',
      '正在获取设备码…', 'device-code sentinel'])

    steps.length = 0; cardViews.length = 0
    await runAndSettle(s, 'codex-login 工作', 'owner')
    expect(steps).toEqual(['install', 'check default', `start ${store.find('工作').id}`])
    expect(cardViews.map(view => view.message)).toEqual(['正在获取设备码…', '本机还没有 Codex，正在安装，通常需要一两分钟…',
      '正在检查默认账号登录状态…', '正在获取设备码…', 'device-code sentinel'])
    expect(cardViews.slice(0, -1).every(view => view.phase === 'connecting' && view.flow === 'login')).toBe(true)
  })

  test('adding an account refuses a missing or unconfirmed default; an existing one signs in again regardless', async () => {
    const s = session()
    const existing = store.ensure('已存在账号')
    const before = store.list()
    const check = spyOn(loginModule, 'requireDefaultCodexLogin')
    const start = spyOn(codexLogins, 'start').mockRejectedValue(new Error('device-code sentinel'))
    spies.push(check, start)
    for (const message of ['默认账号未登录 ChatGPT 或登录已失效，请先发送不带备注的 codex-login 完成登录，再添加额外账号。',
      '默认账号正在登录，请先完成默认账号授权，再添加额外账号。',
      '默认账号登录检查失败：native account read rejected']) {
      check.mockRejectedValue(new Error(message))
      await runAndSettle(s, 'codex-login 新增账号', 'owner')
      expect(cardViews.at(-1)).toMatchObject({ phase: 'error', message })
      expect(store.list()).toEqual(before)
    }
    expect(start).not.toHaveBeenCalled()
    expect(cardViews.some(view => view.verification)).toBe(false)
    expect(s.proc).toBeNull()
    check.mockClear(); cardViews.length = 0
    await runAndSettle(s, `codex-login ${existing.name}`, 'owner')
    expect(check).not.toHaveBeenCalled()
    expect(start.mock.calls.map(([id]) => id)).toEqual([existing.id])
    expect(cardViews.map(view => view.message)).toEqual(['正在获取设备码…', 'device-code sentinel'])
  })

  test('named login creates its record only after default auth is confirmed, even if its catalog is unavailable', async () => {
    const s = session()
    const native = getTokenSourceForAccount('codex-sub')!
    native.enabled = false; native.models = []; native.defaultModel = ''
    native.modelCatalogState = { status: 'failed', updatedAt: 1, error: 'model catalog offline' }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const check = spyOn(loginModule, 'requireDefaultCodexLogin').mockReturnValue(gate)
    let cancel!: (error: Error) => void
    const done = new Promise<any>((_resolve, reject) => { cancel = reject })
    const start = spyOn(codexLogins, 'start').mockImplementation(async id => ({
      accountId: id, loginId: 'named-login', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'TEST-CODE', done,
    }))
    spies.push(check, start)
    const command = runAndSettle(s, 'codex-login 新账号', 'owner')
    await new Promise(resolve => setTimeout(resolve, 0))
    const before = store.list()
    const startedEarly = start.mock.calls.length
    release(); await command
    try {
      expect(before).toEqual([{ id: 'default', name: '默认' }]); expect(startedEarly).toBe(0)
      expect(check).toHaveBeenCalledTimes(1)
      expect(start).toHaveBeenCalledWith(store.find('新账号').id, { chatId: s.chatId, userOpenId: 'owner' })
      expect(cardViews.at(-1)).toMatchObject({ phase: 'waiting', name: '新账号', verification: { code: 'TEST-CODE' } })
    } finally {
      cancel(new Error('test cancellation'))
      await accountCommands.settleCodexAccountCards()
    }
  })

  test('default login and its aliases do not require an existing default login', async () => {
    const s = session()
    const check = spyOn(loginModule, 'requireDefaultCodexLogin').mockRejectedValue(new Error('not logged in'))
    const start = spyOn(codexLogins, 'start').mockRejectedValue(new Error('device-code sentinel'))
    spies.push(check, start)
    for (const command of ['codex-login', 'codex-login default', 'codex-login DEFAULT', 'codex-login 默认']) {
      await runAndSettle(s, command, 'owner')
      expect(cardViews.at(-1)?.message).toBe('device-code sentinel')
    }
    expect(check).not.toHaveBeenCalled()
    expect(start.mock.calls.map(([id]) => id)).toEqual(['default', 'default', 'default', 'default'])
    expect(store.list()).toEqual([{ id: 'default', name: '默认' }])
  })

  test('login replies update cards with instructions and terminal cancellation', async () => {
    const s = session()
    spies.push(spyOn(loginModule, 'requireDefaultCodexLogin').mockResolvedValue(undefined))
    const started: string[] = []
    let reject!: (error: Error) => void
    const done = new Promise<any>((_resolve, no) => { reject = no })
    spies.push(spyOn(codexLogins, 'start').mockImplementation(async id => {
      started.push(id)
      return { accountId: id, loginId: 'login-id', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'TEST-CODE', done }
    }))
    await runAndSettle(s, 'codex-login', 'owner')
    await runAndSettle(s, 'codex-login 第二订阅', 'owner')
    expect(started).toEqual(['default', store.find('第二订阅').id])
    await runAndSettle(s, 'codex-account-delete 第二订阅', 'owner')
    expect(cardViews.at(-1)?.phase).toBe('error')
    expect(cardViews.at(-1)?.message).toContain('尚未结束')
    expect(cardViews.filter(v => v.phase === 'waiting').map(v => v.verification?.code)).toEqual(['TEST-CODE', 'TEST-CODE'])
    expect(cardViews.filter(v => v.phase === 'waiting').every(v => v.verification?.url === 'https://auth.openai.com/codex/device')).toBe(true)
    expect(sentTexts).toHaveLength(0)
    expect(sentCards).toHaveLength(0)
    reject(new Error('test cancellation'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(cardViews.filter(view => view.message?.includes('test cancellation'))).toHaveLength(2)
  })

  test.each(['default', '工作'])('relogin %s releases only the idle chat, then resumes its exact thread and account', async name => {
    const { id } = store.ensure(name)
    store.recordLogin(id, { email: 'old@example.test', planType: 'pro' })
    const before = store.revision(id)
    const { s, old, launches } = idleSubscription(id)
    const cancel = spyOn(s, 'cancelAgentRuns'); spies.push(cancel)
    const { finish } = deviceLogin()
    await runAndSettle(s, `codex-login ${name}`, 'owner')
    try {
      expect(cardViews.at(-1)?.phase).toBe('waiting')
      expect(old.killCalls).toBe(1)
      expect(isCodexLoginPending(id)).toBe(true)
      expect(store.revision(id)).toBe(before)
      expect(resumeRefs.get(`${s.sessionName}:codex`)?.sessionId).toBe(old.sessionId)
      await s.onUserMessage('during login')
      expect(sentTexts.at(-1)).toContain('未提交')
      expect(await s.start({ announce: false })).toBe(false)
      expect(await s.restart(false, { announce: false })).toBe(false)
      expect(launches).toHaveLength(0)
    } finally { await finish() }
    expect(store.revision(id)).not.toBe(before)
    expect(peekCodexAccountEmail(id)?.email).toBe('new@example.test')
    expect(cancel).not.toHaveBeenCalled()
    expect(launches).toEqual([{ id, thread: old.sessionId }])
    expect(store.preferred(s.sessionName)).toBeNull()
    expect(clearedResumes).toEqual([])
    expect(cardViews.at(-1)).toMatchObject({ phase: 'success', email: 'new@example.test' })
    expect(cardViews.at(-1)?.hint).toContain('恢复原会话')
  })

  test('the managed subscription releases the actual native child before the device code, even on cancellation', async () => {
    const { s, old, launches } = idleSubscription()
    Object.assign(old, { backgroundProcessCount: async () => 0 })
    const owner = new CodexAccountProcess({
      model: 'shared-model', preferred: 'default', workDir: s.workDir, launch: { kind: 'fresh' },
      create: () => ({ process: old as unknown as AgentProcess, sourceRevision: 'initial' }),
    })
    await owner.initializationPromise()
    s.proc = owner
    s.wireProc(owner)
    deviceLogin()
    await runAndSettle(s, 'codex-login', 'owner')
    try {
      expect(old.killCalls).toBe(1)
      expect(owner.isAlive()).toBe(false)
      expect(isCodexLoginPending('default')).toBe(true)
      await runAndSettle(s, 'codex-login', 'owner')
      expect(cardViews.at(-1)?.message).toContain('codex-login-cancel default')
    } finally { await runAndSettle(s, 'codex-login-cancel default', 'owner') }
    expect(launches).toEqual([{ id: 'default', thread: old.sessionId }])
    expect(cardViews.at(-1)?.phase).toBe('cancelled')
  })

  test('relogin restores the existing account after device authorization fails', async () => {
    const { s, old, launches } = idleSubscription()
    const before = store.revision('default')
    const { finish } = deviceLogin()
    await runAndSettle(s, 'codex-login 默认', 'owner')
    await finish('设备码授权失败')
    expect(store.revision('default')).toBe(before)
    expect(launches).toEqual([{ id: 'default', thread: old.sessionId }])
    expect(cardViews.at(-1)?.message).toBe('设备码授权失败')
    expect(cardViews.at(-1)?.verification).toBeUndefined()
  })

  test('a login that was saved but not confirmed is no failure, and the chat still resumes', async () => {
    const { s, old, launches } = idleSubscription()
    const before = store.revision('default')
    const { finish } = deviceLogin()
    await runAndSettle(s, 'codex-login', 'owner')
    await finish('workspace routing discovery failed', true)
    expect(cardViews.at(-1)).toMatchObject({ phase: 'warning', name: '默认', title: '登录已保存，检查未完成',
      message: expect.stringContaining('不用再授权一次'), details: 'workspace routing discovery failed',
      hint: '本群已恢复原会话 · codex-accounts 查看账号' })
    expect(store.revision('default')).not.toBe(before)
    expect(launches).toEqual([{ id: 'default', thread: old.sessionId }])
    // A resume that fails on top of it must not hide that the login is there.
    await runAndSettle(s, 'codex-login', 'owner')
    s.spawnAgent = () => { throw new Error('resume denied') }
    await finish('workspace routing discovery failed', true)
    expect(cardViews.at(-1)).toMatchObject({ phase: 'warning', title: '登录已保存，检查未完成' })
    expect(cardViews.at(-1)?.details).toMatch(/^workspace routing discovery failed\n原会话恢复失败：.*resume denied/)
  })

  test('device-code startup failure restores the paused session and preserves the diagnostic', async () => {
    const { s, old, launches } = idleSubscription()
    spies.push(spyOn(codexLogins, 'start').mockRejectedValue(new Error('device unavailable')))
    await runAndSettle(s, 'codex-login', 'owner')
    expect(launches).toEqual([{ id: 'default', thread: old.sessionId }])
    expect(cardViews.at(-1)?.message).toBe('device unavailable')
  })

  test('an unconfirmed native exit cannot grant the login writer', async () => {
    const { s, old, launches } = idleSubscription()
    const start = spyOn(codexLogins, 'start').mockRejectedValue(new Error('unexpected login')); spies.push(start)
    const kill = spyOn(old, 'kill').mockResolvedValue(undefined)
    try {
      await runAndSettle(s, 'codex-login', 'owner')
      expect(start).not.toHaveBeenCalled()
      expect(launches).toHaveLength(0)
      expect(s.blockedProcessMessage()).toBeTruthy()
      expect(cardViews.at(-1)?.phase).toBe('error')
    } finally { kill.mockRestore() }
  })

  test.each(['kill', 'shutdown', 'dispose'])('late login cannot revive a chat after %s', async action => {
    const { s, launches } = idleSubscription()
    const { finish } = deviceLogin()
    await runAndSettle(s, 'codex-login', 'owner')
    if (action === 'kill') await s.stop('test', { announce: false })
    if (action === 'shutdown') s.closeModelSettingsChanges()
    if (action === 'dispose') s.dispose()
    await finish()
    expect(launches).toHaveLength(0)
    expect(cardViews.at(-1)?.phase).toBe('success')
    expect(cardViews.at(-1)?.hint).not.toContain('已恢复')
  })

  test('a failed resume still displays confirmed login and the actual resume error', async () => {
    const { s } = idleSubscription()
    const { finish } = deviceLogin()
    await runAndSettle(s, 'codex-login', 'owner')
    s.spawnAgent = () => { throw new Error('resume denied') }
    await finish()
    expect(cardViews.at(-1)).toMatchObject({ phase: 'warning', title: '登录成功，原会话恢复失败', email: 'new@example.test' })
    expect(cardViews.at(-1)?.details).toContain('resume denied')
    expect(s.codexStartAccountOverride).toBeUndefined()
  })

  test.each(['working', 'queued', 'background', 'unknown', 'unconfirmed', 'shared'])('relogin protects a %s session', async state => {
    const { s, old } = idleSubscription()
    if (state === 'working') s.status = 'working'
    if (state === 'queued') s.pendingTurnInputs.push('pending')
    if (state === 'background') Object.assign(old, { backgroundProcessCount: async () => 1 })
    if (state === 'unknown') Object.assign(old, { backgroundProcessCount: async () => { throw new Error('unavailable') } })
    if (state === 'unconfirmed') old.isConversationResumable = () => false
    if (state === 'shared') idleSubscription()
    const start = spyOn(codexLogins, 'start').mockRejectedValue(new Error('unexpected login')); spies.push(start)
    await runAndSettle(s, 'codex-login', 'owner')
    expect(start).not.toHaveBeenCalled()
    expect(old.killCalls).toBe(0)
    expect(cardViews.at(-1)?.phase).toBe('error')
  })

  describe('an account other groups are using', () => {
    const sentinel = () => {
      const start = spyOn(codexLogins, 'start').mockRejectedValue(new Error('device-code sentinel')); spies.push(start)
      return start
    }

    test('login and deletion say which groups have to let go of it', async () => {
      const { id } = store.ensure('工作')
      const start = sentinel()
      const s = session()
      holdAccount('报表', id)
      for (const command of ['codex-login 工作', 'codex-account-delete 工作']) {
        await runAndSettle(s, command, 'owner')
        expect(cardViews.at(-1)).toMatchObject({ phase: 'error', message: '账号正在使用中，请先到群「报表」发送 kill 再重试' })
      }
      // This chat releases its own idle process for a login, but nothing kills it for a deletion.
      const own = new Proc(); procs.push(own); bindProcessCodexAccount(own, id); s.proc = own
      await runAndSettle(s, 'codex-login 工作', 'owner')
      expect(cardViews.at(-1)?.message).toBe('账号正在使用中，请先到群「报表」发送 kill 再重试')
      holdAccount('官网', id)
      await runAndSettle(s, 'codex-login 工作', 'owner')
      expect(cardViews.at(-1)?.message).toBe('账号正在使用中，请先到这 2 个群发送 kill 再重试：「报表」、「官网」')
      await runAndSettle(s, 'codex-account-delete 工作', 'owner')
      expect(cardViews.at(-1)?.message).toBe('账号正在使用中，请先到这 3 个群发送 kill 再重试：本群、「报表」、「官网」')
      expect(start).not.toHaveBeenCalled()
      expect(own.killCalls).toBe(0)
      expect(store.get(id).name).toBe('工作')
      // Groups on other accounts are no obstacle.
      for (const proc of procs) if (proc !== own) await proc.kill()
      holdAccount('别的账号', 'default')
      await runAndSettle(s, 'codex-account-delete 工作', 'owner')
      expect(cardViews.at(-1)?.message).toBe('账号正在使用中，请先在本群发送 kill 再重试')
      await own.kill()
      await runAndSettle(s, 'codex-account-delete 工作', 'owner')
      expect(cardViews.at(-1)?.phase).toBe('deleted')
    })

    test('a group waiting for quota has no Codex running: it holds up deletion, not a new login', async () => {
      const { id } = store.ensure('工作')
      const start = sentinel()
      const s = session()
      const waiting = holdAccount('等额度', id, true)
      await runAndSettle(s, 'codex-login 工作', 'owner')
      expect(start.mock.calls.map(([account]) => account)).toEqual([id])
      await runAndSettle(s, 'codex-account-delete 工作', 'owner')
      expect(cardViews.at(-1)?.message).toBe('账号正在使用中，请先到群「等额度」发送 kill 再重试')
      // While another group really runs it, only that one is named for a login.
      holdAccount('报表', id)
      await runAndSettle(s, 'codex-login 工作', 'owner')
      expect(cardViews.at(-1)?.message).toBe('账号正在使用中，请先到群「报表」发送 kill 再重试')
      expect(waiting.killCalls).toBe(0)
    })

    test('a chat with people from other companies is only told how many groups, also when that cannot be checked', async () => {
      const { id } = store.ensure('工作')
      sentinel()
      const s = session()
      const own = new Proc(); procs.push(own); bindProcessCodexAccount(own, id); s.proc = own
      holdAccount('甲方报价', id)
      for (const setup of [() => { externalChatIds.add(s.chatId) }, () => { externalChatIds.clear(); setExternalChatError(new Error('offline')) }]) {
        setup(); cardViews.length = 0
        try {
          await runAndSettle(s, 'codex-login 工作', 'owner')
          expect(cardViews.at(-1)?.message).toBe('账号正在使用中，请先到另外 1 个群发送 kill 再重试')
          expect(cardViews.at(-1)?.details).toContain('「活跃项目」')
          await runAndSettle(s, 'codex-account-delete 工作', 'owner')
          expect(cardViews.at(-1)?.message).toBe('账号正在使用中，请先到本群和另外 1 个群发送 kill 再重试')
        } finally { setExternalChatError(null) }
        expect(JSON.stringify(cardViews)).not.toContain('甲方报价')
      }
    })

    test('a second login for the same account refers to the one under way', async () => {
      const { id } = store.ensure('工作')
      const start = sentinel()
      const release = reserveCodexLogin(id)
      try {
        await runAndSettle(session(), 'codex-login 工作', 'someone-else')
        expect(cardViews.at(-1)?.message).toBe('该账号已有登录任务，请等待登录结束')
        expect(start).not.toHaveBeenCalled()
      } finally { release() }
    })
  })

  describe('automatic selection without a working default login', () => {
    test('model, history and quota come from the first named account that works; a pinned group keeps its account', () => {
      const [first, second] = [store.ensure('甲'), store.ensure('乙')]
      const s = session(), pinned = session()
      store.select(pinned.sessionName, 'default')
      // Calls bound to a project have no group process to follow; they use the same account.
      const projectCall = () => resolveAgentProject('项目', { sanitizeSessionName: name => name, chatIdForSession: () => 'chat', resolveProjectDir: () => root }).codexAccountId
      expect([s.codexAccountId(), projectCall()]).toEqual(['default', 'default'])
      expireCatalog('default')
      expect([s.codexAccountId(), projectCall()]).toEqual([first.id, first.id])
      expect(s.currentTokenSource()).toBe(getTokenSourceForAccount('codex-sub', first.id))
      expireCatalog(first.id, '甲')
      expect(s.codexAccountId()).toBe(second.id)
      expect(pinned.codexAccountId()).toBe('default')
      signOutDefault()
      expect(s.codexAccountId()).toBe(second.id)
      // Nobody works: the default account explains it.
      expireCatalog(second.id, '乙')
      expect(s.codexAccountId()).toBe('default')
      // Still loading is not broken: starting up must not jump to another account.
      Object.assign(getTokenSourceForAccount('codex-sub', first.id)!, source())
      Object.assign(getTokenSourceForAccount('codex-sub')!, source(), { modelCatalogState: { status: 'loading', updatedAt: 1 } })
      expect(s.codexAccountId()).toBe('default')
    })

    test('a new group uses the subscription while only a named account is signed in', () => {
      const name = `account-test-new-${sessions.length}`
      modelSelections.set(name, { provider: 'codex', model: null, effort: null })
      const open = () => { const s = new Session(name, 'chat-new') as any; sessions.push(s); return s.selectedTokenSourceId }
      expect(open()).toBe('codex-sub')
      signOutDefault()
      expect(open()).toBeNull()
      const { id } = store.ensure('工作')
      expect(open()).toBe('codex-sub')
      Object.assign(getTokenSourceForAccount('codex-sub', id)!, { enabled: false })
      expect(open()).toBeNull()
    })

    test('a start without any usable account asks once more, then says what each account needs', async () => {
      const { id } = store.ensure('工作')
      const s = session()
      Object.defineProperty(s, 'workDir', { value: root })
      const spawned: string[] = []
      s.spawnAgent = () => {
        spawned.push(s.codexAccountId())
        const proc = new Proc(); procs.push(proc); bindProcessCodexAccount(proc, s.codexAccountId())
        return proc
      }
      const reasons = [expireCatalog('default'), expireCatalog(id, '工作')]
      const checked: string[] = []
      for (const account of ['default', id]) {
        getTokenSourceForAccount('codex-sub', account)!.refreshModels = async () => { checked.push(account); throw new Error('still dead') }
      }
      expect(await s.start()).toBe(false)
      expect(checked).toEqual(['default', id])
      expect(spawned).toEqual([])
      expect(sentTexts.at(-1)).toContain(`没有可用的 Codex 账号；默认：${reasons[0]}；工作：${reasons[1]}`)
      // Signed in again outside Lodestar meanwhile: the cached verdict is up to two hours old.
      getTokenSourceForAccount('codex-sub', id)!.refreshModels = async () => { Object.assign(getTokenSourceForAccount('codex-sub', id)!, source()) }
      expect(await s.start({ announce: false })).toBe(true)
      expect(spawned).toEqual([id])
      await s.stop('cleanup', { announce: false })
      // A healthy account needs no question at all, and a group with its own account is never held up by others.
      checked.length = 0
      expect(await s.start({ announce: false })).toBe(true)
      await s.stop('cleanup', { announce: false })
      expireCatalog(id, '工作')
      store.select(s.sessionName, id)
      expect(await s.start({ announce: false })).toBe(true)
      expect(checked).toEqual([])
      expect(spawned).toEqual([id, id, id])
      await s.stop('cleanup', { announce: false })
    })

    test('the refusal names a shared reason once and does not wait for a catalog that hangs', async () => {
      const { id } = store.ensure('工作')
      const both = ['default', id].map(account => getTokenSourceForAccount('codex-sub', account)!)
      for (const each of both) Object.assign(each, { enabled: false, defaultModel: '',
        modelCatalogState: { status: 'disabled', updatedAt: 1, error: 'Codex 未安装；发送 codex-login 会自动安装并登录' } })
      await expect(requireUsableCodexAccount()).rejects.toThrow(/^没有可用的 Codex 账号；Codex 未安装；发送 codex-login 会自动安装并登录$/)
      for (const each of both) Object.assign(each, { enabled: true, modelCatalogState: { status: 'loading' }, refreshModels: () => new Promise(() => {}) })
      both[1]!.modelCatalogState = { status: 'ready', updatedAt: 1 }
      await expect(requireUsableCodexAccount(5)).rejects.toThrow('默认：模型目录还在加载，请稍后再试；工作：模型目录未提供默认模型')
    })
  })

  test('a turn that dies on its login names the command, and offers rs only where another account can take over', async () => {
    const { id } = store.ensure('工作')
    const s = session()
    const proc = new Proc() as any; procs.push(proc)
    bindProcessCodexAccount(proc, 'default'); s.proc = proc; s.wireProc(proc)
    const fail = async (error: string) => {
      sentTexts.length = sentRawTexts.length = 0
      proc.lastResult = { subtype: 'error_during_execution', is_error: true }
      proc.emit('result', { subtype: 'error_during_execution', is_error: true, error })
      await new Promise(resolve => setTimeout(resolve, 5))
      return [...sentTexts, ...sentRawTexts].join('\n')
    }
    expect(await fail(DEAD_LOGIN)).toContain(`「默认」登录已失效，发送 codex-login 重新登录，或发送 rs 换用其他账号（${DEAD_LOGIN}）`)
    // Pinned here, or nobody else works: rs would come back to the same account.
    store.select(s.sessionName, 'default')
    expect(await fail(DEAD_LOGIN)).toContain(`「默认」登录已失效，发送 codex-login 重新登录（${DEAD_LOGIN}）`)
    store.selectAuto(s.sessionName); expireCatalog(id, '工作')
    expect(await fail(DEAD_LOGIN)).toContain(`「默认」登录已失效，发送 codex-login 重新登录（${DEAD_LOGIN}）`)
    bindProcessCodexAccount(proc, id)
    expect(await fail(DEAD_LOGIN)).toContain('「工作」登录已失效，发送 codex-login 工作 重新登录')
    // Any other failure, and this one on a relay, is passed on as it is.
    expect(await fail('stream disconnected')).not.toContain('登录已失效')
    const relay = new Proc() as any; procs.push(relay)
    expect(s.codexFailureText(relay, DEAD_LOGIN)).toBe(DEAD_LOGIN)
  })

  test('a reset card for a dead login names the command, also when only the quota read after it fails', async () => {
    store.ensure('工作')
    const s = session()
    const consume = spyOn(usageModule, 'consumeCodexResetCredit').mockRejectedValue(new Error(`Codex 重置卡请求失败（已尝试 1 次）：${DEAD_LOGIN} (code -32603)`))
    spies.push(consume)
    await runAndSettle(s, 'codex-reset 工作', 'owner', 'dead')
    expect(cardViews.at(-1)?.phase).toBe('error')
    expect(cardViews.at(-1)?.message).toStartWith('登录已失效，发送 codex-login 工作 重新登录（')
    expect(cardViews.at(-1)?.details).toContain(DEAD_LOGIN)
    consume.mockResolvedValue({ outcome: 'reset', usage: { state: 'auth_failed', reason: DEAD_LOGIN } })
    await runAndSettle(s, 'codex-reset 工作', 'owner', 'dead-after')
    expect(cardViews.at(-1)).toMatchObject({ phase: 'warning', title: '额度已重置', details: `额度刷新失败：登录已失效（${DEAD_LOGIN}）` })
  })

  test('login cannot overwrite credentials used by another live process, including delegated processes', async () => {
    const s = session()
    const proc = new Proc(); procs.push(proc)
    bindProcessCodexAccount(proc, 'default')
    const start = spyOn(codexLogins, 'start'); spies.push(start)
    await runAndSettle(s, 'codex-login', 'owner')
    expect(start).not.toHaveBeenCalled()
    expect(cardViews.at(-1)?.message).toBe('账号正在被委派任务或后台查询使用，请稍后重试')
    expect(await runAndSettle(s, 'codex-login 带备注\n继续解释', 'owner')).toBe(false)
  })
})
