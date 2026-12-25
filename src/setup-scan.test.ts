import { expect, test } from 'bun:test'

/** 在子进程里跑整个向导：回答提问、替换网络和终端，收集输出。`answers` 之外的提问直接报错。 */
const HARNESS = `
  import assert from 'node:assert/strict'
  import { EventEmitter } from 'node:events'
  import { existsSync, readFileSync, unlinkSync } from 'node:fs'
  import { gunzipSync } from 'node:zlib'
  import * as cp from 'node:child_process'
  import { mock } from 'bun:test'

  const CONFIG = process.env.LODESTAR_CONFIG
  const opened = []
  mock.module('node:child_process', () => ({ ...cp, spawn(command, args) {
    opened.push(args.at(-1))
    return Object.assign(new EventEmitter(), { unref() {} })
  } }))
  mock.module('./src/agent-updates', () => ({ updateAgentRuntime: async () => {}, agentBin: () => '/test/claude' }))

  const output = []
  console.log = (...args) => output.push(args.join(' '))
  const printed = () => output.join('\\n').replace(/\\x1b\\[[0-9;]*m/g, '')

  let answers = {}
  // 每次开始等扫码时输入一行；输完就安静等着。
  const typed = []
  const { Interface } = await import('node:readline/promises')
  const { on } = Interface.prototype
  Interface.prototype.question = async prompt => {
    const key = Object.keys(answers).find(key => prompt.includes(key))
    if (key === undefined) throw new Error('unexpected prompt: ' + prompt)
    return answers[key]
  }
  Interface.prototype.on = function (event, listener) {
    if (event === 'line' && typed.length) setTimeout(line => this.emit('line', line), 5, typed.shift())
    return on.call(this, event, listener)
  }
  Object.defineProperty(process.stdin, 'isTTY', { value: true })

  const NEEDS = (await import('./src/feishu-app-setup')).FEISHU_APP_NEEDS
  const app = { scopes: NEEDS.scopes, events: NEEDS.events, notInstalled: false }
  const scans = []
  // 默认停在「等待确认」，由各用例决定何时返回凭据。
  let confirm = () => null
  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input))
    if (pathname === '/oauth/v1/app/registration') {
      const form = new URLSearchParams(init.body)
      if (form.get('action') === 'begin') {
        scans.push('CODE-' + (scans.length + 1))
        return Response.json({ device_code: scans.at(-1), interval: 0.01, expires_in: 3600,
          verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=' + scans.at(-1) })
      }
      const appId = confirm(form.get('device_code'))
      return appId ? Response.json({ client_id: appId, client_secret: 'scanned-secret', user_info: { tenant_brand: 'feishu' } })
        : Response.json({ error: 'authorization_pending' }, { status: 400 })
    }
    if (pathname.endsWith('/tenant_access_token/internal')) return Response.json({ code: 0, tenant_access_token: 'token' })
    if (pathname.endsWith('/application/v6/scopes')) {
      if (app.notInstalled) return Response.json({ code: 212100, msg: 'app not installed' }, { status: 400 })
      return Response.json({ code: 0, data: { scopes: app.scopes.map(scope_name => ({ scope_name, scope_type: 'tenant', grant_status: 1 })) } })
    }
    if (pathname.endsWith('/applications/me')) return Response.json({ code: 0, data: { app: {
      online_version_id: 'v1', callback_info: { callback_type: 'websocket', subscribed_callbacks: NEEDS.callbacks } } } })
    if (pathname.endsWith('/app_versions/v1')) return Response.json({ code: 0, data: { app_version: {
      event_infos: app.events.map(event_type => ({ event_type })) } } })
    throw new Error('unexpected request: ' + input)
  }
  const askedFor = () => {
    const link = new URL(printed().match(/https:\\S*page\\/launcher\\S*/g).at(-1))
    return { clientID: link.searchParams.get('clientID'), name: link.searchParams.get('name'),
      ...JSON.parse(gunzipSync(Buffer.from(link.searchParams.get('addons'), 'base64url')).toString()) }
  }
  const FRESH = { '按 Enter 开始': '', 'GLM API key': '', '顺便配置 Codex': 'n', projects_root: '/projects' }
  const { runSetup } = await import('./src/setup')
`

function runWizard(script: string): void {
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', HARNESS + script], {
    cwd: process.cwd(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 20_000,
  })
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
}

test('a fresh install needs one scan: the bot, its configuration and config.toml are all in place afterwards', () => {
  runWizard(`
    unlinkSync(CONFIG)
    answers = FRESH
    // 第一个二维码被打开过又关掉：换一个再扫，浏览器打开的也是新的。
    typed.push('r', '')
    confirm = code => code === 'CODE-2' && opened.length ? 'cli_scanned' : null
    await runSetup()
    assert.deepEqual(scans, ['CODE-1', 'CODE-2'])
    assert.equal(opened.length, 1)
    assert.match(opened[0], /user_code=CODE-2/)
    assert.deepEqual(askedFor(), { clientID: null, name: 'Lodestar', preset: false,
      scopes: { tenant: NEEDS.scopes }, events: { items: { tenant: NEEDS.events } }, callbacks: { items: NEEDS.callbacks } })
    assert.match(readFileSync(CONFIG, 'utf8'), /app_id = "cli_scanned"\\napp_secret = "scanned-secret"\\n\\n\\[runtime\\]\\nprojects_root = "\\/projects"/)
    assert.match(printed(), /机器人已建好: cli_scanned[^]*配置已写入[^]*权限、事件和回调都已生效/)
    assert.doesNotMatch(printed(), /scanned-secret|详细操作步骤/)
  `)
})

test('declining the scan keeps the manual path, and the app entered by hand is still checked', () => {
  runWizard(`
    unlinkSync(CONFIG)
    answers = { ...FRESH, 'Lark 国际版': 'n', 'App ID': 'cli_manual', 'App Secret': 'manual-secret' }
    // 第一次不扫码改为手填，第二次不补配置。
    typed.push('n', 'n')
    app.events = NEEDS.events.filter(event => event !== 'im.chat.disbanded_v1')
    await runSetup()
    assert.match(readFileSync(CONFIG, 'utf8'), /app_id = "cli_manual"\\napp_secret = "manual-secret"/)
    assert.match(printed(), /详细操作步骤[^]*还没生效:\\n  事件: im\\.chat\\.disbanded_v1\\n/)
    assert.deepEqual(askedFor(), { clientID: 'cli_manual', name: null, preset: false,
      scopes: { tenant: [] }, events: { items: { tenant: ['im.chat.disbanded_v1'] } }, callbacks: { items: [] } })
    assert.match(printed(), /open\\.feishu\\.cn\\/app\\/cli_manual/)
  `)
})

test('an installed Lodestar repairs its app with one scan and leaves config.toml alone', () => {
  runWizard(`
    const before = readFileSync(CONFIG, 'utf8')
    answers = { '输入 1 或 2': '1' }
    app.events = ['im.message.receive_v1']
    // 窗口先放不下二维码，放大后自动画出来，只画一次。
    Object.assign(process.env, { TERM: 'xterm-256color', TERM_PROGRAM: 'vscode' })
    Object.defineProperties(process.stdout, {
      isTTY: { value: true }, columns: { value: 80, writable: true }, rows: { value: 24, writable: true },
    })
    const drawings = () => output.filter(line => line.includes('\\x1b[38;5;231;48;5;16m')).length
    let drawnBeforeResize
    confirm = () => {
      drawnBeforeResize = drawings()
      process.stdout.rows = 60
      process.stdout.emit('resize')
      process.stdout.emit('resize')
      app.events = NEEDS.events
      return 'cli_test'
    }
    await runSetup()
    assert.match(printed(), /窗口放不下二维码/)
    assert.deepEqual([drawnBeforeResize, drawings()], [0, 1])
    assert.equal(askedFor().clientID, 'cli_test')
    assert.deepEqual(askedFor().events.items.tenant, NEEDS.events.slice(1))
    assert.match(printed(), /还没生效[^]*权限、事件和回调都已生效/)
    assert.equal(readFileSync(CONFIG, 'utf8'), before)
    assert.equal(process.stdout.listenerCount('resize'), 0)
  `)
})

test('a scan that waits for the administrator says so instead of asking for another one', () => {
  runWizard(`
    answers = { '输入 1 或 2': '1' }
    app.notInstalled = true
    confirm = () => 'cli_test'
    mock.module('node:timers/promises', () => ({ setTimeout: () => Bun.sleep(1) }))
    await runSetup()
    assert.equal(scans.length, 1)
    assert.match(printed(), /如果已经提交过发布[^]*已经提交，在等企业管理员审核/)
  `)
})
