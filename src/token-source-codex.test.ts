import { expect, test } from 'bun:test'
import { codexUsageToUnified } from './token-source-codex'
import { consoleUnifiedUsageContent, consoleUsageElement, unifiedUsageSummary } from './cards/console'
import type { UsageSnapshot } from './usage'

test('Plus unified quota preserves absent windows and missing fields in returned windows', () => {
  const snapshot = codexUsageToUnified({ state: 'ok', subscriptionType: 'plus', fetchedAt: 1,
    fiveHour: null, weekly: { percent: 20, resetsAt: null },
  })
  expect(snapshot.windows).toEqual([{ kind: 'weekly', label: '周配额', percent: 20, resetsAt: null }])
  const content = consoleUnifiedUsageContent(snapshot)
  expect(content).toContain('20%')
  expect(content).not.toMatch(/5h|满窗/)
  const missing = codexUsageToUnified({ state: 'ok', subscriptionType: 'plus', fetchedAt: 1,
    fiveHour: { percent: null, resetsAt: null }, weekly: null,
  })
  expect(missing.windows).toEqual([{ kind: 'fiveHour', label: '5h 窗口', percent: null, resetsAt: null }])
  expect(consoleUnifiedUsageContent(missing)).toContain('MISS')
  expect(codexUsageToUnified({ state: 'network', reason: 'quota read failed' }))
    .toMatchObject({ state: 'network', windows: [], reason: 'quota read failed' })
})

test('Codex quota displays only main windows, regardless of model-specific buckets', () => {
  const main = {
    limitId: 'codex', limitName: null,
    fiveHour: { percent: 0, resetsAt: null }, weekly: { percent: 24, resetsAt: null },
  }
  const snapshot: Extract<UsageSnapshot, { state: 'ok' }> = {
    state: 'ok', fiveHour: main.fiveHour, weekly: main.weekly, resetCredits: 2, fetchedAt: 1,
    defaultLimitId: 'codex', buckets: [
      { limitId: 'codex_bengalfox', limitName: 'GPT-5.3-Codex-Spark',
        fiveHour: { percent: 11, resetsAt: null }, weekly: { percent: 25, resetsAt: null } },
      main,
      { limitId: 'another-model', limitName: 'Another model', fiveHour: { percent: 99, resetsAt: null }, weekly: null },
    ],
  }
  for (const fiveHour of [main.fiveHour, null]) {
    const unified = codexUsageToUnified({ ...snapshot, fiveHour })
    expect(unified.windows.map(w => [w.kind, w.percent])).toEqual(fiveHour ? [['fiveHour', 0], ['weekly', 24]] : [['weekly', 24]])
    expect(unified.resetCredits).toBe(2)
    for (const content of [consoleUnifiedUsageContent(unified), unifiedUsageSummary(unified),
      JSON.stringify(consoleUsageElement({ sessionName: 'test', status: 'idle', account: { id: 'codex:default', label: 'Codex·默认', usage: unified } }))]) {
      expect(content).toContain('24%')
      expect(content).not.toMatch(/Spark|5\.3|bengalfox|Another model|11%|25%|99%/)
    }
  }
  // Missing main quota stays MISS; auxiliary meters cannot stand in for it.
  const missing = codexUsageToUnified({ ...snapshot, fiveHour: null, weekly: null })
  expect(missing.windows).toEqual([])
  expect(unifiedUsageSummary(missing)).toBe('额度 MISS · 积分 MISS')
  expect(snapshot.buckets).toHaveLength(3)
  expect(snapshot.buckets![0].fiveHour?.percent).toBe(11)
})

test('native default auth works without auth.json while missing named credentials remain isolated', () => {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    let authorized = true
    const calls = []
    mock.module('./src/token-source-models', () => ({ fetchCodexModels: async id => {
      calls.push(id)
      if (!authorized) throw Object.assign(new Error('not authenticated'), { code: 'CODEX_AUTH_MISSING' })
      return [{ model: 'test-model', display: 'Test', efforts: ['high'], defaultEffort: 'high' }]
    } }))
    const { codexAccounts } = await import('./src/codex-accounts')
    const { tokenSourceFactories } = await import('./src/token-source')
    await import('./src/token-source-codex')
    const source = tokenSourceFactories().find(f => f.kind === 'codex-subscription').build({})
    await source.refreshModels()
    assert.equal(source.enabled, true)
    assert.equal(source.modelCatalogState.status, 'ready')
    const named = codexAccounts.ensure('not-logged-in')
    const extra = source.forAccount(named.id)
    await extra.refreshModels()
    assert.equal(extra.enabled, false)
    assert.equal(extra.models.length, 0)
    assert.deepEqual(calls, ['default'])
    authorized = false
    await source.refreshModels()
    assert.equal(source.enabled, false)
    assert.equal(source.modelCatalogState.status, 'disabled')
    assert.equal(source.models.length, 0)
  `
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', script], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  })
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
})

test('devices that never installed or never logged into Codex omit Codex·默认 from account usage while keeping configured failures visible', () => {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    import { writeFileSync, unlinkSync } from 'node:fs'
    import { join } from 'node:path'

    const logs = []
    const log = await import('./src/log')
    mock.module('./src/log', () => ({ ...log, logError: label => logs.push(label) }))
    const { sentTexts, sentCards } = await import('./src/feishu-test-mock')
    let modelBehavior = 'auth_missing'
    let modelCalls = 0
    let usageCalls = 0
    const actualUsage = await import('./src/usage')
    mock.module('./src/usage', () => ({
      ...actualUsage,
      readUsage: async id => {
        usageCalls++
        if (modelBehavior === 'ok') {
          const snap = { state: 'ok', subscriptionType: 'pro', fetchedAt: Date.now(),
            fiveHour: { percent: 10, resetsAt: null }, weekly: { percent: 25, resetsAt: null }, resetCredits: 0 }
          return snap
        }
        return { state: 'network', reason: 'unexpected cold usage probe for ' + id }
      },
    }))
    const actualModels = await import('./src/token-source-models')
    mock.module('./src/token-source-models', () => ({
      ...actualModels,
      fetchCodexModels: async () => {
        modelCalls++
        if (modelBehavior === 'auth_missing') {
          throw Object.assign(new Error('Codex 订阅未登录；发送 codex-login 或 codex-login 备注完成授权'), { code: 'CODEX_AUTH_MISSING', accountConfirmed: false })
        }
        if (modelBehavior === 'probe_crash') {
          const err = new Error('codex app-server exited code=1 signal=null; pending initialize id=1')
          Object.defineProperty(err, 'accountConfirmed', { value: false, configurable: true })
          throw err
        }
        if (modelBehavior === 'catalog_503_after_auth') {
          const err = new Error('Codex 模型查询失败（已尝试 3 次）：HTTP 503')
          Object.defineProperty(err, 'accountConfirmed', { value: true, configurable: true })
          throw err
        }
        return [{ model: 'gpt-5.6-sol', display: 'GPT-5.6', efforts: ['high'], defaultEffort: 'high' }]
      },
    }))

    const { config } = await import('./src/config')
    config.token_sources = {
      glm: { auth_token: '', base_url: '' },
      openrouter: { api_key: 'or-test-key' },
      'claude-sub': { enabled: false },
    }
    globalThis.fetch = async url => {
      if (String(url).includes('/credits')) {
        return Response.json({ data: { total_credits: 10, total_usage: 2 } })
      }
      return Response.json({ data: [{
        id: 'google/gemini-3.8-flash', name: 'Gemini 3.8 Flash',
        architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'],
      }] })
    }

    const registry = await import('./src/token-source')
    const { buildTokenSourcesFromConfig } = await import('./src/token-source-builtins')
    const { refreshTokenSourceUsage } = await import('./src/token-source-cache')
    const { readAllAccountUsage } = await import('./src/account-usage')
    const { onTokenSourceEnable } = await import('./src/token-source-setup')
    const { codexAccounts } = await import('./src/codex-accounts')

    // 1. Fresh device where \`lodestar setup\` skipped Codex (no installed codex runtime).
    const savedRuntime = process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT
    delete process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT
    buildTokenSourcesFromConfig()
    await registry.refreshAllTokenSourceModels()
    await Promise.allSettled(registry.listTokenSourceAccounts().map(refreshTokenSourceUsage))
    assert.equal(registry.getTokenSource('codex-sub').enabled, false)
    assert.equal(registry.getTokenSource('codex-sub').modelCatalogState.status, 'disabled')
    assert.equal(modelCalls, 0)
    assert.equal(usageCalls, 0)
    assert.ok(!logs.some(label => label.startsWith('codex model catalog')))
    assert.deepEqual((await readAllAccountUsage()).map(row => row.label), ['OpenRouter'])
    assert.deepEqual(await actualUsage.readUsageForDisplay('default'),
      { state: 'network', reason: 'Codex 未安装；发送 codex-login 会自动安装并登录' })
    await onTokenSourceEnable({ chatId: 'test-chat' }, 'codex-sub')
    assert.equal(sentTexts.length, 0)
    assert.match(JSON.stringify(sentCards.at(-1)), /本机还没有 Codex。发送 codex-login 会先自动安装/)
    assert.equal(modelCalls, 0)

    // 1b. Codex was installed meanwhile but nobody signed in: the cached reason still says "not installed" for up to two
    //     hours, so the button checks again and names the login that is really missing.
    process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT = savedRuntime
    assert.match(registry.getTokenSource('codex-sub').modelCatalogState.error, /未安装/)
    await onTokenSourceEnable({ chatId: 'test-chat' }, 'codex-sub')
    assert.equal(modelCalls, 1)
    assert.equal(sentTexts.length, 0)
    assert.match(JSON.stringify(sentCards.at(-1)), /Codex 还没有登录。发送 codex-login，按卡片提示/)
    assert.doesNotMatch(JSON.stringify(sentCards.at(-1)), /安装/)
    delete process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT
    modelCalls = 0
    sentCards.length = 0

    // 2. Device where \`lodestar update\` installed codex runtime, but user never logged into Codex.
    process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT = savedRuntime
    buildTokenSourcesFromConfig()
    await registry.refreshAllTokenSourceModels()
    await Promise.allSettled(registry.listTokenSourceAccounts().map(refreshTokenSourceUsage))
    assert.equal(modelCalls, 1)
    assert.equal(usageCalls, 0)
    assert.equal(registry.getTokenSource('codex-sub').enabled, false)
    assert.deepEqual((await readAllAccountUsage()).map(row => row.label), ['OpenRouter'])
    assert.deepEqual(await actualUsage.readUsageForDisplay('default'), { state: 'no_credentials' })
    await registry.refreshAllTokenSourceModels()
    assert.equal(usageCalls, 0)
    assert.ok(!logs.includes('codex model catalog authentication missing'))
    await onTokenSourceEnable({ chatId: 'test-chat' }, 'codex-sub')
    assert.equal(sentCards.length, 1)

    // 2b. A failed check is shown with its own reason, and signing in outside Lodestar is noticed on the next click.
    modelBehavior = 'probe_crash'
    await onTokenSourceEnable({ chatId: 'test-chat' }, 'codex-sub')
    assert.ok(logs.includes('codex model catalog probe failed'))
    assert.match(sentTexts.at(-1), /当前不可用.*exited code=1[\\s\\S]*再点一次「启」/)
    modelBehavior = 'ok'
    await onTokenSourceEnable({ chatId: 'test-chat' }, 'codex-sub')
    assert.match(sentTexts.at(-1), /已启用/)
    assert.equal(sentCards.length, 1)
    // Back to a signed-out device for the cases below.
    await new Promise(resolve => setTimeout(resolve, 20))
    modelBehavior = 'auth_missing'
    await registry.refreshAllTokenSourceModels()
    assert.equal(registry.getTokenSource('codex-sub').enabled, false)
    assert.equal(logs.filter(label => label === 'codex model catalog authentication missing').length, 1)
    usageCalls = 0

    // Non-credential config edits keep codex-sub disabled instead of resurrecting Codex·默认 MISS.
    config.token_sources['codex-sub'] = { display: 'Codex' }
    buildTokenSourcesFromConfig()
    assert.equal(registry.getTokenSource('codex-sub').enabled, false)
    assert.deepEqual((await readAllAccountUsage()).map(row => row.label), ['OpenRouter'])

    // 3. Unauthenticated machine where app-server probe fails before confirming an account still omits Codex·默认.
    codexAccounts.recordLogin('default', {})
    modelBehavior = 'probe_crash'
    buildTokenSourcesFromConfig()
    await registry.refreshAllTokenSourceModels()
    await Promise.allSettled(registry.listTokenSourceAccounts().map(refreshTokenSourceUsage))
    assert.equal(registry.getTokenSource('codex-sub').enabled, false)
    assert.equal(usageCalls, 0)
    assert.deepEqual((await readAllAccountUsage()).map(row => row.label), ['OpenRouter'])
    assert.match((await actualUsage.readUsageForDisplay('default')).reason, /exited code=1/)

    // 3b. When the user later logs in and a background catalog refresh transitions disabled -> ready,
    //     quota refresh is triggered immediately without waiting another 2h cycle.
    modelBehavior = 'ok'
    await registry.refreshAllTokenSourceModels()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(registry.getTokenSource('codex-sub').enabled, true)
    assert.equal(usageCalls, 1)

    // 4. Keyring-authenticated user: once ready, a transient probe crash does not hide the source;
    //    and if account/read confirmed ChatGPT before model/list 503s, Codex remains enabled as MISS.
    modelBehavior = 'probe_crash'
    await registry.refreshAllTokenSourceModels()
    assert.equal(registry.getTokenSource('codex-sub').enabled, true)
    assert.equal(registry.getTokenSource('codex-sub').modelCatalogState.status, 'ready')

    codexAccounts.recordLogin('default', {})
    modelBehavior = 'catalog_503_after_auth'
    buildTokenSourcesFromConfig()
    await registry.refreshAllTokenSourceModels()
    assert.equal(registry.getTokenSource('codex-sub').enabled, true)
    assert.equal(registry.getTokenSource('codex-sub').modelCatalogState.status, 'failed')

    // 5. API-key-only or empty auth.json does NOT count as a ChatGPT subscription, whereas a real
    //    subscription tokens file (or corrupted auth.json) keeps surfacing probe failures as Codex·默认 MISS.
    const authPath = join(codexAccounts.home('default'), 'auth.json')
    try {
      for (const nonSub of ['{"auth_mode":"apikey","OPENAI_API_KEY":"sk-test"}', '{"tokens":null}', '{}']) {
        codexAccounts.recordLogin('default', {})
        writeFileSync(authPath, nonSub)
        modelBehavior = 'probe_crash'
        buildTokenSourcesFromConfig()
        await registry.refreshAllTokenSourceModels()
        assert.equal(registry.getTokenSource('codex-sub').enabled, false, nonSub)
        assert.deepEqual((await readAllAccountUsage()).map(row => row.label), ['OpenRouter'])
      }
      for (const subOrBroken of ['{"tokens":{"account_id":"acct-1"}}', '{corrupt-json']) {
        codexAccounts.recordLogin('default', {})
        writeFileSync(authPath, subOrBroken)
        modelBehavior = 'probe_crash'
        buildTokenSourcesFromConfig()
        await registry.refreshAllTokenSourceModels()
        assert.equal(registry.getTokenSource('codex-sub').enabled, true, subOrBroken)
        assert.deepEqual((await readAllAccountUsage()).map(row => row.label), ['Codex·默认', 'OpenRouter'])
      }
    } finally {
      unlinkSync(authPath)
    }
  `
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', script], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  })
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
})

test('a dead login stays visible as its own account and names the command that repairs it', () => {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    import { mkdirSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    const NATIVE = 'Codex 模型查询失败（已尝试 1 次）：Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again. (code -32603)'
    let failure
    const models = await import('./src/token-source-models')
    mock.module('./src/token-source-models', () => ({ ...models, fetchCodexModels: async () => {
      if (failure) throw failure
      return [{ model: 'test-model', display: 'Test', efforts: ['high'], defaultEffort: 'high' }]
    } }))
    const { config } = await import('./src/config')
    config.token_sources = { glm: { auth_token: '', base_url: '' }, 'claude-sub': { enabled: false } }
    const { codexAccounts } = await import('./src/codex-accounts')
    const registry = await import('./src/token-source')
    const { buildTokenSourcesFromConfig } = await import('./src/token-source-builtins')
    const { readUsageForDisplay } = await import('./src/usage')
    const { readAllAccountUsage } = await import('./src/account-usage')
    const named = codexAccounts.ensure('工作 Pro')
    for (const id of ['default', named.id]) {
      mkdirSync(codexAccounts.home(id), { recursive: true })
      writeFileSync(join(codexAccounts.home(id), 'auth.json'), '{"tokens":{"account_id":"acct"}}')
    }
    buildTokenSourcesFromConfig()
    const source = id => registry.getTokenSourceForAccount('codex-sub', id)
    const refresh = () => Promise.allSettled([source('default').refreshModels(), source(named.id).refreshModels()])
    // Both shapes a finished login has: the native verdict, and an account that reads back empty although it is saved.
    for (const [error, detail] of [[new Error(NATIVE), NATIVE],
      [Object.assign(new Error('Codex 读不到已保存的登录'), { code: 'CODEX_LOGIN_EXPIRED' }), 'Codex 读不到已保存的登录']]) {
      failure = undefined
      await refresh()
      assert.equal(source(named.id).modelCatalogState.status, 'ready')
      failure = error
      await refresh()
      for (const [id, command] of [['default', 'codex-login'], [named.id, 'codex-login 工作 Pro']]) {
        assert.equal(source(id).enabled, true)
        const reason = '登录已失效，发送 ' + command + ' 重新登录（' + detail + '）'
        assert.equal(source(id).modelCatalogState.status, 'failed')
        assert.equal(source(id).modelCatalogState.error, reason)
        assert.equal(source(id).models.length, 0)
        assert.deepEqual(await readUsageForDisplay(id), { state: 'auth_failed', reason })
      }
      const rows = await readAllAccountUsage()
      assert.deepEqual(rows.map(row => [row.label, row.usage.state, row.usage.loginExpired, row.usage.reason]), [
        ['Codex·默认', 'no_credentials', true, '登录已失效，发送 codex-login 重新登录（' + detail + '）'],
        ['Codex·工作 Pro', 'no_credentials', true, '登录已失效，发送 codex-login 工作 Pro 重新登录（' + detail + '）'],
      ])
    }
    // Any other failure is no verdict on the login.
    failure = new Error('Codex 模型查询失败（已尝试 3 次）：HTTP 503')
    codexAccounts.recordLogin(named.id, null)
    buildTokenSourcesFromConfig()
    await assert.rejects(source(named.id).refreshModels(), /HTTP 503/)
    assert.equal(source(named.id).modelCatalogState.error, failure.message)
    assert.equal((await readUsageForDisplay(named.id)).state, 'network')
    process.exit(0)
  `
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', script], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  })
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
})

test('native relogin retires the previous account catalog and cached email immediately', () => {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    let model = 'old-account-model'
    mock.module('./src/token-source-models', () => ({ fetchCodexModels: async () => [
      { model, display: model, efforts: ['high'], defaultEffort: 'high' },
    ] }))
    const { codexAccounts } = await import('./src/codex-accounts')
    const { tokenSourceFactories } = await import('./src/token-source')
    const { observeCodexAccountEmail, peekCodexAccountEmail } = await import('./src/codex-account-info')
    const { cachedTokenSource, disposeCachedTokenSource } = await import('./src/token-source-cache')
    const { withModelVisibility } = await import('./src/token-source-visibility')
    await import('./src/token-source-codex')
    const factory = tokenSourceFactories().find(f => f.kind === 'codex-subscription')
    const create = () => withModelVisibility(factory.build({}), {})
    const original = cachedTokenSource(create, {}, 'codex', 'same-settings')
    await original.refreshModels()
    const oldRevision = codexAccounts.revision('default')
    observeCodexAccountEmail('default', { type: 'chatgpt', email: 'old@example.test' }, oldRevision)
    codexAccounts.recordLogin('default', { email: 'new@example.test' })
    const replacement = cachedTokenSource(create, {}, 'codex', 'same-settings', original)
    disposeCachedTokenSource(original)
    assert.notEqual(replacement, original)
    assert.deepEqual(replacement.models, [])
    assert.equal(replacement.modelCatalogState.status, 'idle')
    assert.equal(peekCodexAccountEmail('default'), undefined)
    observeCodexAccountEmail('default', { type: 'chatgpt', email: 'late@example.test' }, oldRevision)
    assert.equal(peekCodexAccountEmail('default'), undefined)
    model = 'new-account-model'
    await replacement.refreshModels()
    assert.deepEqual(replacement.models.map(entry => entry.model), [model])
    disposeCachedTokenSource(replacement)
  `
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', script], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  })
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
})
