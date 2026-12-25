import { expect, test } from 'bun:test'

test('background refresh owns cadence, coalescing, retry backoff and shutdown', () => {
  const script = `
    import assert from 'node:assert/strict'
    import { BackgroundRefresh, startBackgroundRefresh, stopBackgroundRefresh } from './src/background-refresh'
    let now = 1000, calls = 0, failure, barrier = Promise.resolve()
    const timers = new Map()
    Date.now = () => now
    globalThis.setTimeout = (fn, delay) => { const handle = { unref() {} }; timers.set(handle, { fn, delay }); return handle }
    globalThis.clearTimeout = handle => timers.delete(handle)
    const resource = new BackgroundRefresh('test-catalog', 300000, async () => { calls++; await barrier; if (failure) throw failure })
    assert.equal(timers.size, 0)
    await resource.refresh()
    startBackgroundRefresh()
    assert.equal([...timers.values()][0].delay, 300000)
    let release
    barrier = new Promise(resolve => { release = resolve })
    const first = resource.refresh()
    assert.equal(resource.refresh(), first)
    await Promise.resolve()
    assert.equal(calls, 2)
    assert.equal(timers.size, 0)
    release(); await first
    barrier = Promise.resolve()
    for (const expected of [60000, 120000, 240000, 300000, 300000]) {
      failure = new Error('upstream unavailable')
      await assert.rejects(resource.refresh(), /upstream unavailable/)
      assert.equal([...timers.values()][0].delay, expected)
      now += expected
    }
    failure.retryAfterMs = 600000
    await assert.rejects(resource.refresh(), /upstream unavailable/)
    assert.equal([...timers.values()][0].delay, 600000)
    // Epoch seconds as Retry-After wait one day: Node and Bun run a longer timer after 1 ms.
    failure.retryAfterMs = 1796000000 * 1000
    await assert.rejects(resource.refresh(), /upstream unavailable/)
    assert.equal([...timers.values()][0].delay, 86400000)
    const far = new BackgroundRefresh('test-catalog', 300000, async () => {}, now + 2 ** 40)
    assert.ok([...timers.values()].some(timer => timer.delay === 2 ** 31 - 1))
    assert.ok([...timers.values()].every(timer => timer.delay <= 2 ** 31 - 1))
    far.dispose()
    failure = undefined
    await resource.refresh()
    assert.equal([...timers.values()][0].delay, 300000)
    stopBackgroundRefresh()
    assert.equal(timers.size, 0)
    resource.dispose()
    const prior = calls
    await resource.refresh()
    assert.equal(calls, prior)
  `
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', script], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  })
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
})

test('failures and recoveries say which kind of source they belong to, never which account or site', () => {
  const script = `
    import assert from 'node:assert/strict'
    import { config } from './src/config'
    import { formatLogDiagnostic } from './src/log'
    import { listTokenSources, tokenSourceFactories } from './src/token-source'
    import { buildTokenSourcesFromConfig } from './src/token-source-builtins'
    // Every kind the registry can build is in the log's allowlist; one that is not would vanish from the line.
    config.relays = { 'private-site': { api_key: 'k', base_url: 'https://gateway.test', protocol: 'openai' },
      'private-other': { api_key: 'k', base_url: 'https://gateway.test', protocol: 'anthropic' } }
    buildTokenSourcesFromConfig()
    const kinds = new Set([...tokenSourceFactories().map(factory => factory.kind), ...listTokenSources().map(source => source.kind)])
    assert.ok(kinds.has('relay-openai-dsh') && kinds.has('relay-anthropic-claude') && kinds.size >= 12)
    for (const kind of kinds) assert.equal(formatLogDiagnostic('x', { source: kind }), 'x source=' + kind)
    let status = 502
    globalThis.fetch = async () => status === 200 ? Response.json({ data: [{ id: 'm' }] }) : new Response('<html>', { status })
    const relay = listTokenSources().find(source => source.id === 'relay:private-other:claude')
    await assert.rejects(relay.refreshModels())
    status = 200
    await relay.refreshModels()
    process.exit(0)
  `
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', script], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  })
  const stderr = result.stderr.toString()
  expect(result.exitCode, result.stdout.toString() + stderr).toBe(0)
  expect(stderr.trim().split('\n').map(line => line.replace(/^\[[^\]]*\] /, ''))).toEqual([
    'model catalog refresh failed source=relay-anthropic-claude status=502 reason=server_error',
    'model catalog refresh recovered source=relay-anthropic-claude',
  ])
})

test('a catalog that answers with Retry-After is not asked again before that', () => {
  const script = `
    import assert from 'node:assert/strict'
    import { config } from './src/config'
    import { startBackgroundRefresh, stopBackgroundRefresh } from './src/background-refresh'
    import { getTokenSource } from './src/token-source'
    import { buildTokenSourcesFromConfig } from './src/token-source-builtins'
    config.token_sources = { glm: { api_key: 'k' }, 'dsh-glm': { api_key: 'k' }, deepseek: { api_key: 'k' }, 'deepseek-harness': { api_key: 'k' }, openrouter: { api_key: 'k' } }
    config.relays = { site: { api_key: 'k', base_url: 'https://gateway.test', protocol: 'anthropic' } }
    buildTokenSourcesFromConfig()
    globalThis.fetch = async () => Response.json({ error: { message: 'slow down' } }, { status: 429, headers: { 'retry-after': '3600' } })
    const timers = new Map()
    const real = globalThis.setTimeout
    for (const id of ['glm', 'dsh-glm', 'deepseek', 'openrouter', 'relay:site:claude']) {
      const source = getTokenSource(id)
      await assert.rejects(source.refreshModels(), /slow down/, id)
      const delays = []
      globalThis.setTimeout = (fn, delay) => { delays.push(delay); return { unref() {} } }
      startBackgroundRefresh(); stopBackgroundRefresh()
      globalThis.setTimeout = real
      timers.set(id, delays.filter(delay => delay > 3_590_000 && delay <= 3_600_000).length)
    }
    // Every source refreshed so far is due in an hour, the others still at once.
    assert.deepEqual([...timers.values()], [1, 2, 3, 4, 5])
    process.exit(0)
  `
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', script], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  })
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
})
