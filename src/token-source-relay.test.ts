import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { buildRelayTokenSource, relayCodexProviderConflicts, relayCodexProviderId, relaySourceId } from './token-source-relay'

const originalFetch = globalThis.fetch

beforeEach(() => {
  globalThis.fetch = (async () => Response.json({ data: [
    { id: 'model-a', name: 'Model A' },
    { id: 'model-b', name: 'Model B', reasoning: { supported_efforts: ['high', 'medium'], default_effort: 'medium' } },
  ] })) as unknown as typeof fetch
})

afterEach(() => { globalThis.fetch = originalFetch })

describe('generic relay token sources', () => {
  test('anthropic endpoints expose a Claude source and scrub ambient credentials', async () => {
    const source = buildRelayTokenSource('site-a', {
      display: '站点 A', api_key: 'relay-key', base_url: 'https://gateway.test/v1', protocol: 'anthropic',
    }, 'claude')
    expect(source.id).toBe(relaySourceId('site-a', 'claude'))
    await source.refreshModels()
    expect(source.modelCatalogState?.status).toBe('ready')
    expect(source.models.map(model => model.model)).toEqual(['model-a', 'model-b'])
    const env = source.spawnEnv({ ANTHROPIC_API_KEY: 'old', ANTHROPIC_AUTH_TOKEN: 'old', ANTHROPIC_BASE_URL: 'old' }, 'model-a')
    expect(env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://gateway.test', ANTHROPIC_AUTH_TOKEN: 'relay-key', ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'model-a' })
  })

  test('openai endpoints create independent Codex and DSH views', async () => {
    const cfg = { display: 'OpenAI 站点', api_key: 'relay-key', base_url: 'https://gateway.test/v1', protocol: 'openai' }
    const codex = buildRelayTokenSource('site-b', cfg, 'codex')
    const dsh = buildRelayTokenSource('site-b', cfg, 'dsh')
    await codex.refreshModels()
    expect(codex.codexApiProvider?.baseUrl).toBe('https://gateway.test/v1')
    expect(codex.spawnEnv({ OPENAI_API_KEY: 'old' }, 'model-a')).toMatchObject({ LODESTAR_RELAY_API_KEY: 'relay-key' })
    expect(dsh.spawnEnv({ OPENAI_API_KEY: 'old' }, 'model-a')).toMatchObject({
      LODESTAR_DSH_PROVIDER: 'openai-relay', LODESTAR_DSH_OPENAI_API_KEY: 'relay-key',
      LODESTAR_DSH_BASE_URL: 'https://gateway.test/v1', LODESTAR_DSH_DEFAULT_MODEL: 'model-a',
    })
    expect(dsh.spawnEnv({ OPENAI_API_KEY: 'old' }, 'model-a').OPENAI_API_KEY).toBeUndefined()
  })

  test('invalid relay addresses stay disabled and expose a diagnostic', () => {
    const source = buildRelayTokenSource('bad', { api_key: 'key', base_url: 'not a url', protocol: 'openai' }, 'codex')
    expect(source.enabled).toBe(false)
    expect(source.modelCatalogState?.error).toContain('中转站地址')
  })

  test('site ids that map to one Codex provider id are collisions; the recorded mapping itself is unchanged', () => {
    const long = 'x'.repeat(42)
    expect(relayCodexProviderId('my-relay')).toBe('relay-my-relay')
    expect(relayCodexProviderId('foo.bar')).toBe('relay-foo-bar')
    expect(relayCodexProviderId(`${long}-a`)).toBe(`relay-${long}`)
    const openai = { api_key: 'key', base_url: 'https://gateway.test', protocol: 'openai' }
    const conflicts = relayCodexProviderConflicts({
      'foo.bar': openai, 'foo-bar': openai, foo_bar: openai, [`${long}-a`]: openai, [`${long}-b`]: openai,
      // A Claude-only site has no Codex view, so its provider id is never used.
      'foo-bar.': { ...openai, protocol: 'anthropic' },
    })
    expect(Object.fromEntries(conflicts)).toEqual({
      'foo.bar': ['foo-bar'], 'foo-bar': ['foo.bar'], [`${long}-a`]: [`${long}-b`], [`${long}-b`]: [`${long}-a`],
    })
  })

  test('a colliding Codex view fails naming the other site and cannot start, while its DSH view stays usable', async () => {
    let requests = 0
    globalThis.fetch = (async () => { requests++; return Response.json({ data: [{ id: 'model-a' }] }) }) as unknown as typeof fetch
    const cfg = { api_key: 'relay-key', base_url: 'https://gateway.test/v1', protocol: 'openai' }
    const codex = buildRelayTokenSource('foo.bar', cfg, 'codex', undefined, ['foo-bar'])
    expect(codex.codexApiProvider?.id).toBe('relay-foo-bar')
    for (const refresh of [false, true]) {
      if (refresh) await codex.refreshModels()
      expect(codex.modelCatalogState?.status).toBe('failed')
      expect(codex.modelCatalogState?.error).toContain('「foo-bar」')
      expect(codex.modelCatalogState?.error).toContain('relay-foo-bar')
    }
    expect(requests).toBe(0)
    expect(codex.models).toEqual([])
    expect(() => codex.spawnEnv({}, 'model-a')).toThrow('「foo-bar」')
    const dsh = buildRelayTokenSource('foo.bar', cfg, 'dsh', async () => [], ['foo-bar'])
    await dsh.refreshModels()
    expect(dsh.modelCatalogState?.status).toBe('ready')
  })
})

test('the registry fails every colliding Codex view, leaves the other views alone and recovers once the collision is gone', () => {
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', `
    import assert from 'node:assert/strict'
    const { config } = await import('./src/config')
    const registry = await import('./src/token-source')
    const { buildTokenSourcesFromConfig } = await import('./src/token-source-builtins')
    const openai = { api_key: 'relay-key', base_url: 'https://gateway.test', protocol: 'openai' }
    config.relays = { 'foo.bar': openai, 'foo-bar': openai, solo: openai, 'foo-bar.': { ...openai, protocol: 'anthropic' } }
    buildTokenSourcesFromConfig()
    const state = id => registry.getTokenSource(id)?.modelCatalogState
    assert.equal(state('relay:foo.bar:codex').status, 'failed')
    assert.match(state('relay:foo.bar:codex').error, /「foo-bar」/)
    assert.match(state('relay:foo-bar:codex').error, /「foo[.]bar」/)
    for (const id of ['relay:foo.bar:dsh', 'relay:foo-bar:dsh', 'relay:solo:codex', 'relay:foo-bar.:claude']) assert.equal(state(id)?.status, 'idle', id)
    // The collision is part of the cached view's identity: removing the other site rebuilds this one.
    delete config.relays['foo-bar']
    buildTokenSourcesFromConfig()
    assert.equal(state('relay:foo.bar:codex').status, 'idle')
    assert.equal(state('relay:foo.bar:codex').error, undefined)
  `], { stdout: 'pipe', stderr: 'pipe' })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
})
