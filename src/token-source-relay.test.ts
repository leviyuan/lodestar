import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cachedTokenSource, disposeCachedTokenSource } from './token-source-cache'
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

  test('a Codex view never offers persistent mode, not even when the site declares it', async () => {
    globalThis.fetch = (async () => Response.json({ data: [
      { id: 'declared', reasoning: { supported_efforts: ['high', 'ultra', 'persistent'], default_effort: 'persistent' } },
      { id: 'silent' },
    ] })) as unknown as typeof fetch
    const source = buildRelayTokenSource('site-persistent', {
      api_key: 'relay-key', base_url: `https://${crypto.randomUUID()}.test/v1`, protocol: 'openai', custom_models: 'added-by-hand',
    }, 'codex')
    await source.refreshModels()
    expect(source.models.map(({ model, efforts, defaultEffort }) => [model, efforts, defaultEffort])).toEqual([
      ['declared', ['high', 'ultra'], 'high'],
      ['silent', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], 'medium'],
      ['added-by-hand', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], 'medium'],
    ])
  })

  test('a DSH view shows the native names and efforts and starts DSH again only when the site lists another model', async () => {
    const starts: string[] = []
    const query = async (opts: { env: Record<string, string | undefined> }) => {
      starts.push(opts.env.LODESTAR_DSH_MODELS!)
      return JSON.parse(opts.env.LODESTAR_DSH_MODELS!).map((model: string) => ({
        model, display: `原生 ${model}`, efforts: ['high', 'max'], defaultEffort: 'high', isDefault: false, contextWindow: 200_000,
      }))
    }
    const site = `site-${crypto.randomUUID()}`
    // The registry builds a new source for every refresh.
    const refreshed = async () => {
      const dsh = buildRelayTokenSource(site, { api_key: 'relay-key', base_url: 'https://gateway.test/v1', protocol: 'openai' }, 'dsh', query as any)
      await dsh.refreshModels()
      expect(dsh.modelCatalogState?.status).toBe('ready')
      return dsh.models.map(model => [model.model, model.display, model.efforts, model.defaultEffort])
    }
    const first = await refreshed()
    expect(first).toEqual([
      ['model-a', '原生 model-a', ['high', 'max'], 'high'], ['model-b', '原生 model-b', ['high', 'max'], 'high'],
    ])
    expect(await refreshed()).toEqual(first)
    expect(starts).toEqual(['["model-a","model-b"]'])
    globalThis.fetch = (async () => Response.json({ data: [{ id: 'model-c' }] })) as unknown as typeof fetch
    expect(await refreshed()).toEqual([['model-c', '原生 model-c', ['high', 'max'], 'high']])
    expect(starts).toEqual(['["model-a","model-b"]', '["model-c"]'])
  })

  describe('model order', () => {
    /** Refreshes the way the registry does: a new source every time, the same site. */
    const site = (list: () => string[]) => {
      let requests = 0
      globalThis.fetch = (async () => { requests++; return Response.json({ data: list().map(id => ({ id })) }) }) as unknown as typeof fetch
      const base_url = `https://${crypto.randomUUID()}.test`
      return {
        requests: () => requests,
        async refresh() {
          const source = buildRelayTokenSource('site', { api_key: 'relay-key', base_url, protocol: 'anthropic', custom_models: 'a-custom' }, 'claude')
          await source.refreshModels()
          return { models: source.models.map(model => model.model), default: source.defaultModel }
        },
      }
    }

    test('a site that lists its models in another order every time is sorted by name from the first load on', async () => {
      let listed = ['m-2', 'm-3', 'm-1']
      const h = site(() => listed = [...listed.slice(1), listed[0]!])
      const first = await h.refresh()
      expect(first).toEqual({ models: ['m-1', 'm-2', 'm-3', 'a-custom'], default: 'm-1' })
      expect(h.requests()).toBe(2)
      for (let round = 0; round < 3; round++) expect(await h.refresh()).toEqual(first)
      expect(h.requests()).toBe(5)
      listed = ['m-4', 'm-3', 'm-0', 'm-1']
      expect((await h.refresh()).models).toEqual(['m-0', 'm-1', 'm-3', 'm-4', 'a-custom'])
    })

    test('a site with an order of its own keeps it, also when models come and go', async () => {
      let listed = ['opus', 'sonnet', 'haiku']
      const h = site(() => listed)
      expect(await h.refresh()).toEqual({ models: ['opus', 'sonnet', 'haiku', 'a-custom'], default: 'opus' })
      listed = ['opus-new', 'opus', 'haiku', 'flash']
      expect(await h.refresh()).toEqual({ models: ['opus-new', 'opus', 'haiku', 'flash', 'a-custom'], default: 'opus-new' })
      listed = ['opus', 'haiku']
      expect(await h.refresh()).toEqual({ models: ['opus', 'haiku', 'a-custom'], default: 'opus' })
    })

    test('the extra first read may fail without failing the catalog', async () => {
      let requests = 0
      globalThis.fetch = (async () => ++requests === 1 ? Response.json({ data: [{ id: 'b' }, { id: 'a' }] })
        : new Response('busy', { status: 503 })) as unknown as typeof fetch
      const source = buildRelayTokenSource('site', { api_key: 'relay-key', base_url: `https://${crypto.randomUUID()}.test`, protocol: 'anthropic' }, 'claude')
      await source.refreshModels()
      expect(source.modelCatalogState?.status).toBe('ready')
      expect(source.models.map(model => model.model)).toEqual(['b', 'a'])
      expect(requests).toBe(2)
    })
  })

  test('the Codex and DSH views of one site read its catalog once per refresh, a new Key reads again', async () => {
    const keys: string[] = []
    globalThis.fetch = (async (_input: unknown, init: RequestInit) => {
      keys.push(new Headers(init.headers).get('authorization')!)
      await Bun.sleep(1)
      return Response.json({ data: [{ id: 'model-a' }] })
    }) as unknown as typeof fetch
    const base_url = `https://${crypto.randomUUID()}.test`
    const refresh = async (api_key: string) => {
      const views = (['codex', 'dsh'] as const).map(agent => buildRelayTokenSource('site', { api_key, base_url, protocol: 'openai' }, agent, async () => []))
      await Promise.all(views.map(view => view.refreshModels()))
      expect(views.map(view => [view.modelCatalogState?.status, view.models.map(model => model.model)])).toEqual([['ready', ['model-a']], ['ready', ['model-a']]])
    }
    await refresh('one')
    expect(keys.splice(0)).toEqual(['Bearer one', 'Bearer one'])
    await refresh('one')
    expect(keys.splice(0)).toEqual(['Bearer one'])
    await Promise.all([refresh('one'), refresh('two')])
    expect(keys.sort()).toEqual(['Bearer one', 'Bearer two'])
  })

  test.each([
    ['a top-level message', 401, { message: '无效的令牌' }],
    ['error.message', 401, { error: { message: '无效的令牌', type: 'new_api_error' } }],
    ['HTTP 200 with an error code', 200, { success: false, code: 401, message: '无效的令牌', data: null }],
  ])('a revoked key shows the site as failed when it reports %s', async (_shape, status, body) => {
    const cfg = { protocol: 'anthropic', base_url: `https://${crypto.randomUUID()}.test`, api_key: 'relay-key' }
    const source = cachedTokenSource(() => buildRelayTokenSource('revoked', cfg, 'claude'), {}, cfg.base_url, 'same')
    try {
      await source.refreshModels()
      expect(source.modelCatalogState?.status).toBe('ready')
      globalThis.fetch = (async () => Response.json(body, { status })) as unknown as typeof fetch
      await expect(source.refreshModels()).rejects.toThrow('无效的令牌')
      expect(source.modelCatalogState?.status).toBe('failed')
      expect(source.modelCatalogState?.error).toStartWith('认证失败')
      expect(source.models).toEqual([])
      expect((await source.readUsage()).state).toBe('no_credentials')
    } finally { disposeCachedTokenSource(source) }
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

test('scheduled refreshes and config changes do not start DSH again while a site lists the same models', () => {
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', `
    import assert from 'node:assert/strict'
    import { mock } from 'bun:test'
    const runtime = await import('./src/dsh-runtime')
    const { declaredDshCatalog } = runtime
    const starts = []
    const query = async ({ env }) => {
      const models = JSON.parse(env.LODESTAR_DSH_MODELS)
      starts.push([env.LODESTAR_DSH_PROVIDER, ...models].join(' '))
      return models.map(model => ({ model, display: model, efforts: ['high'], defaultEffort: 'high', isDefault: false, contextWindow: null }))
    }
    mock.module('./src/dsh-runtime', () => ({ ...runtime, declaredDshCatalog: (id, env) => declaredDshCatalog(id, env, query) }))
    // This site lists its models in another order on every request.
    let listed = ['model-a', 'model-b', 'model-c']
    globalThis.fetch = async input => {
      if (!String(input).includes('gateway.test')) return Response.json({ data: [{ id: 'glm-5.3' }] })
      listed = [...listed.slice(1), listed[0]]
      return Response.json({ data: listed.map(id => ({ id })) })
    }
    const { config } = await import('./src/config')
    const registry = await import('./src/token-source')
    const { buildTokenSourcesFromConfig } = await import('./src/token-source-builtins')
    config.token_sources = { 'dsh-glm': { api_key: 'glm-key' } }
    config.relays = { site: { api_key: 'relay-key', base_url: 'https://gateway.test', protocol: 'openai' } }
    const refresh = async () => {
      for (const id of ['dsh-glm', 'relay:site:dsh']) {
        const source = registry.getTokenSource(id)
        await source.refreshModels()
        assert.equal(source.modelCatalogState.status, 'ready', id + ' ' + source.modelCatalogState.error)
      }
    }
    buildTokenSourcesFromConfig()
    for (let round = 0; round < 3; round++) await refresh()
    assert.deepEqual(starts, ['zai-coding-cn glm-5.3', 'openai-relay model-a model-b model-c'])
    config.relays = { site: { ...config.relays.site, display: '新名字' } }
    buildTokenSourcesFromConfig()
    await refresh()
    assert.equal(starts.length, 2)
    listed = [...listed, 'model-d']
    await refresh()
    assert.equal(starts.length, 3)
    assert.match(starts[2], /model-d/)
    process.exit(0)
  `], { stdout: 'pipe', stderr: 'pipe' })
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
})
