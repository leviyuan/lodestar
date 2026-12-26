import { describe, expect, test } from 'bun:test'
import { UsageReadCache, UsageReadSupersededError, usageCredentialKey, usageRetryAfter, isCodexLoginDead, isUsageAuthError, isUsageNetworkFailure, isUsageRateLimitError } from './usage-cache'

describe('shared quota freshness and cooldown', () => {
  test('coalesces concurrent callers, reuses a successful minute and refreshes at its boundary', async () => {
    let now = 0, calls = 0
    const cache = new UsageReadCache<{ state: string; value: number }>(() => now)
    const read = async () => ({ state: 'ok', value: ++calls })
    const first = cache.read('account', read)
    expect(cache.read('account', read)).toBe(first)
    const value = await first
    now = 59_999
    expect(await cache.read('account', read)).toBe(value)
    expect(calls).toBe(1)
    now = 60_000
    expect((await cache.read('account', read)).value).toBe(2)
    expect((await cache.read('other-account', read)).value).toBe(3)
  })

  test('forced reads bypass successful freshness while sharing an already pending request', async () => {
    const cache = new UsageReadCache<{ state: string; value: number }>(() => 0)
    await cache.read('account', async () => ({ state: 'ok', value: 1 }))
    let release!: (value: { state: string; value: number }) => void
    let calls = 0
    const pending = cache.read('account', () => { calls++; return new Promise(resolve => { release = resolve }) }, { force: true })
    expect(cache.read('account', async () => { throw new Error('duplicate query') }, { force: true })).toBe(pending)
    await Promise.resolve()
    expect(calls).toBe(1)
    release({ state: 'ok', value: 2 })
    expect((await pending).value).toBe(2)
    expect(cache.peekSuccessful('account')?.value).toBe(2)
  })

  test('force respects both returned failure cooldown and thrown Retry-After', async () => {
    let now = 0, calls = 0
    const cache = new UsageReadCache<{ state: string; value?: number }>(() => now)
    const success = async () => ({ state: 'ok', value: ++calls })
    await cache.read('account', success)
    await cache.read('account', async () => { calls++; return { state: 'network' } }, { force: true })
    expect((await cache.read('account', success, { force: true })).state).toBe('network')
    expect(calls).toBe(2)
    now = 60_000
    const error = Object.assign(new Error('HTTP 429'), { retryAfterMs: 600_000 })
    await expect(cache.read('account', async () => { calls++; throw error }, { force: true })).rejects.toBe(error)
    now = 659_999
    await expect(cache.read('account', success, { force: true })).rejects.toBe(error)
    expect(calls).toBe(3)
    now++
    expect((await cache.read('account', success, { force: true })).value).toBe(4)
  })

  test.each(['success', 'authentication error'])('superseded %s cannot replace data or install a failure cooldown', async outcome => {
    const cache = new UsageReadCache<{ state: string; value: number }>(() => 0)
    const original = await cache.read('account', async () => ({ state: 'ok', value: 1 }))
    let current = true
    let release!: () => void
    const pending = cache.read('account', () => new Promise((resolve, reject) => {
      release = () => outcome === 'success' ? resolve({ state: 'ok', value: 2 }) : reject(new Error('HTTP 401 unauthorized'))
    }), { force: true, isCurrent: () => current })
    await Promise.resolve()
    current = false; release()
    await expect(pending).rejects.toBeInstanceOf(UsageReadSupersededError)
    expect(cache.peekSuccessful('account')).toBe(original)
    expect((await cache.read('account', async () => ({ state: 'ok', value: 3 }), { force: true })).value).toBe(3)
  })

  test('a connection superseded before its queued loader starts performs no request', async () => {
    const cache = new UsageReadCache<{ state: string }>(() => 0)
    let current = true, calls = 0
    const pending = cache.read('account', async () => { calls++; return { state: 'ok' } }, { isCurrent: () => current })
    current = false
    await expect(pending).rejects.toBeInstanceOf(UsageReadSupersededError)
    expect(calls).toBe(0)
    expect((await cache.read('account', async () => { calls++; return { state: 'ok' } })).state).toBe('ok')
    expect(calls).toBe(1)
  })

  test('failures replace expired data and back off for 1, 2, 4, then 5 minutes', async () => {
    let now = 0, calls = 0, state = 'ok'
    const cache = new UsageReadCache<{ state: string }>(() => now)
    const read = async () => { calls++; return { state } }
    await cache.read('account', read)
    now += 60_000
    state = 'rate_limited'
    for (const delay of [60_000, 120_000, 240_000, 300_000, 300_000]) {
      expect((await cache.read('account', read)).state).toBe('rate_limited')
      const before = calls
      now += delay - 1
      expect((await cache.read('account', read)).state).toBe('rate_limited')
      expect(calls).toBe(before)
      now++
    }
    state = 'ok'
    expect((await cache.read('account', read)).state).toBe('ok')
    now += 60_000
    state = 'network'
    await cache.read('account', read)
    const before = calls
    now += 60_000
    await cache.read('account', read)
    expect(calls).toBe(before + 1)
  })

  test('readStale keeps the last successful value through transient failures and clears it on credential loss', async () => {
    let now = 0, state = 'ok', calls = 0
    const cache = new UsageReadCache<{ state: string; value?: number }>(() => now)
    const read = async () => ({ state, ...(state === 'ok' ? { value: ++calls } : {}) })
    const first = await cache.readStale('account', read)
    now = 60_000
    state = 'network'
    expect(await cache.readStale('account', read)).toBe(first)
    expect(cache.peekSuccessful('account')).toBe(first)
    now = 120_000
    state = 'rate_limited'
    expect(await cache.readStale('account', read)).toBe(first)
    now = 240_000
    state = 'no_credentials'
    expect((await cache.readStale('account', read)).state).toBe('no_credentials')
    expect(cache.peekSuccessful('account')).toBeUndefined()
  })

  test('readStale only hides transient thrown transport errors when a successful value exists', async () => {
    let now = 0
    const cache = new UsageReadCache<{ state: string; value?: number }>(() => now)
    const first = await cache.readStale('account', async () => ({ state: 'ok', value: 1 }))
    now = 60_000
    expect(await cache.readStale('account', async () => { throw new Error('timeout') })).toBe(first)
    now = 120_000
    await expect(cache.readStale('account', async () => { throw new Error('invalid response shape') })).rejects.toThrow('invalid response shape')
  })

  test('readStale clears a successful value when the upstream reports authentication loss', async () => {
    let now = 0
    const cache = new UsageReadCache<{ state: string; reason?: string }>(() => now)
    await cache.readStale('account', async () => ({ state: 'ok' }))
    now = 60_000
    const failed = await cache.readStale('account', async () => ({ state: 'network', reason: 'HTTP 401 token expired' }))
    expect(failed).toMatchObject({ state: 'network' })
    expect(cache.peekSuccessful('account')).toBeUndefined()
  })

  test('an early re-read is only for transient network or server failures, never a real rate limit or authentication loss', () => {
    for (const reason of ['timeout', 'fetch failed', 'HTTP 503', 'ECONNRESET',
      'Codex 额度查询失败（已尝试 3 次）：Connection failed: error sending request for url (https://chatgpt.example/usage)']) {
      expect(isUsageNetworkFailure(reason)).toBe(true)
    }
    for (const reason of ['HTTP 429 Too Many Requests', 'rate limit exceeded', 'HTTP 401 token expired', 'not logged in',
      'empty rate limit response', 'invalid response shape']) {
      expect(isUsageNetworkFailure(reason)).toBe(false)
    }
  })

  test('a 403 for the region or from a gateway is not authentication loss, unless the failure also says so', () => {
    expect(isUsageAuthError('HTTP 403 Forbidden')).toBe(true)
    expect(isUsageAuthError('Antigravity is not currently available in your location (403)')).toBe(false)
    const codex = (status: string, type: string, body: string) =>
      `failed to fetch codex rate limits: GET https://chatgpt.example/backend-api/wham/usage failed: ${status}; content-type=${type}; body=${body} (code -32603)`
    expect(isUsageAuthError(codex('403 Forbidden', 'application/json', '{"detail":"Forbidden"}'))).toBe(true)
    expect(isUsageAuthError(codex('403 Forbidden', 'application/json',
      '{"error":{"code":"unsupported_country_region_territory","message":"Country, region, or territory not supported","param":null,"type":"request_forbidden"}}'))).toBe(false)
    expect(isUsageAuthError('unexpected status 403 Forbidden: Country, region, or territory not supported')).toBe(false)
    const page = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Enable JavaScript and cookies to continue</body></html>'
    expect(isUsageAuthError(codex('403 Forbidden', 'text/html; charset=UTF-8', page))).toBe(false)
    expect(isUsageAuthError(codex('401 Unauthorized', 'text/html; charset=UTF-8', page))).toBe(true)
    expect(isUsageAuthError('unsupported region (403): authentication required')).toBe(true)
  })

  test('every native verdict that a saved Codex login is finished counts, a process left behind by another sign-in does not', () => {
    const refresh = 'Your access token could not be refreshed'
    for (const verdict of [
      `${refresh} because your refresh token has expired. Please log out and sign in again.`,
      `${refresh} because your refresh token was already used. Please log out and sign in again.`,
      `${refresh} because your refresh token was revoked. Please log out and sign in again.`,
      `${refresh}. Please log out and sign in again.`,
      'Your authentication session could not be refreshed automatically. Please log out and sign in again.',
    ]) {
      expect(isCodexLoginDead(verdict)).toBe(true)
      expect(isCodexLoginDead(new Error(`${verdict} (code -32603)`))).toBe(true)
      expect(isUsageAuthError(verdict)).toBe(true)
      expect(isUsageNetworkFailure(verdict)).toBe(false)
    }
    // Someone signed in again elsewhere: the account itself works, only the process that says this is out of date.
    const superseded = `${refresh} because you have since logged out or signed in to another account. Please sign in again.`
    expect(isCodexLoginDead(superseded)).toBe(false)
    expect(isUsageAuthError(superseded)).toBe(false)
    for (const other of ['HTTP 401 unauthorized', 'Codex 订阅未登录', 'fetch failed', '', undefined]) expect(isCodexLoginDead(other)).toBe(false)
    // The sentence Lodestar puts in front of them has to survive the same check.
    expect(isUsageAuthError('登录已失效，发送 codex-login 重新登录')).toBe(true)
  })

  test('thrown authentication loss clears successful data before a later transport failure', async () => {
    let now = 0
    const cache = new UsageReadCache<{ state: string }>(() => now)
    await cache.readStale('account', async () => ({ state: 'ok' }))
    now = 60_000
    const error = new Error('token expired; connection timeout during reauthentication')
    await expect(cache.readStale('account', async () => { throw error })).rejects.toBe(error)
    expect(cache.peekSuccessful('account')).toBeUndefined()
    now = 120_000
    await expect(cache.readStale('account', async () => { throw new Error('timeout') })).rejects.toThrow('timeout')
  })

  test('thrown rate limits preserve a longer Retry-After and do not trigger another request early', async () => {
    let now = 0, calls = 0
    const cache = new UsageReadCache<{ state: string }>(() => now)
    const error = Object.assign(new Error('HTTP 429'), { retryAfterMs: 600_000 })
    const read = async () => { calls++; throw error }
    await expect(cache.read('account', read)).rejects.toBe(error)
    now = 599_999
    await expect(cache.read('account', read)).rejects.toBe(error)
    expect(calls).toBe(1)
    now++
    await expect(cache.read('account', read)).rejects.toBe(error)
    expect(calls).toBe(2)
  })

  test('rejected requests retain diagnostics and share the same cooldown', async () => {
    let now = 0, calls = 0
    const cache = new UsageReadCache<{ state: string }>(() => now)
    const error = new Error('upstream offline')
    const read = async () => { calls++; throw error }
    await expect(cache.read('account', read)).rejects.toBe(error)
    await expect(cache.read('account', read)).rejects.toBe(error)
    expect(calls).toBe(1)
    now = 60_000
    await expect(cache.read('account', read)).rejects.toBe(error)
    expect(calls).toBe(2)
  })

  test('account invalidation and reset snapshots prevent late reads restoring old data', async () => {
    const cache = new UsageReadCache<{ state: string; value: number }>()
    let release!: (value: { state: string; value: number }) => void
    const old = cache.read('account', () => new Promise(resolve => { release = resolve }))
    await Promise.resolve()
    cache.invalidate('account')
    cache.prime('account', { state: 'ok', value: 2 })
    release({ state: 'ok', value: 1 })
    await old
    expect((await cache.read('account', async () => { throw new Error('unexpected query') })).value).toBe(2)
  })

  test('honors Retry-After even when longer than the local backoff ceiling', async () => {
    let now = 0, calls = 0
    const cache = new UsageReadCache<{ state: string; retryAfterMs?: number }>(() => now)
    const read = async () => { calls++; return { state: 'rate_limited', retryAfterMs: 600_000 } }
    await cache.read('account', read)
    now = 599_999
    await cache.read('account', read)
    expect(calls).toBe(1)
    now++
    await cache.read('account', read)
    expect(calls).toBe(2)
    expect(usageRetryAfter(new Headers({ 'Retry-After': '120' }))).toBe(120_000)
    expect(usageRetryAfter(new Headers({ 'Retry-After': 'Thu, 01 Jan 1970 00:02:00 GMT' }), 0)).toBe(120_000)
    expect(usageRetryAfter(new Headers({ 'Retry-After': 'invalid' }))).toBeUndefined()
    expect(usageRetryAfter(new Headers({ 'Retry-After': ' ' }))).toBeUndefined()
    // Epoch seconds or a far date are honored for one day, never as an overflowed 1 ms timer.
    expect(usageRetryAfter(new Headers({ 'Retry-After': '1796000000' }))).toBe(86_400_000)
    expect(usageRetryAfter(new Headers({ 'Retry-After': 'Fri, 31 Dec 2100 23:59:59 GMT' }), 0)).toBe(86_400_000)
  })

  test('an absurd Retry-After keeps a failure for at most one day', async () => {
    let now = 0, calls = 0
    const cache = new UsageReadCache<{ state: string; retryAfterMs?: number }>(() => now)
    const read = async () => { calls++; return { state: 'rate_limited', retryAfterMs: 1_796_000_000_000 } }
    await cache.read('account', read)
    now = 86_399_999
    await cache.read('account', read)
    expect(calls).toBe(1)
    now++
    await cache.read('account', read)
    expect(calls).toBe(2)
  })

  test('credential keys distinguish accounts without including the key itself', () => {
    const key = usageCredentialKey('glm', 'https://open.bigmodel.cn', 'private-key')
    expect(key).not.toContain('private-key')
    expect(key).not.toBe(usageCredentialKey('glm', 'https://open.bigmodel.cn', 'another-key'))
    expect(key).not.toBe(usageCredentialKey('glm', 'https://api.z.ai', 'private-key'))
  })

  test('a missing rate_limits field or quota transport error is not mislabeled as throttling', () => {
    expect(isUsageRateLimitError('HTTP 429 too many requests')).toBe(true)
    expect(isUsageRateLimitError('rate_limit_exceeded')).toBe(true)
    expect(isUsageRateLimitError('Claude 原生额度接口未返回 rate_limits 数据')).toBe(false)
    expect(isUsageRateLimitError('failed to fetch codex rate limits: timeout')).toBe(false)
  })
})
