import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 配置模块在 import 时读取文件；子进程隔离模块 mock、真实配置与上游请求。
function runRelayConfig(initial: string, work: string): void {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-relay-config-'))
  const configFile = join(root, 'config.toml')
  writeFileSync(configFile, `[feishu]\napp_id = "test"\napp_secret = "test"\n${initial}`)
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    import { readFileSync } from 'node:fs'
    let rebuilds = 0, requests = 0
    mock.module(${JSON.stringify(join(import.meta.dir, 'token-source-builtins.ts'))}, () => ({
      buildTokenSourcesFromConfig: () => { rebuilds++; return 0 },
    }))
    mock.module(${JSON.stringify(join(import.meta.dir, 'relay-api.ts'))}, () => ({
      relayApiRoot: url => url.replace(/\\/+$/, ''),
      fetchRelayModels: async () => { requests++; return [{ id: 'model-a', display: 'Model A' }] },
    }))
    const { configureRelay, configureRelayBalance, saveRelayConfig } = await import(${JSON.stringify(join(import.meta.dir, 'relay-config.ts'))})
    const { serializeConfigUpdate } = await import(${JSON.stringify(join(import.meta.dir, 'token-source-config.ts'))})
    const { loadConfig } = await import(${JSON.stringify(join(import.meta.dir, 'config.ts'))})
    const configFile = ${JSON.stringify(configFile)}
    ${work}
  `
  try {
    const result = Bun.spawnSync({
      cmd: [process.execPath, '--eval', script],
      env: { ...process.env, LODESTAR_CONFIG: configFile },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const relay = { api_key: 'relay-key', base_url: 'https://gateway.test', protocol: 'openai' }

test('an uppercase site_id is refused before testing the endpoint or writing; it would break the Codex provider id', () => {
  runRelayConfig('', `
    const before = readFileSync(configFile, 'utf8')
    await assert.rejects(configureRelay('OpenAIProxy', ${JSON.stringify(relay)}), /小写/)
    assert.equal(requests, 0)
    assert.equal(readFileSync(configFile, 'utf8'), before)
    await configureRelay('openai-proxy.v2', ${JSON.stringify(relay)})
    assert.equal(loadConfig().relays['openai-proxy.v2'].api_key, 'relay-key')
  `)
})

test('a site_id whose Codex provider id another site already uses is refused before testing the endpoint or writing', () => {
  runRelayConfig(`[relay.foo-bar]\napi_key = "old"\nbase_url = "https://old.test"\nprotocol = "openai"\n`, `
    const before = readFileSync(configFile, 'utf8')
    await assert.rejects(configureRelay('foo.bar', ${JSON.stringify(relay)}), /「foo-bar」.*relay-foo-bar/)
    assert.equal(requests, 0)
    assert.equal(readFileSync(configFile, 'utf8'), before)
    // The site itself may be reconfigured, and a Claude-only site has no Codex provider id.
    await configureRelay('foo-bar', ${JSON.stringify(relay)})
    await configureRelay('foo.bar', ${JSON.stringify({ ...relay, protocol: 'anthropic' })})
    assert.equal(loadConfig().relays['foo.bar'].protocol, 'anthropic')
    // A colliding site written while the endpoint test ran is caught before the write.
    let release
    const blocker = serializeConfigUpdate(() => new Promise(resolve => { release = resolve }))
    const configured = configureRelay('foo_bar-', ${JSON.stringify(relay)})
    await new Promise(resolve => setTimeout(resolve, 20))
    saveRelayConfig('foo_bar', ${JSON.stringify(relay)})
    const written = readFileSync(configFile, 'utf8')
    release()
    await blocker
    await assert.rejects(configured, /「foo_bar」/)
    assert.equal(readFileSync(configFile, 'utf8'), written)
  `)
})

test('relay writes wait in the same queue as account source edits', () => {
  runRelayConfig('', `
    let release
    const blocker = serializeConfigUpdate(() => new Promise(resolve => { release = resolve }))
    const configured = configureRelay('demo', ${JSON.stringify(relay)})
    // The endpoint test finishes outside the queue; only the write waits behind the blocker.
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(requests, 1)
    const balance = configureRelayBalance('demo', '/abs/balance')
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.ok(!readFileSync(configFile, 'utf8').includes('[relay.demo]'))
    release()
    await blocker; await configured; await balance
    assert.deepEqual(loadConfig().relays.demo, { ...${JSON.stringify(relay)}, balance_script: '/abs/balance' })
    assert.equal(rebuilds, 2)
  `)
})

test('a caller revoked while its write waits in the queue leaves config and the registry untouched', () => {
  runRelayConfig('', `
    const before = readFileSync(configFile, 'utf8')
    let release, live = true
    const blocker = serializeConfigUpdate(() => new Promise(resolve => { release = resolve }))
    const configured = configureRelay('demo', ${JSON.stringify(relay)}, () => { if (!live) throw new Error('revoked') })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(requests, 1)
    live = false
    release()
    await blocker
    await assert.rejects(configured, /revoked/)
    assert.equal(readFileSync(configFile, 'utf8'), before)
    assert.equal(rebuilds, 0)
  `)
})

test('a rewrite keeps a quoted table name with ] and replaces a spaced header in place', () => {
  runRelayConfig('[ relay.demo ]\napi_key = "old"\n[projects."repo[wt]"]\ncwd = "/abs/repo[wt]"\n[notify]\nport = 9876\n', `
    saveRelayConfig('demo', ${JSON.stringify({ ...relay, display: 'Team\t"A" C:\\temp' })})
    const saved = readFileSync(configFile, 'utf8')
    assert.equal((saved.match(/relay\\.demo/g) || []).length, 1)
    assert.ok(saved.includes('[projects."repo[wt]"]\\ncwd = "/abs/repo[wt]"'))
    assert.ok(saved.includes('[notify]\\nport = 9876'))
    const loaded = loadConfig()
    assert.deepEqual(loaded.relays.demo, ${JSON.stringify({ ...relay, display: 'Team\t"A" C:\\temp' })})
    assert.ok(Object.values(loaded.projects).some(profile => profile.cwd === '/abs/repo[wt]'))
    assert.throws(() => saveRelayConfig('demo', { ...${JSON.stringify(relay)}, display: 'two\\nlines' }), /display 不能包含换行符/)
    assert.equal(readFileSync(configFile, 'utf8'), saved)
  `)
})
