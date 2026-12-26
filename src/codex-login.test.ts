import { describe, expect, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexLogins, CodexLoginSavedError, logoutDefaultCodexAccount, requireDefaultCodexLogin } from './codex-login'
import { bindProcessCodexAccount, codexAccounts, DEFAULT_CODEX_ACCOUNT, isCodexLoginPending, reserveCodexLogin } from './codex-accounts'

class Client extends EventEmitter {
  alive = true
  calls: Array<[string, any]> = []
  closeError: Error | null = null
  early = false
  malformed = false
  initError: Error | null = null
  accountError: Error | null = null
  initialAuthUpdate = false
  logoutError: Error | null = null
  logoutIgnored = false
  account: any = { type: 'chatgpt', email: 'test@example.test', planType: 'pro' }
  async initialize() {
    if (this.initError) throw this.initError
    if (this.initialAuthUpdate) this.emit('notification', 'account/updated', { authMode: 'chatgpt', planType: 'pro' })
  }
  async request(method: string, params: any) {
    this.calls.push([method, params])
    if (method === 'account/login/start') {
      if (this.early) {
        this.emit('notification', 'account/login/completed', { loginId: 'login-1', success: true })
        this.emit('notification', 'account/updated', { authMode: 'chatgpt', planType: 'pro' })
      }
      return this.malformed ? {} : { type: 'chatgptDeviceCode', loginId: 'login-1', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'TEST-CODE' }
    }
    if (method === 'account/read') {
      if (this.accountError) throw this.accountError
      return { account: this.account }
    }
    if (method === 'account/login/cancel') {
      this.emit('notification', 'account/login/completed', { loginId: 'login-1', success: false, error: 'canceled' })
      return { status: 'canceled' }
    }
    if (method === 'account/logout') {
      if (this.logoutError) throw this.logoutError
      this.accountError = null
      if (!this.logoutIgnored) this.account = null
      return {}
    }
    throw new Error(`unexpected method ${method}`)
  }
  async close() { if (this.closeError) throw this.closeError; this.alive = false }
  isAlive() { return this.alive }
}
const owner = { chatId: 'chat-test', userOpenId: 'user-test' }
const DEAD = 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.'

describe('first login on a device without Codex', () => {
  function runtime() {
    const state = { installed: false, installs: 0, failure: null as Error | null, signal: null as AbortSignal | null, cleaned: false }
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const manager = new CodexLogins(() => new Client(), 1000, () => {}, 1000, {
      installed: () => state.installed,
      install: async signal => {
        state.installs++
        state.signal = signal
        await Promise.race([gate, new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => {
          setTimeout(() => { state.cleaned = true; reject(new Error('Agent runtime install aborted')) }, 5)
        }))])
        if (state.failure) throw state.failure
        state.installed = true
      },
    })
    return { manager, state, finish }
  }

  test('an installed Codex is used as it is', async () => {
    const { manager, state } = runtime()
    state.installed = true
    await manager.ensureInstalled(async () => { throw new Error('must not announce an installation') })
    expect(state.installs).toBe(0)
  })

  test('logins started together announce and share one installation', async () => {
    const { manager, state, finish } = runtime()
    let announced = 0
    const waiting = Promise.all([manager.ensureInstalled(async () => { announced++ }), manager.ensureInstalled(async () => { announced++ })])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(state).toMatchObject({ installs: 1, installed: false })
    finish(); await waiting
    expect(announced).toBe(2)
    expect(state).toMatchObject({ installs: 1, installed: true })
  })

  test('a failed installation keeps its reason and the next login tries again', async () => {
    const { manager, state, finish } = runtime()
    state.failure = new Error('npm install exited code=1')
    finish()
    await expect(manager.ensureInstalled(async () => {})).rejects.toThrow(/^Codex 安装失败，可重新发送 codex-login 再试\n.*lodestar update --agents-only\nnpm install exited code=1$/)
    state.failure = null
    await manager.ensureInstalled(async () => {})
    expect(state).toMatchObject({ installs: 2, installed: true })
  })

  test('shutdown cancels the installation at once and waits for its cleanup', async () => {
    const { manager, state } = runtime()
    const waiting = manager.ensureInstalled(async () => {}).then(() => 'installed', error => error.message)
    await new Promise(resolve => setTimeout(resolve, 0))
    manager.cancelInstall()
    expect(state.signal?.aborted).toBe(true)
    await manager.shutdown()
    expect(state.cleaned).toBe(true)
    expect(await waiting).toBe('服务退出，登录已取消')
    await expect(manager.ensureInstalled(async () => {})).rejects.toThrow('服务退出，登录已取消')
    expect(state.installs).toBe(1)
  })
})

describe('default account prerequisite for named login', () => {
  test('accepts native ChatGPT auth without requiring files, quota or models', async () => {
    const client = new Client()
    await requireDefaultCodexLogin(id => { expect(id).toBe(DEFAULT_CODEX_ACCOUNT); return client })
    expect(client.calls).toEqual([['account/read', { refreshToken: false }]])
    expect(client.alive).toBe(false)
  })

  test('signed-out and API-key defaults require an unqualified codex-login first', async () => {
    for (const account of [null, { type: 'apiKey' }]) {
      const client = new Client(); client.account = account
      await expect(requireDefaultCodexLogin(() => client)).rejects.toThrow('请先发送不带备注的 codex-login')
      expect(client.calls).toEqual([['account/read', { refreshToken: false }]])
      expect(client.alive).toBe(false)
    }
  })

  test('a default login that no longer works is named as such, with the native reason', async () => {
    const client = new Client(); client.accountError = new Error(DEAD)
    const error = await requireDefaultCodexLogin(() => client).then(() => null, error => error as Error)
    expect(error?.message).toBe(`默认账号登录已失效，请先发送不带备注的 codex-login 重新登录，再添加额外账号。\n${DEAD}`)
  })

  test('a default login in progress is rejected before creating a probe', async () => {
    const release = reserveCodexLogin(DEFAULT_CODEX_ACCOUNT)
    let created = false
    try {
      await expect(requireDefaultCodexLogin(() => { created = true; return new Client() })).rejects.toThrow('默认账号正在登录')
      expect(created).toBe(false)
    } finally { release() }
  })

  test('probe failures and invalid responses remain errors rather than a signed-out diagnosis', async () => {
    for (const mode of ['initialize', 'request', 'invalid']) {
      const client = new Client()
      if (mode === 'initialize') client.initError = new Error('native initialize failed')
      else if (mode === 'request') client.accountError = new Error('native account read rejected')
      else client.account = undefined
      const message = mode === 'initialize' ? 'native initialize failed' : mode === 'request' ? 'native account read rejected' : '账号状态无效'
      await expect(requireDefaultCodexLogin(() => client)).rejects.toThrow(message)
      expect(client.alive).toBe(false)
      expect(client.calls.every(([method]) => method === 'account/read')).toBe(true)
    }
    await expect(requireDefaultCodexLogin(() => { throw new Error('Codex executable unavailable') }))
      .rejects.toThrow('默认账号登录检查失败：Codex executable unavailable')
  })

  test('a failed probe shutdown rejects successful auth and preserves prior errors', async () => {
    for (const signedOut of [false, true]) {
      const client = new Client(); client.closeError = new Error('SIGTERM rejected')
      if (signedOut) client.account = null
      const error = await requireDefaultCodexLogin(() => client).then(() => null, error => error as Error)
      expect(error?.message).toContain('默认账号检查进程关闭失败：SIGTERM rejected')
      if (signedOut) expect(error?.message).toContain('请先发送不带备注的 codex-login')
      expect(client.alive).toBe(true)
    }
  })
})

describe('deleting the default account', () => {
  const methods = (client: Client) => client.calls.map(([method]) => method)

  test('signs the device out natively and holds the login lease until its process ends', async () => {
    const client = new Client()
    let pending = false
    expect(await logoutDefaultCodexAccount(id => {
      expect(id).toBe(DEFAULT_CODEX_ACCOUNT); pending = isCodexLoginPending(id); return client
    })).toBe(true)
    expect(pending).toBe(true)
    expect(methods(client)).toEqual(['account/read', 'account/logout', 'account/read'])
    expect(client.alive).toBe(false)
    expect(isCodexLoginPending(DEFAULT_CODEX_ACCOUNT)).toBe(false)
  })

  test('an expired login that can no longer be read is still removed', async () => {
    const client = new Client(); client.accountError = new Error(DEAD)
    expect(await logoutDefaultCodexAccount(() => client)).toBe(true)
    expect(methods(client)).toEqual(['account/read', 'account/logout', 'account/read'])
    // Once the access token has expired too, native Codex reports no account although the login is still on disk.
    const saved = spyOn(codexAccounts, 'hasSavedLogin').mockReturnValue(true)
    try {
      const unreadable = new Client(); unreadable.account = null
      expect(await logoutDefaultCodexAccount(() => unreadable)).toBe(true)
      expect(methods(unreadable)).toEqual(['account/read', 'account/logout', 'account/read'])
    } finally { saved.mockRestore() }
  })

  test('a signed-out default and other login types are left alone', async () => {
    const signedOut = new Client(); signedOut.account = null
    expect(await logoutDefaultCodexAccount(() => signedOut)).toBe(false)
    const apiKey = new Client(); apiKey.account = { type: 'apiKey' }
    await expect(logoutDefaultCodexAccount(() => apiKey)).rejects.toThrow('不是 ChatGPT 订阅登录')
    for (const client of [signedOut, apiKey]) {
      expect(methods(client)).toEqual(['account/read'])
      expect(client.alive).toBe(false)
    }
  })

  test('a damaged login file that native logout cannot parse is removed, a readable one never is', async () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-damaged-login-'))
    const file = join(home, 'auth.json')
    const homes = spyOn(codexAccounts, 'home').mockReturnValue(home)
    const attempt = () => {
      const client = new Client(); client.account = null
      client.logoutError = new Error('failed to deserialize CLI auth from file')
      return logoutDefaultCodexAccount(() => client)
    }
    try {
      writeFileSync(file, '{"tokens":{"account_id":')
      expect(await attempt()).toBe(true)
      expect(existsSync(file)).toBe(false)
      writeFileSync(file, '{"tokens":{"account_id":"kept"}}')
      await expect(attempt()).rejects.toThrow('failed to deserialize')
      expect(existsSync(file)).toBe(true)
    } finally { homes.mockRestore(); rmSync(home, { recursive: true, force: true }) }
  })

  test('an account in use or being signed in is refused before a process starts', async () => {
    const proc = Object.assign(new EventEmitter(), { alive: true, isAlive() { return this.alive } })
    bindProcessCodexAccount(proc, DEFAULT_CODEX_ACCOUNT)
    let created = false
    const create = () => { created = true; return new Client() }
    await expect(logoutDefaultCodexAccount(create)).rejects.toThrow('账号正在使用中')
    proc.alive = false; proc.emit('exit')
    const release = reserveCodexLogin(DEFAULT_CODEX_ACCOUNT)
    try { await expect(logoutDefaultCodexAccount(create)).rejects.toThrow('账号正在登录；先发送 codex-login-cancel default') }
    finally { release() }
    expect(created).toBe(false)
  })

  test('native failures stay errors, and a process that will not close keeps the lease', async () => {
    const rejected = new Client(); rejected.logoutError = new Error('native logout rejected')
    await expect(logoutDefaultCodexAccount(() => rejected)).rejects.toThrow('native logout rejected')
    const ignored = new Client(); ignored.logoutIgnored = true
    await expect(logoutDefaultCodexAccount(() => ignored)).rejects.toThrow('退出登录后仍显示已登录')
    expect(isCodexLoginPending(DEFAULT_CODEX_ACCOUNT)).toBe(false)
    const stuck = new Client(); stuck.closeError = new Error('SIGTERM rejected')
    await expect(logoutDefaultCodexAccount(() => stuck)).rejects.toThrow('退出登录进程关闭失败：SIGTERM rejected')
    expect(isCodexLoginPending(DEFAULT_CODEX_ACCOUNT)).toBe(true)
    stuck.emit('closed', new Error('exited'))
    expect(isCodexLoginPending(DEFAULT_CODEX_ACCOUNT)).toBe(false)
  })
})

describe('Codex device-code login controller', () => {
  test('returns instructions promptly and waits for the matching completion before registering auth', async () => {
    const client = new Client()
    const saved: string[] = []
    const manager = new CodexLogins(id => { expect(id).toBe('named'); return client }, 1000, id => saved.push(id))
    const handle = await manager.start('named', owner)
    expect(handle.userCode).toBe('TEST-CODE')
    expect(client.calls[0]).toEqual(['account/login/start', { type: 'chatgptDeviceCode' }])
    expect(saved).toEqual([])
    client.emit('notification', 'account/login/completed', { loginId: 'someone-else', success: true })
    expect(saved).toEqual([])
    client.emit('notification', 'account/login/completed', { loginId: 'login-1', success: true })
    expect(client.calls.some(([method]) => method === 'account/read')).toBe(false)
    client.emit('notification', 'account/updated', { authMode: 'chatgpt', planType: 'pro' })
    expect(await handle.done).toMatchObject({ email: 'test@example.test', planType: 'pro' })
    expect(saved).toEqual(['named'])
    expect(client.alive).toBe(false)
    expect(manager.pending(owner)).toEqual([])
  })

  test('handles completion arriving before the start response', async () => {
    const client = new Client(); client.early = true
    const manager = new CodexLogins(() => client, 1000, () => {})
    const handle = await manager.start('default', owner)
    expect((await handle.done).type).toBe('chatgpt')
    expect(client.alive).toBe(false)
  })

  test('Plus login waits for the refreshed auth state instead of reading the cached null account', async () => {
    const client = new Client()
    client.account = null
    client.initialAuthUpdate = true // A pre-login notification must not satisfy this login's barrier.
    const saved: any[] = []
    const manager = new CodexLogins(() => client, 1000, (_id, account) => saved.push(account))
    const handle = await manager.start('plus-account', owner)
    client.emit('notification', 'account/login/completed', { loginId: 'login-1', success: true })
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(client.calls.filter(([method]) => method === 'account/read')).toHaveLength(0)
    expect(client.alive).toBe(true)
    expect(saved).toEqual([])
    client.account = { type: 'chatgpt', email: 'plus@example.test', planType: 'plus' }
    client.emit('notification', 'account/updated', { authMode: 'chatgpt', planType: 'plus' })
    expect(await handle.done).toMatchObject({ type: 'chatgpt', planType: 'plus' })
    expect(saved).toEqual([client.account])
    expect(client.calls).toContainEqual(['account/read', { refreshToken: false }])
  })

  test('an auth update can precede completion, but cannot register a login on its own', async () => {
    const client = new Client()
    const saved: any[] = []
    const manager = new CodexLogins(() => client, 1000, (_id, account) => saved.push(account))
    const handle = await manager.start('a', owner)
    client.emit('notification', 'account/updated', { authMode: 'chatgpt', planType: 'pro' })
    expect(saved).toEqual([])
    expect(client.calls.some(([method]) => method === 'account/read')).toBe(false)
    client.emit('notification', 'account/login/completed', { loginId: 'login-1', success: true })
    await handle.done
    expect(saved).toHaveLength(1)
  })

  test('routing discovery for the previous account cannot complete an overwrite login', async () => {
    const client = new Client()
    const saved: string[] = []
    const manager = new CodexLogins(() => client, 1000, (_id, account) => saved.push(account!.email!))
    const handle = await manager.start('default', owner)
    client.emit('notification', 'account/updated', { authMode: 'chatgpt', reason: 'workspaceRoutingReady' })
    client.emit('notification', 'account/login/completed', { loginId: handle.loginId, success: true })
    expect(client.calls.map(([method]) => method)).toEqual(['account/login/start'])
    client.account = { type: 'chatgpt', email: 'new@example.test', planType: 'pro' }
    client.emit('notification', 'account/updated', { authMode: 'chatgpt', reason: null })
    expect((await handle.done).email).toBe('new@example.test')
    expect(saved).toEqual(['new@example.test'])
  })

  test('a login that was saved but not confirmed says so, retires the old account data and keeps the credentials', async () => {
    const client = new Client()
    const saved: any[] = []
    const manager = new CodexLogins(() => client, 1000, (id, account) => saved.push([id, account]), 5)
    const outcome = async (done: Promise<unknown>) => await done.then(() => null, error => error as Error)
    const handle = await manager.start('a', owner)
    client.emit('notification', 'account/login/completed', { loginId: 'login-1', success: true })
    const late = await outcome(handle.done)
    expect(late).toBeInstanceOf(CodexLoginSavedError)
    expect(late?.message).toContain('认证文件已保留')

    const invalid = new Client(); invalid.account = { type: 'apiKey' }
    const invalidHandle = await new CodexLogins(() => invalid, 1000, (id, account) => saved.push([id, account])).start('b', owner)
    invalid.emit('notification', 'account/login/completed', { loginId: 'login-1', success: true })
    invalid.emit('notification', 'account/updated', { authMode: 'chatgpt', planType: 'plus' })
    const wrong = await outcome(invalidHandle.done)
    expect(wrong).toBeInstanceOf(CodexLoginSavedError)
    expect(wrong?.message).toContain('account/read.type=apiKey')

    // Codex reports a failed login, then announces the auth change it has already written: only its workspace lookup failed.
    const offline = new Client()
    const offlineHandle = await new CodexLogins(() => offline, 1000, (id, account) => saved.push([id, account])).start('c', owner)
    offline.emit('notification', 'account/login/completed', { loginId: 'login-1', success: false, error: 'workspace routing discovery failed' })
    await new Promise(resolve => setTimeout(resolve, 10)) // The two can arrive in separate reads.
    offline.emit('notification', 'account/updated', { authMode: 'chatgpt', reason: null })
    const unchecked = await outcome(offlineHandle.done)
    expect(unchecked).toBeInstanceOf(CodexLoginSavedError)
    expect(unchecked?.message).toBe('workspace routing discovery failed')

    expect(saved).toEqual([['a', null], ['b', null], ['c', null]])
    for (const used of [client, invalid, offline]) {
      expect(used.alive).toBe(false)
      expect(used.calls.some(([method]) => method === 'account/logout')).toBe(false)
    }
  })

  test('a refused code changes nothing, even after an update that belongs to the previous account', async () => {
    const client = new Client()
    const saved: any[] = []
    const manager = new CodexLogins(() => client, 1000, (_id, account) => saved.push(account), 5)
    const handle = await manager.start('a', owner)
    client.emit('notification', 'account/updated', { authMode: 'chatgpt', reason: null })
    client.emit('notification', 'account/login/completed', { loginId: 'login-1', success: false, error: 'device code refused' })
    const error = await handle.done.then(() => null, error => error as Error)
    expect(error?.message).toBe('device code refused')
    expect(error).not.toBeInstanceOf(CodexLoginSavedError)
    expect(saved).toEqual([])
    expect(manager.pending(owner)).toEqual([])
  })

  test('duplicates and foreign cancellation cannot take over a pending login', async () => {
    const client = new Client()
    const manager = new CodexLogins(() => client, 1000, () => {})
    const handle = await manager.start('named', owner)
    await expect(manager.start('named', owner)).rejects.toThrow('已有登录任务')
    await expect(manager.cancel('named', { ...owner, userOpenId: 'other' })).rejects.toThrow('只有发起')
    expect(client.calls).toHaveLength(1)
    await manager.cancel('named', owner)
    await expect(handle.done).rejects.toThrow('已取消')
    expect(client.calls).toContainEqual(['account/login/cancel', { loginId: 'login-1' }])
    expect(manager.pending(owner)).toEqual([])
  })

  test('failure, timeout and shutdown close the client and keep the actual error', async () => {
    const failed = new Client()
    const manager = new CodexLogins(() => failed, 1000, () => { throw new Error('must not save failed login') }, 5)
    const handle = await manager.start('a', owner)
    failed.emit('notification', 'account/login/completed', { loginId: 'login-1', success: false, error: 'device auth disabled' })
    await expect(handle.done).rejects.toThrow('device auth disabled')
    expect(failed.alive).toBe(false)

    const timed = new Client()
    const timeout = new CodexLogins(() => timed, 5, () => {})
    const timedHandle = await timeout.start('b', owner)
    await expect(timedHandle.done).rejects.toThrow('等待超过')
    expect(timed.alive).toBe(false)

    const closing = new Client()
    const shutdown = new CodexLogins(() => closing, 1000, () => {})
    const closingHandle = await shutdown.start('c', owner)
    await shutdown.shutdown()
    await expect(closingHandle.done).rejects.toThrow('服务退出')
    await expect(shutdown.start('d', owner)).rejects.toThrow('服务正在退出')
  })

  test('malformed responses and initialization failures clean up their exact client', async () => {
    for (const mode of ['malformed', 'initialize']) {
      const client = new Client()
      if (mode === 'malformed') client.malformed = true
      else client.initError = new Error('initialize failed')
      const manager = new CodexLogins(() => client, 1000, () => {})
      await expect(manager.start('a', owner)).rejects.toThrow(mode === 'malformed' ? '响应不完整' : 'initialize failed')
      expect(client.alive).toBe(false)
      expect(manager.pending(owner)).toEqual([])
    }
  })

  test('the account can sign in again once a login process that failed to close has exited', async () => {
    const stuck = new Client(); stuck.closeError = new Error('process still alive')
    const next = new Client()
    const clients = [stuck, next]
    const manager = new CodexLogins(() => clients.shift()!, 1000, () => {})
    const handle = await manager.start('a', owner)
    await manager.cancel('a', owner)
    await expect(handle.done).rejects.toThrow('process still alive')
    await expect(manager.start('a', owner)).rejects.toThrow('已有登录任务')
    stuck.alive = false
    stuck.emit('closed', new Error('exit'))
    expect(manager.pending(owner)).toEqual([])
    const again = await manager.start('a', owner)
    await manager.cancel('a', owner)
    await expect(again.done).rejects.toThrow('登录已取消')
  })

  test('failed cleanup remains visible and blocks another credential writer', async () => {
    const client = new Client(); client.closeError = new Error('process still alive')
    const manager = new CodexLogins(() => client, 1000, () => {}, 5)
    const handle = await manager.start('a', owner)
    client.emit('notification', 'account/login/completed', { loginId: 'login-1', success: false, error: 'denied' })
    await expect(handle.done).rejects.toThrow('process still alive')
    await expect(manager.start('a', owner)).rejects.toThrow('已有登录任务')
    client.closeError = null
    await manager.shutdown()
    expect(client.alive).toBe(false)
  })
})
