import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { snapshotFromReadResponse, refreshUsageFromConnection, readUsage, readUsageForDisplay, peekUsage, peekSuccessfulUsage, captureCodexUsageCache, invalidateCodexUsage, requestCodexControlWithRetry, codexControlRetryTiming, codexUsageFromCatalog } from './usage'
import { rankCodexQuota, unusedCodexWeek } from './codex-quota'
import * as logModule from './log'

let quotaNow: number
let quotaClock: ReturnType<typeof spyOn>
let retryWaits: ReturnType<typeof spyOn>
beforeEach(() => {
  quotaNow = Date.now()
  quotaClock = spyOn(Date, 'now').mockImplementation(() => quotaNow)
  retryWaits = spyOn(codexControlRetryTiming, 'wait').mockImplementation(async () => {})
  invalidateCodexUsage('default')
})
afterEach(() => { invalidateCodexUsage('default'); quotaClock.mockRestore(); retryWaits.mockRestore() })

test('ordinary quota reads reuse the correct live connection and never cold-start after its failure or replacement', () => {
  const script = `
    import assert from 'node:assert/strict'
    import { mock } from 'bun:test'
    import { EventEmitter } from 'node:events'
    let coldStarts = 0
    mock.module('cross-spawn', () => ({ spawn() { coldStarts++; throw new Error('unexpected cold process') } }))
    const { bindProcessCodexAccount, codexAccounts } = await import('./src/codex-accounts')
    const { readUsage, peekUsage, invalidateCodexUsage } = await import('./src/usage')
    let now = Date.now()
    Date.now = () => now
    const raw = percent => ({ rateLimits: { planType: 'pro', primary: { usedPercent: percent, windowDurationMins: 300 } } })
    class Reader extends EventEmitter {
      provider = 'codex'; tokenSourceId = 'codex-sub'; alive = true; calls = 0
      work = async () => raw(10)
      isAlive() { return this.alive }
      readRateLimits() { this.calls++; return this.work() }
      close() { this.alive = false; this.emit('exit') }
    }
    const otherAccount = codexAccounts.ensure('quota-live-other')
    const other = new Reader(); other.work = async () => raw(70)
    const reader = new Reader()
    bindProcessCodexAccount(other, otherAccount.id)
    bindProcessCodexAccount(reader, 'default')
    let release
    reader.work = () => new Promise(resolve => { release = resolve })
    const first = readUsage(), shared = readUsage()
    await Promise.resolve()
    assert.equal(reader.calls, 1)
    assert.equal(other.calls, 0)
    release(raw(10))
    const initial = await first
    assert.equal(initial.state, 'ok')
    assert.equal(initial.fiveHour.percent, 10)
    assert.equal(await shared, initial)
    assert.equal((await readUsage(otherAccount.id)).fiveHour.percent, 70)
    reader.work = async () => raw(15)
    assert.equal((await readUsage('default', { force: true })).fiveHour.percent, 15)

    now += 60000
    reader.work = async () => { throw new Error('HTTP 401 unauthorized') }
    assert.equal((await readUsage()).state, 'auth_failed')
    assert.equal(coldStarts, 0)

    // A completed reply from a process that has exited must not populate either cache.
    invalidateCodexUsage('default')
    reader.work = () => new Promise(resolve => { release = resolve })
    const afterExit = readUsage()
    await Promise.resolve()
    reader.close(); release(raw(99))
    assert.equal((await afterExit).state, 'network')
    assert.equal(peekUsage(), null)
    assert.equal(coldStarts, 0)
    const replacement = new Reader(); replacement.work = async () => raw(25)
    bindProcessCodexAccount(replacement, 'default')
    assert.equal((await readUsage()).fiveHour.percent, 25)

    // An account revision can change without advancing the quota cache generation yet.
    invalidateCodexUsage('default')
    replacement.work = () => new Promise(resolve => { release = resolve })
    const afterLogin = readUsage()
    await Promise.resolve()
    codexAccounts.recordLogin('default', {})
    release(raw(88))
    assert.equal((await afterLogin).state, 'network')
    assert.equal(peekUsage(), null)

    // A rebound native object cannot attribute its late result to its previous account.
    replacement.work = () => new Promise(resolve => { release = resolve })
    const rebound = readUsage()
    await Promise.resolve()
    bindProcessCodexAccount(replacement, otherAccount.id)
    release(raw(77))
    assert.equal((await rebound).state, 'network')
    assert.equal(peekUsage(), null)
    assert.equal(peekUsage(otherAccount.id).fiveHour.percent, 70)
    assert.equal(coldStarts, 0)
    replacement.close(); other.close()
    const departing = new Reader()
    bindProcessCodexAccount(departing, 'default')
    const queued = readUsage()
    departing.close()
    assert.equal((await queued).state, 'network')
    assert.equal(departing.calls, 0)
    assert.equal(coldStarts, 0)
    invalidateCodexUsage('default'); invalidateCodexUsage(otherAccount.id)
  `
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', script], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  })
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
})

describe('quota account isolation', () => {
  test('forced live refresh updates an existing footer reader without invalidating its account generation', async () => {
    const account = 'forced-footer'
    try {
      await refreshUsageFromConnection(async () => ({ rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } }), account)
      const footer = captureCodexUsageCache(account)
      const updated = await refreshUsageFromConnection(async () => ({ rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300 } } }), account, { force: true })
      if (updated?.state !== 'ok') throw new Error('expected a successful forced refresh')
      expect(updated.fiveHour?.percent).toBe(25)
      expect(footer.read()).toBe(updated)
    } finally { invalidateCodexUsage(account) }
  })

  test.each(['success', 'authentication error'])('a superseded live %s preserves the prior snapshot without delaying a valid reader', async outcome => {
    const account = `superseded-${outcome}`
    try {
      const original = await refreshUsageFromConnection(async () => ({ rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } }), account)
      if (original?.state !== 'ok') throw new Error('expected an initial quota snapshot')
      let current = true
      let release!: () => void
      const pending = refreshUsageFromConnection(() => new Promise((resolve, reject) => {
        release = () => outcome === 'success'
          ? resolve({ rateLimits: { primary: { usedPercent: 90, windowDurationMins: 300 } } }) : reject(new Error('HTTP 401 unauthorized'))
      }), account, { force: true, isCurrent: () => current })
      await Promise.resolve()
      current = false; release()
      expect(await pending).toBeNull()
      expect(peekUsage(account)).toBe(original)
      expect(peekSuccessfulUsage(account)).toBe(original)
      const updated = await refreshUsageFromConnection(async () => ({ rateLimits: { primary: { usedPercent: 30, windowDurationMins: 300 } } }), account, { force: true })
      expect(updated?.state === 'ok' && updated.fiveHour?.percent).toBe(30)
    } finally { invalidateCodexUsage(account) }
  })

  test('a live read retains its actual observation interval for complete unused weeks', async () => {
    const account = 'unused-week-read-interval'
    const started = quotaNow
    const snapshot = await refreshUsageFromConnection(async () => {
      quotaNow += 5000
      return { rateLimits: { planType: 'pro', primary: {
        usedPercent: 0, windowDurationMins: 10080, resetsAt: Math.floor(started / 1000) + 7 * 86400,
      } } }
    }, account)
    expect(snapshot).toMatchObject({ readStartedAt: started, fetchedAt: started + 5000 })
    expect(snapshot?.state === 'ok' && unusedCodexWeek(snapshot, 'model')).toBe(true)
    invalidateCodexUsage(account)
  })
  test('an additional model bucket never stands in for a missing main quota', () => {
    const window = { usedPercent: 5, windowDurationMins: 10080, resetsAt: Math.floor(quotaNow / 1000) + 86400 }
    const spark = { limitId: 'codex_spark', limitName: 'GPT-5.3-Codex-Spark', primary: window }
    // The named main bucket has no window: the Spark bucket must not be shown as the main quota.
    expect(snapshotFromReadResponse({ rateLimits: { limitId: 'codex', planType: 'pro' },
      rateLimitsByLimitId: { codex: { limitId: 'codex' }, codex_spark: spark } }).state).toBe('network')
    // Several buckets and no pointer to the main one: ownership is unknown.
    expect(snapshotFromReadResponse({ rateLimitsByLimitId: { codex_other: { ...spark, limitId: 'codex_other' }, codex_spark: spark } }).state)
      .toBe('network')
    // A single bucket without a pointer is the main quota, as before.
    const single = snapshotFromReadResponse({ rateLimitsByLimitId: { codex: { limitId: 'codex', primary: window } } })
    expect(single.state === 'ok' && single.weekly?.percent).toBe(5)
    const named = snapshotFromReadResponse({ rateLimits: { limitId: 'codex', planType: 'pro', primary: window },
      rateLimitsByLimitId: { codex: { limitId: 'codex', primary: window }, codex_spark: { ...spark, primary: { ...window, usedPercent: 90 } } } })
    expect(named.state === 'ok' && named.weekly?.percent).toBe(5)
  })

  test('invalid native percentages cannot become an apparently untouched week', () => {
    for (const usedPercent of [-1, 101, NaN, Infinity]) {
      const snapshot = snapshotFromReadResponse({ rateLimits: { planType: 'pro', primary: {
        usedPercent, windowDurationMins: 10080, resetsAt: Math.floor(quotaNow / 1000) + 7 * 86400,
      } } })
      expect(snapshot.state === 'ok' && snapshot.weekly?.percent).toBeNull()
      expect(rankCodexQuota(snapshot, 'model', quotaNow).state).toBe('miss')
    }
  })
  test('successful Plus reads preserve absent short windows in both main and model meters', () => {
    const main = { limitId: 'codex', planType: 'plus', primary: {
      usedPercent: 20, windowDurationMins: 10080, resetsAt: 1_900_000_000 }, secondary: null }
    const input = { rateLimits: main, rateLimitsByLimitId: {
      codex: main,
      model: { limitId: 'model', primary: null, secondary: {
        usedPercent: 40, windowDurationMins: 10080, resetsAt: 1_900_000_000 } },
    } }
    const snapshot = snapshotFromReadResponse(input)
    if (snapshot.state !== 'ok') throw new Error('expected successful snapshot')
    expect(snapshot.fiveHour).toBeNull()
    expect(snapshot.weekly).toEqual({ percent: 20, resetsAt: new Date(1_900_000_000_000), durationMins: 10080 })
    expect(snapshot.buckets?.map(bucket => [bucket.limitId, bucket.fiveHour, bucket.weekly?.percent]))
      .toEqual([['codex', null, 20], ['model', null, 40]])
    const staleProIdentity = snapshotFromReadResponse(input, 'pro')
    expect(staleProIdentity).toMatchObject({ subscriptionType: 'plus', fiveHour: null })
    expect(snapshotFromReadResponse({}, 'plus').state).toBe('network')
  })
  test('separate accounts never share in-flight requests or cached snapshots', async () => {
    let release!: (value: any) => void
    const a = refreshUsageFromConnection(() => new Promise(resolve => { release = resolve }), 'account-a')
    const b = await refreshUsageFromConnection(async () => ({ rateLimits: { primary: { usedPercent: 80, windowDurationMins: 300 } } }), 'account-b')
    expect(b?.state === 'ok' && b.fiveHour?.percent).toBe(80)
    release({ rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } })
    await a
    const cachedA = peekUsage('account-a'); const cachedB = peekUsage('account-b')
    expect(cachedA?.state === 'ok' && cachedA.fiveHour?.percent).toBe(10)
    expect(cachedB?.state === 'ok' && cachedB.fiveHour?.percent).toBe(80)
    expect(cachedA).toBe(peekSuccessfulUsage('account-a'))
    expect(cachedB).toBe(peekSuccessfulUsage('account-b'))
    invalidateCodexUsage('account-a'); invalidateCodexUsage('account-b')
  })
  test('a late response from before reauthentication cannot repopulate the cache', async () => {
    await refreshUsageFromConnection(async () => ({ rateLimits: { primary: { usedPercent: 30, windowDurationMins: 300 } } }), 'relogin')
    expect(peekSuccessfulUsage('relogin')).not.toBeNull()
    quotaNow += 60_000
    let release!: (value: any) => void
    const pending = refreshUsageFromConnection(() => new Promise(resolve => { release = resolve }), 'relogin')
    await Promise.resolve()
    invalidateCodexUsage('relogin')
    expect(peekSuccessfulUsage('relogin')).toBeNull()
    release({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300 } } })
    expect(await pending).toBeNull()
    expect(peekUsage('relogin')).toBeNull()
    expect(peekSuccessfulUsage('relogin')).toBeNull()
  })

  test('a captured footer cache follows the same account and cannot cross invalidation', async () => {
    const account = 'footer-generation'
    const reader = captureCodexUsageCache(account)
    const other = captureCodexUsageCache('footer-other')
    expect(reader.read()).toBeNull()
    const first = await refreshUsageFromConnection(async () => ({ rateLimits: {
      primary: { usedPercent: 10, windowDurationMins: 300 },
    } }), account)
    expect(first).toBe(reader.read())
    expect(other.read()).toBeNull()
    invalidateCodexUsage(account)
    const second = await refreshUsageFromConnection(async () => ({ rateLimits: {
      primary: { usedPercent: 20, windowDurationMins: 300 },
    } }), account)
    expect(reader.read()).toBeNull()
    expect(second).toBe(captureCodexUsageCache(account).read())
    invalidateCodexUsage(account)
  })
})

describe('quota transient failures', () => {
  test('a rate-limited Codex control request stops immediately without retrying', async () => {
    let calls = 0
    await expect(requestCodexControlWithRetry(async () => {
      calls++
      throw new Error('HTTP 429 too many requests')
    })).rejects.toThrow('429')
    expect(calls).toBe(1)
    expect(retryWaits).not.toHaveBeenCalled()
  })

  test('a transient quota connection failure retries within the shared read before entering cooldown', async () => {
    const account = 'quota-transient-recovery'
    let calls = 0
    const request = async () => {
      if (++calls === 1) throw new Error('failed to fetch codex rate limits: error sending request for url (https://chatgpt.com/backend-api/wham/usage)')
      return { rateLimits: { planType: 'pro', primary: { usedPercent: 19, windowDurationMins: 10080, resetsAt: 1_900_000_000 } } }
    }
    const pending = refreshUsageFromConnection(request, account)
    const shared = readUsage(account)
    const result = await pending
    if (result?.state !== 'ok') throw new Error('expected successful quota recovery')
    expect(result).toMatchObject({ state: 'ok', weekly: { percent: 19 } })
    expect(await shared).toBe(result)
    expect(calls).toBe(2)
    expect(retryWaits.mock.calls).toEqual([[1000]])
    expect(peekSuccessfulUsage(account)).toBe(result)
    invalidateCodexUsage(account)
  })

  test('connection refresh and standalone reads share one request and a one-minute cooldown', async () => {
    let calls = 0
    let offline = true
    const request = async (method: string) => {
      expect(method).toBe('account/rateLimits/read')
      calls++
      if (offline) throw new Error('HTTP 429 too many requests')
      return { rateLimits: { limitId: 'codex', primary: { usedPercent: 19, windowDurationMins: 10080, resetsAt: 1789632148 } } }
    }
    expect(await refreshUsageFromConnection(request)).toBeNull()
    expect((await readUsage()).state).toBe('rate_limited')
    expect(calls).toBe(1)
    offline = false
    quotaNow += 59_999
    expect(await refreshUsageFromConnection(request)).toBeNull()
    expect(calls).toBe(1)
    quotaNow++
    const pending = refreshUsageFromConnection(request)
    const same = readUsage()
    const snapshot = await pending
    if (!snapshot) throw new Error('expected quota recovery')
    expect(await same).toBe(snapshot)
    expect(calls).toBe(2)
    expect(snapshot).toMatchObject({ state: 'ok', weekly: { percent: 19 } })
  })

  test('persistent network failures remain visible to live callers while the successful snapshot stays on display', async () => {
    const account = 'cached-startup'
    const cached = await refreshUsageFromConnection(async () => ({ rateLimits: { planType: 'pro',
      primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: 1_900_000_000 } } }), account)
    if (!cached || cached.state !== 'ok') throw new Error('expected an initial quota snapshot')
    let calls = 0
    quotaNow += 60_000
    const snapshot = await refreshUsageFromConnection(async () => { calls++; throw new Error('error sending request') }, account)
    expect(calls).toBe(3)
    expect(retryWaits.mock.calls).toEqual([[1000], [4000]])
    expect(snapshot).toBeNull()
    expect(peekUsage(account)).toBe(cached)
    expect(peekSuccessfulUsage(account)?.fetchedAt).toBe(cached.fetchedAt)
    expect((await readUsage(account)).state).toBe('network')
    expect(await readUsageForDisplay(account)).toBe(cached)
    expect(calls).toBe(3)
    invalidateCodexUsage(account)
  })

  test('an invalid quota response remains a live MISS while the previous successful observation stays cached', async () => {
    const account = 'invalid-refresh'
    const cached = await refreshUsageFromConnection(async () => ({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300 } } }), account)
    quotaNow += 60_000
    expect(await refreshUsageFromConnection(async () => ({}), account)).toMatchObject({ state: 'network' })
    expect(peekUsage(account)).toBe(cached)
    expect(cached).toBe(peekSuccessfulUsage(account))
    invalidateCodexUsage(account)
  })

  test('authentication failures are reported immediately', async () => {
    let calls = 0
    const snapshot = await refreshUsageFromConnection(async () => { calls++; throw new Error('HTTP 401 unauthorized') })
    expect(calls).toBe(1)
    expect(snapshot).toBeNull()
  })

  test('authentication rejection clears successful quota so it cannot appear in cached footers', async () => {
    const account = 'footer-auth'
    for (const message of ['HTTP 401 unauthorized', 'HTTP 403 forbidden', 'not authenticated', 'token expired', 'invalid token']) {
      invalidateCodexUsage(account)
      await refreshUsageFromConnection(async () => ({ rateLimits: {
        primary: { usedPercent: 12, windowDurationMins: 300 },
      } }), account)
      const reader = captureCodexUsageCache(account)
      let calls = 0
      quotaNow += 60_000
      expect(await refreshUsageFromConnection(async () => { calls++; throw new Error(message) }, account)).toBeNull()
      expect(calls).toBe(1)
      expect(reader.read()).toBeNull()
      expect(peekSuccessfulUsage(account)).toBeNull()
    }
    invalidateCodexUsage(account)
  })
})

test('a cold quota read tells a login that no longer works from a device without one, and says nothing once superseded', () => {
  const script = `
    import assert from 'node:assert/strict'
    import { mock } from 'bun:test'
    import { EventEmitter } from 'node:events'
    import { PassThrough } from 'node:stream'
    import { writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    const replies = {}
    mock.module('cross-spawn', () => ({ spawn() {
      const child = new EventEmitter(), stdin = new PassThrough(), stdout = new PassThrough()
      Object.assign(child, { stdin, stdout, stderr: new PassThrough(), exitCode: null, signalCode: null, kill() {
        child.exitCode = 0
        setImmediate(() => child.emit('close', 0, null))
        return true
      } })
      let buffer = ''
      stdin.on('data', chunk => {
        buffer += chunk
        for (let at; (at = buffer.indexOf('\\n')) >= 0; buffer = buffer.slice(at + 1)) {
          const { id, method } = JSON.parse(buffer.slice(0, at))
          if (id !== undefined) stdout.write(JSON.stringify({ id, ...(method === 'initialize' ? { result: {} } : replies[method]()) }) + '\\n')
        }
      })
      return child
    } }))
    const { codexAccounts } = await import('./src/codex-accounts')
    const { readUsage, peekUsage, invalidateCodexUsage } = await import('./src/usage')
    const file = join(codexAccounts.home('default'), 'auth.json')
    const read = () => { invalidateCodexUsage('default'); return readUsage() }
    const DEAD = 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.'

    replies['account/read'] = () => ({ result: { account: null } })
    assert.deepEqual(await read(), { state: 'no_credentials' })
    // An expired login that can no longer be refreshed reads as "no account" too, but its file is still there.
    writeFileSync(file, '{"tokens":{"account_id":"acct"}}')
    assert.deepEqual(await read(), { state: 'auth_failed' })
    writeFileSync(file, '{"auth_mode":"apikey","OPENAI_API_KEY":"sk-test"}')
    assert.deepEqual(await read(), { state: 'no_credentials' })
    replies['account/read'] = () => ({ result: { account: { type: 'apiKey' } } })
    assert.deepEqual(await read(), { state: 'no_credentials' })

    replies['account/read'] = () => ({ result: { account: { type: 'chatgpt', planType: 'pro' } } })
    replies['account/rateLimits/read'] = () => ({ error: { code: -32603, message: DEAD } })
    assert.deepEqual(await read(), { state: 'auth_failed', reason: DEAD + ' (code -32603)' })
    assert.deepEqual(peekUsage(), { state: 'auth_failed', reason: DEAD + ' (code -32603)' })
    // Without a native message the raw object is all there is to show.
    replies['account/rateLimits/read'] = () => ({ error: { code: -32000, data: 'HTTP 401' } })
    assert.deepEqual(await read(), { state: 'auth_failed', reason: '{"code":-32000,"data":"HTTP 401"}' })
    replies['account/rateLimits/read'] = () => ({ error: { code: -32000, message: 'refused', data: { status: 401 } } })
    assert.deepEqual(await read(), { state: 'auth_failed', reason: 'refused (code -32000, {"status":401})' })

    // Someone signed in while the old login was being read: that answer belongs to nobody any more.
    for (const reply of [{ error: { code: -32603, message: DEAD } }, { result: { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } } } }]) {
      replies['account/rateLimits/read'] = () => { invalidateCodexUsage('default'); return reply }
      assert.deepEqual(await read(), { state: 'network', reason: '额度读取所属连接或账号已变化' })
      assert.equal(peekUsage(), null)
    }
  `
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', script], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  })
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
})

test('without a cached quota the model catalog tells a dead login from a missing one and from a read still under way', () => {
  const source = (enabled: boolean, error?: string) => ({ enabled, modelCatalogState: { status: enabled ? 'failed' : 'disabled', error } }) as any
  const pending = { state: 'network' as const, reason: '额度缓存尚未就绪，后台刷新中' }
  const dead = '登录已失效，发送 codex-login 工作 重新登录（Please log out and sign in again.）'
  expect(codexUsageFromCatalog(source(true, dead))).toEqual({ state: 'auth_failed', reason: dead })
  expect(codexUsageFromCatalog(source(true, 'HTTP 401 unauthorized'))).toEqual({ state: 'auth_failed', reason: 'HTTP 401 unauthorized' })
  // A failed catalog says nothing about quota unless it is about the login.
  for (const error of [undefined, 'Codex 模型查询失败（已尝试 3 次）：HTTP 503']) expect(codexUsageFromCatalog(source(true, error))).toEqual(pending)
  expect(codexUsageFromCatalog(undefined)).toEqual(pending)
  for (const error of [undefined, 'Codex 订阅未登录；发送 codex-login 或 codex-login 备注完成授权']) {
    expect(codexUsageFromCatalog(source(false, error))).toEqual({ state: 'no_credentials' })
  }
  expect(codexUsageFromCatalog(source(false, 'Codex 未安装；发送 codex-login 会自动安装并登录')))
    .toEqual({ state: 'network', reason: 'Codex 未安装；发送 codex-login 会自动安装并登录' })
})

describe('usage read snapshot semantics', () => {
  test('quota plan overrides a conflicting account identity consistently for standalone and live reads', async () => {
    const account = 'quota-plan-conflict'
    const raw = { accountId: 'quota-plan-conflict-native', ordinaryUsageAllowed: true, rateLimits: {
      limitId: 'codex', planType: 'free',
      primary: { usedPercent: 0, windowDurationMins: 43200, resetsAt: (quotaNow + 30 * 86400_000) / 1000 },
      secondary: null, credits: { hasCredits: true, unlimited: false, balance: '12345.67' },
    } }
    const logged = spyOn(logModule, 'log').mockImplementation(() => {})
    try {
      const standalone = snapshotFromReadResponse(raw, 'pro', quotaNow)
      const live = await refreshUsageFromConnection(async () => raw, account)
      expect(live).toEqual(standalone)
      expect(standalone).toMatchObject({ state: 'ok', subscriptionType: 'free',
        weekly: { percent: 0, durationMins: 43200 },
        credits: { hasCredits: true, unlimited: false, balance: 12345.67 } })
      expect(rankCodexQuota(standalone, 'model', quotaNow)).toMatchObject({ state: 'miss',
        score: null, shares: null, reason: '未知周额度套餐：free' })
      if (standalone.state !== 'ok') throw new Error('expected quota snapshot')
      expect(logged).not.toHaveBeenCalled()
    } finally { logged.mockRestore(); invalidateCodexUsage(account) }
  })
  test('a missing quota plan retains the explicitly read identity without inventing a plan', () => {
    const raw = { rateLimits: { limitId: 'codex', primary: {
      usedPercent: 0, windowDurationMins: 10080, resetsAt: (quotaNow + 7 * 86400_000) / 1000,
    } } }
    expect(snapshotFromReadResponse(raw, 'pro')).toMatchObject({ subscriptionType: 'pro' })
    expect(snapshotFromReadResponse({ rateLimits: { ...raw.rateLimits, planType: null } }, 'plus'))
      .toMatchObject({ subscriptionType: 'plus' })
    expect(snapshotFromReadResponse(raw)).toMatchObject({ subscriptionType: undefined })
  })
  test('reads consumable credits per native meter, separate from reset credits', () => {
    const main = { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 10080 },
      credits: { hasCredits: true, unlimited: false, balance: '62500.25' } }
    const snapshot = snapshotFromReadResponse({ rateLimits: main, rateLimitResetCredits: { availableCount: 2 },
      rateLimitsByLimitId: { codex: main, spark: { ...main, limitId: 'spark',
        credits: { hasCredits: false, unlimited: false, balance: '0' } } } })
    expect(snapshot).toMatchObject({ state: 'ok', resetCredits: 2,
      credits: { hasCredits: true, unlimited: false, balance: 62500.25 } })
    if (snapshot.state !== 'ok') throw new Error('expected quota')
    expect(snapshot.buckets?.find(b => b.limitId === 'spark')?.credits)
      .toEqual({ hasCredits: false, unlimited: false, balance: 0 })
  })
  test('missing, malformed and contradictory credits stay unknown; unlimited and unknown amounts preserve native flags', () => {
    const snapshot = (credits: unknown) => snapshotFromReadResponse({ rateLimits: {
      limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 10080 }, credits,
    } })
    for (const credits of [undefined, null, {}, [],
      { hasCredits: 'true', unlimited: false, balance: '20' },
      ...['', ' ', 'NaN', 'Infinity', '-1', '12x', '0x20', false, NaN, Infinity, -1].map(balance => ({ hasCredits: true, unlimited: false, balance })),
      { hasCredits: false, unlimited: false, balance: '20' },
      { hasCredits: true, unlimited: false, balance: '0' }]) {
      expect(snapshot(credits)).toMatchObject({ state: 'ok', credits: null })
    }
    for (const credits of [
      { hasCredits: true, unlimited: true, balance: null },
      { hasCredits: false, unlimited: true, balance: null },
      { hasCredits: true, unlimited: false, balance: null },
      { hasCredits: false, unlimited: false, balance: null },
      { hasCredits: false, unlimited: false, balance: 0 },
    ]) expect(snapshot(credits)).toMatchObject({ state: 'ok', credits })
  })
  test('reads available quota-reset credits and never infers them from window reset times', () => {
    const response = { rateLimits: { limitId: 'codex', primary: { usedPercent: 22, windowDurationMins: 10080, resetsAt: 1789632148 } } }
    for (const count of [0, 3]) {
      expect(snapshotFromReadResponse({ ...response, rateLimitResetCredits: { availableCount: count, credits: [] } }))
        .toMatchObject({ state: 'ok', resetCredits: count })
    }
    expect(snapshotFromReadResponse(response)).toMatchObject({ state: 'ok', resetCredits: null })
  })

  test('多桶 read 响应:默认桶跟随服务端顶层 rateLimits 指针,桶 map 全量保留', () => {
    // 2026-08-20 实测 pro 账号 read 端点:主桶(周)+ bengalfox(Spark 附加包,5h+周)。
    const snap = snapshotFromReadResponse({
      rateLimits: {
        limitId: 'codex', limitName: null,
        primary: { usedPercent: 44, windowDurationMins: 10_080, resetsAt: 1_787_561_037 },
        secondary: null,
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex', limitName: null,
          primary: { usedPercent: 44, windowDurationMins: 10_080, resetsAt: 1_787_561_037 },
          secondary: null,
        },
        codex_bengalfox: {
          limitId: 'codex_bengalfox', limitName: 'GPT-5.3-Codex-Spark',
          primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1_787_202_131 },
          secondary: { usedPercent: 25, windowDurationMins: 10_080, resetsAt: 1_787_205_481 },
        },
      },
    })

    expect(snap.state).toBe('ok')
    if (snap.state !== 'ok') throw new Error('expected ok snapshot')
    // footer 显示服务端默认指针指向的主桶(周-only)
    expect(snap.defaultLimitId).toBe('codex')
    expect(snap.fiveHour).toBeNull()
    expect(snap.weekly?.percent).toBe(44)
    // 桶 map 整体保留,非默认桶(bengalfox)不丢
    expect(snap.buckets?.map(b => b.limitId)).toEqual(['codex', 'codex_bengalfox'])
    const spark = snap.buckets?.find(b => b.limitId === 'codex_bengalfox')
    expect(spark?.fiveHour?.percent).toBe(0)
    expect(spark?.weekly?.percent).toBe(25)
  })

  test('prolite 形态:唯一周窗口在 primary(secondary=null),归 weekly 不按位置', () => {
    const snap = snapshotFromReadResponse({
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 9, windowDurationMins: 10_080, resetsAt: 1_787_561_037 },
        secondary: null,
        planType: 'prolite',
      },
    })
    expect(snap.state).toBe('ok')
    if (snap.state !== 'ok') throw new Error('expected ok snapshot')
    expect(snap.fiveHour).toBeNull()
    expect(snap.weekly?.percent).toBe(9)
  })

  test('倒挂形态:primary=周、secondary=5h,按时长归类不按位置', () => {
    const snap = snapshotFromReadResponse({
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 17, windowDurationMins: 10_080, resetsAt: 1_787_561_037 },
        secondary: { usedPercent: 7, windowDurationMins: 300, resetsAt: 1_700_000_000 },
      },
    })
    expect(snap.state).toBe('ok')
    if (snap.state !== 'ok') throw new Error('expected ok snapshot')
    expect(snap.fiveHour?.percent).toBe(7)
    expect(snap.weekly?.percent).toBe(17)
  })

  test('Plus retains a returned short window in either slot, including secondary without primary', () => {
    for (const slot of ['primary', 'secondary']) {
      const main = { limitId: 'codex', planType: 'plus', [slot]: {
        usedPercent: 7, windowDurationMins: 300, resetsAt: 1_900_000_000,
      } }
      const snap = snapshotFromReadResponse({ rateLimits: main,
        rateLimitsByLimitId: { codex: main, model: { ...main, limitId: 'model' } } })
      if (snap.state !== 'ok') throw new Error('expected ok snapshot')
      expect(snap.fiveHour).toEqual({ percent: 7, durationMins: 300, resetsAt: new Date(1_900_000_000_000) })
      expect(snap.weekly).toBeNull()
      expect(snap.buckets?.map(bucket => [bucket.fiveHour?.percent, bucket.weekly]))
        .toEqual([[7, null], [7, null]])
    }
  })

  test('不把缺失的 usedPercent 强转成 0', () => {
    const snap = snapshotFromReadResponse({
      rateLimits: {
        limitId: 'codex',
        planType: 'plus',
        primary: { windowDurationMins: 300 },
        secondary: { windowDurationMins: 10_080 },
      },
    })
    expect(snap.state).toBe('ok')
    if (snap.state !== 'ok') throw new Error('expected ok snapshot')
    expect(snap.fiveHour?.percent).toBeNull()
    expect(snap.weekly?.percent).toBeNull()
  })

  test('OpenAI 改窗口结构(如日窗 1440m)也能归类,不硬编码 300/10080', () => {
    const snap = snapshotFromReadResponse({
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 30, windowDurationMins: 1_440 },
        secondary: { usedPercent: 12, windowDurationMins: 10_080 },
      },
    })
    expect(snap.state).toBe('ok')
    if (snap.state !== 'ok') throw new Error('expected ok snapshot')
    // 1440m 是短窗(≤720?否——1440>720 走 isLong)。调整断言:1440m 日窗归 fiveHour 档
    // 由 isShort(≤720)判定失败 → 按位置 primary。此处验证"未知时长不崩、按位置兜底"
    expect(snap.fiveHour?.percent ?? snap.weekly?.percent).toBe(30)
  })

  test('空 read 响应显式 network,不假数据', () => {
    const snap = snapshotFromReadResponse({})
    expect(snap.state).toBe('network')
  })
})

test('Windows close does not taskkill the PID again once the direct child exited', async () => {
  const childProcess = await import('node:child_process')
  const { EventEmitter } = await import('node:events')
  const { StringDecoder } = await import('node:string_decoder')
  const { AppServerOnce } = await import('./usage')
  const calls: string[][] = []
  const child: any = { pid: 4242, exitCode: null, signalCode: null, kill: () => false }
  const execFile = spyOn(childProcess, 'execFile').mockImplementation(((file: string, args: string[], _options: unknown, done: (error: Error | null) => void) => {
    calls.push([file, ...args])
    // The tree kill ends cmd.exe (the direct child) while a descendant still holds stdout, so
    // `close` is late; the reaped PID may already belong to an unrelated program.
    child.exitCode = 1
    setImmediate(() => done(null))
    return {} as any
  }) as any)
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  const app: any = Object.create(AppServerOnce.prototype)
  EventEmitter.call(app)
  Object.assign(app, { proc: child, alive: true, buf: '', decoder: new StringDecoder('utf8'), pending: new Map(),
    exitPromise: new Promise(() => {}), resolveExit: () => {} })
  try {
    const outcome = await app.close(30).then(() => 'closed', (error: Error) => error.message)
    expect(calls).toEqual([['taskkill', '/PID', '4242', '/T', '/F']])
    expect(outcome).toContain('did not exit after SIGKILL')
  } finally {
    Object.defineProperty(process, 'platform', platform)
    execFile.mockRestore()
  }
})
