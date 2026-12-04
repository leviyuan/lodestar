import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'
import { AppServerOnce } from './usage'

test('short-lived account probes exclude deletion until confirmed close, including failed shutdown and spawn', () => {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    import { EventEmitter } from 'node:events'
    import { PassThrough } from 'node:stream'
    const children = []
    const launches = []
    mock.module('cross-spawn', () => ({ spawn: (bin, args, options) => {
      launches.push({ bin, args, options })
      const child = new EventEmitter()
      Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null, signalCode: null, kill: () => false })
      children.push(child)
      return child
    } }))
    const { AppServerOnce } = await import('./src/usage')
    const { codexAccounts, codexAccountInUse } = await import('./src/codex-accounts')
    const account = codexAccounts.ensure('probe')
    const opts = { accountId: account.id, bin: 'mock-codex', env: {} }
    const first = new AppServerOnce(opts)
    const customArgs = ['-c', 'features.plugins=true', '-c', 'features.apps=true']
    const second = new AppServerOnce({ ...opts, args: customArgs, login: true })
    // Both normal probes and login/custom-argument callers disable startup
    // catalogs last, while retaining account routing and caller settings.
    for (const [index, originalArgs] of [codexAccounts.cliArgs(account.id), customArgs].entries()) {
      assert.equal(launches[index].bin, opts.bin)
      assert.deepEqual(launches[index].args, ['app-server', '--listen', 'stdio://', ...originalArgs,
        '-c', 'features.plugins=false', '-c', 'features.apps=false'])
      assert.equal(launches[index].options.env, opts.env)
      assert.equal(launches[index].options.shell, false)
    }
    assert.equal(codexAccountInUse(account.id), true)
    assert.throws(() => codexAccounts.remove(account.id), /正在使用中/)
    await assert.rejects(first.close(1), /rejected SIGTERM/)
    assert.equal(codexAccountInUse(account.id), true)
    children[0].emit('exit', 0, null)
    assert.equal(first.isAlive(), true)
    children[0].emit('close', 0, null)
    assert.equal(first.isAlive(), false)
    assert.equal(codexAccountInUse(account.id), true)
    children[1].emit('error', new Error('spawn failed'))
    assert.equal(second.isAlive(), false)
    assert.equal(codexAccountInUse(account.id), false)
    codexAccounts.remove(account.id)
    assert.throws(() => codexAccounts.get(account.id), /不存在/)
  `
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', script], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  })
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
})

test('quota and account probes start Codex without the daemon secrets, like the task process', () => {
  const script = `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    import { EventEmitter } from 'node:events'
    import { PassThrough } from 'node:stream'
    const launches = []
    mock.module('cross-spawn', () => ({ spawn: (bin, args, options) => {
      launches.push(options)
      const child = new EventEmitter()
      Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null, signalCode: null, kill: () => true })
      return child
    } }))
    Object.assign(process.env, { FEISHU_APP_SECRET: 'app-secret', LODESTAR_RESTART_CONTINUE_CHAT_ID: 'oc_private',
      LODESTAR_RELAY_PROBE: 'kept', PROBE_KEEP: 'kept' })
    const { AppServerOnce } = await import('./src/usage')
    const { codexAccounts } = await import('./src/codex-accounts')
    new AppServerOnce({ bin: 'mock-codex' })
    const env = launches[0].env
    for (const name of ['FEISHU_APP_SECRET', 'LODESTAR_CONFIG', 'LODESTAR_DATA_DIR', 'LODESTAR_RESTART_CONTINUE_CHAT_ID']) {
      assert.equal(env[name], undefined, name)
    }
    assert.equal(env.PROBE_KEEP, 'kept')
    assert.equal(env.LODESTAR_RELAY_PROBE, 'kept')
    assert.equal(env.CODEX_HOME, codexAccounts.defaultHome)
    if (process.platform !== 'win32') {
      assert.ok(env.PATH.split(':').includes('/usr/local/bin'))
      assert.ok(env.PATH.split(':').includes('/opt/homebrew/bin'))
    }
    process.exit(0)
  `
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', script], {
    cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe',
  })
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
})

test('server requests cannot masquerade as a matching account/read response', () => {
  const app: any = Object.create(AppServerOnce.prototype)
  EventEmitter.call(app)
  const writes: any[] = []
  const results: any[] = []
  const notifications: string[] = []
  app.buf = ''; app.decoder = new StringDecoder('utf8')
  app.proc = { stdin: { write: (value: string) => writes.push(JSON.parse(value)) } }
  const timer = setTimeout(() => {}, 1000)
  app.pending = new Map([[7, { resolve: (value: any) => results.push(value), reject: () => {}, method: 'account/read', timer }]])
  app.on('notification', (method: string) => notifications.push(method))
  try {
    app.onStdout(Buffer.from(JSON.stringify({ id: 7, method: 'attestation/generate', params: {} }) + '\n'))
    expect(results).toEqual([])
    expect(app.pending.has(7)).toBe(true)
    expect(writes[0]).toMatchObject({ id: 7, error: { code: -32601 } })
    app.onStdout(Buffer.from(JSON.stringify({ method: 'account/updated', params: { authMode: 'chatgpt' } }) + '\n'))
    app.onStdout(Buffer.from(JSON.stringify({ id: 7, result: { account: { type: 'chatgpt', planType: 'plus' } } }) + '\n'))
    expect(results).toEqual([{ account: { type: 'chatgpt', planType: 'plus' } }])
    expect(notifications).toEqual(['account/updated'])
    expect(app.pending.has(7)).toBe(false)
  } finally { clearTimeout(timer) }
})

test('incomplete RPC frames produce a protocol error instead of an undefined successful result', () => {
  const app: any = Object.create(AppServerOnce.prototype)
  EventEmitter.call(app)
  app.buf = ''; app.decoder = new StringDecoder('utf8'); app.pending = new Map()
  const errors: Error[] = []
  app.on('protocolError', (error: Error) => errors.push(error))
  app.onStdout(Buffer.from('null\n{"id":1}\nnot json\n'))
  expect(errors).toHaveLength(3)
})

test('a final JSON-RPC frame without a trailing newline is settled before close', () => {
  const app: any = Object.create(AppServerOnce.prototype)
  EventEmitter.call(app)
  app.buf = ''; app.decoder = new StringDecoder('utf8'); app.flushedTail = false
  app.alive = true
  app.proc = { stdin: { write: () => {} } }
  app.resolveExit = () => {}
  const resolved: any[] = []
  const rejected: Error[] = []
  const timer = setTimeout(() => {}, 1000)
  app.pending = new Map([[11, {
    resolve: (value: any) => resolved.push(value), reject: (error: Error) => rejected.push(error),
    method: 'account/read', timer,
  }]])
  try {
    // The native answer is already in the buffer, but the process exits without
    // closing the record: only the flush in `finish` can settle it.
    app.onStdout(Buffer.from('{"jsonrpc":"2.0","id":11,"result":{"authenticated":true}}'))
    expect(resolved).toEqual([])
    app.finish(new Error('codex app-server exited code=0 signal=null'))
    expect(resolved).toEqual([{ authenticated: true }])
    expect(rejected).toEqual([])
    expect(app.pending.size).toBe(0)
  } finally { clearTimeout(timer) }
})

