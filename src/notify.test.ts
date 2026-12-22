import { describe, expect, test } from 'bun:test'
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
// Register the shared ./feishu mock so importing ./notify doesn't drag
// in real config.toml / tenant-token code (keeps this test hermetic).
import './feishu-test-mock'

import { buildNotifyCard, handleNotifyRequest, isCrossOriginBrowserRequest, isLoopbackHostHeader, listenNotifyServer, notifyListenError, parseButtons, parseCallbackUrl, startNotifyServer } from './notify'
import { FeishuRequestError } from './feishu-retry'
import { ConfigError } from './config-error'
import { CARD_JSON_MAX_BYTES, serializedCardBytes } from './cards/elements'

describe('notification HTTP input', () => {
  async function invoke(chunks: Buffer[], path = '/notify', transport: Partial<NonNullable<Parameters<typeof handleNotifyRequest>[2]>> = {}) {
    const req = Readable.from(chunks) as IncomingMessage
    req.method = path === '/notify' ? 'POST' : 'GET'
    req.url = path
    req.headers = { host: '[' }
    let body = ''
    const sent: any[] = []
    const res = { statusCode: 200, setHeader() {}, end(value: string) { body = value } } as unknown as ServerResponse
    await handleNotifyRequest(req, res, {
      sanitizeSessionName: name => name,
      chatIdForSession: () => 'oc_test',
      uploadImageKey: async () => 'img_test',
      sendCard: async (_chatId, card) => { sent.push(card); return 'om_test' },
      ...transport,
    })
    return { status: res.statusCode, body, sent }
  }

  test('preserves Chinese and emoji split across arbitrary request chunks', async () => {
    const bytes = Buffer.from(JSON.stringify({ project: '通知', text: '构建完成 🎉' }))
    const result = await invoke([...bytes].map(byte => Buffer.from([byte])))
    expect(result.status).toBe(200)
    expect(JSON.stringify(result.sent)).toContain('构建完成 🎉')
    expect(JSON.stringify(result.sent)).not.toContain('\uFFFD')
  })

  test('success response never echoes the bound conversation id', async () => {
    const result = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'done',
      buttons: [{ id: 'ok', text: 'OK' }] }))])
    expect(result.status).toBe(200)
    const body = JSON.parse(result.body)
    expect(body.ok).toBe(true)
    expect(body.message_id).toBe('om_test')
    expect(body.chat_id).toBeUndefined()
    expect(result.body).not.toContain('oc_test')
    expect(typeof body.notify_id).toBe('string')
  })

  test('rejects oversized input and malformed result IDs before sending cards', async () => {
    const oversized = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'x'.repeat(4 * 1024 * 1024) }))])
    expect(oversized.status).toBe(413)
    expect(oversized.sent).toEqual([])
    expect((await invoke([], '/notify/result/%ZZ')).status).toBe(400)
  })

  test('rejects oversized rendered cards before uploading even when the HTTP body is small', async () => {
    let uploaded = 0
    for (const values of [
      { text: '中文'.repeat(6_000) },
      { text: '\\'.repeat(16_000) },
      { text: '![外链](x)'.repeat(2_000) },
      { images: Array.from({ length: 99 }, () => '/abs/file.png') },
      { buttons: Array.from({ length: 100 }, (_, i) => ({ id: `b${i}`, text: 'A' })) },
      { buttons: Array.from({ length: 96 }, (_, i) => ({ id: `b${i}`, text: 'A' })) },
      { buttons: Array.from({ length: 150 }, (_, i) => ({ id: `btn${i}`, text: '选择' })) },
    ]) {
      const result = await invoke([Buffer.from(JSON.stringify({
        project: 'ops', text: 'ok', images: ['/abs/file.png'], ...values,
      }))], '/notify', { uploadImageKey: async () => { uploaded++; return 'img_test' } })
      expect(result.status).toBe(413)
      expect(result.body).toContain('通知未发送')
      expect(result.body).toContain('请精简')
      expect(result.sent).toEqual([])
    }
    expect(uploaded).toBe(0)
  })

  test('checks actual uploaded keys and compacts excess error detail without dropping the notification', async () => {
    const text = '原文'.repeat(4_900)
    const request = Buffer.from(JSON.stringify({ project: 'ops', text, images: ['/abs/file.png'] }))
    const oversized = await invoke([request], '/notify', { uploadImageKey: async () => 'img_' + 'x'.repeat(2000) })
    expect(oversized.status).toBe(413)
    expect(oversized.sent).toEqual([])
    const imageFailure = await invoke([request], '/notify', { uploadImageKey: async (_path, report) => {
      report?.({ code: 234001, msg: '失败'.repeat(1_000), log_id: 'upload' })
      return null
    } })
    expect(imageFailure.status).toBe(200)
    expect(JSON.parse(imageFailure.body).image_errors[0].error).toContain('log_id=upload')
    expect(serializedCardBytes(imageFailure.sent[0])).toBeLessThanOrEqual(CARD_JSON_MAX_BYTES)
    expect(JSON.stringify(imageFailure.sent[0])).toContain('图片上传失败')
    expect(JSON.stringify(imageFailure.sent[0])).toContain(text)
  })

  test('counts image alt and title as plain_text and admits exactly 200 tagged elements', async () => {
    const result = await invoke([Buffer.from(JSON.stringify({
      project: 'ops', text: 'ok', images: Array.from({ length: 98 }, () => '/abs/file.png'),
    }))])
    expect(result.status).toBe(200)
    expect(JSON.stringify(result.sent[0]).match(/"tag":/g)).toHaveLength(200)
  })

  test('send rejection exposes Feishu diagnostics without serializing SDK request credentials', async () => {
    const result = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'done' }))], '/notify', {
      sendCard: async (_chatId, _card, onFailure) => {
        onFailure?.({
          message: 'Request failed with status code 400',
          response: { data: { code: 300121, msg: 'Failed to replace element', error: { log_id: 'notify-log-123' } } },
          config: { headers: { Authorization: 'Bearer secret-not-for-response' } },
        })
        return null
      },
    })
    expect(result.status).toBe(502)
    expect(result.body).toContain('code=300121 message=Failed to replace element log_id=notify-log-123')
    expect(result.body).not.toContain('secret-not-for-response')
    expect(result.body).not.toContain('see daemon log')
  })

  test('send rejection redacts conversation/message ids, emails and paths like Agent diagnostics', async () => {
    const result = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'done' }))], '/notify', {
      sendCard: async (_chatId, _card, onFailure) => {
        onFailure?.({ response: { data: { code: 230002, error: { log_id: 'notify-log-456' },
          msg: 'bot not in chat oc_0123456789abcdef0123 for om_0123456789abcdef0123 owner alice@corp.example user ou_0123456789abcdef0123456789abcdef file /home/alice/alpha-team/a.png' } } })
        return null
      },
    })
    expect(result.status).toBe(502)
    expect(result.body).toBe('feishu sendCard failed: code=230002 message=bot not in chat <id> for <id> owner <email> user … file <path> log_id=notify-log-456')
  })

  test('unreported send diagnostics remain explicitly missing', async () => {
    const result = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'done' }))], '/notify', {
      sendCard: async () => null,
    })
    expect(result.status).toBe(502)
    expect(result.body).toContain('code=MISS message=MISS log_id=MISS')
  })

  test('thrown upload and card API errors follow the same redacted paths as rejected results', async () => {
    const error = new FeishuRequestError('failed', 400, 230002, undefined, 'log-1', 'error at /home/alice/file.png')
    const request = Buffer.from(JSON.stringify({ project: 'ops', text: 'done', images: ['/home/alice/file.png'] }))
    const image = await invoke([request], '/notify', { uploadImageKey: async () => { throw error } })
    expect(image.status).toBe(200)
    expect(JSON.parse(image.body).image_errors).toEqual([
      { index: 0, src: '<path>', error: 'code=230002 message=error at <path> log_id=log-1' },
    ])
    expect(JSON.stringify(image.sent)).toContain('图片上传失败')
    const card = await invoke([request], '/notify', { sendCard: async () => { throw error } })
    expect(card.status).toBe(502)
    expect(card.body).toBe('feishu sendCard failed: code=230002 message=error at <path> log_id=log-1')
  })

  test('upload diagnostics remain visible in the notification after an image upload fails', async () => {
    const images = ['/abs/report.png', '/abs/<at id=all></at>.png']
    const result = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'done', images }))], '/notify', {
      uploadImageKey: async (_path, onFailure) => {
        onFailure?.({ code: 234001, msg: 'invalid image <at id=all>all</at> user ids: [ou_0123456789abcdef0123456789abcdef]', log_id: 'upload-log-123' })
        return null
      },
    })
    expect(result.status).toBe(200)
    const content = JSON.stringify(result.sent)
    expect(content).toContain('图片上传失败: /abs/report.png')
    expect(content).toContain('code=234001 message=invalid image')
    expect(content).toContain('log_id=upload-log-123')
    // Group-visible: member ids are removed, and neither the reason nor the path can inject markup.
    expect(content).toContain('user ids: […]')
    expect(content).not.toContain('ou_0123456789abcdef0123456789abcdef')
    expect(content).not.toContain('<at id=all>')
  })

  test('a sent card with failed image uploads still answers 200 and tells the caller which images failed', async () => {
    const images = ['/Users/alice/alpha-team/shot.png', '', 'relative/ok.png', '/home/alice/missing.png']
    const result = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'done', images }))], '/notify', {
      uploadImageKey: async (path, onFailure) => {
        if (path === 'relative/ok.png') return 'img_ok'
        if (path.startsWith('/Users/')) {
          onFailure?.({ code: 234001, log_id: 'upload-log-1', msg: 'invalid image user ids: [ou_0123456789abcdef0123456789abcdef] '
            + 'chat oc_0123456789abcdef0123 owner alice@corp.example at /Users/alice/alpha-team/shot.png' })
        } else onFailure?.(new Error("ENOENT: no such file or directory, open '/home/alice/missing.png'"))
        return null
      },
    })
    // The card was delivered: a caller must not resend it, but learns from the response which images are missing.
    expect(result.status).toBe(200)
    const body = JSON.parse(result.body)
    expect(body).toMatchObject({ ok: true, message_id: 'om_test' })
    expect(body.image_errors).toEqual([
      { index: 0, src: '<path>', error: 'code=234001 message=invalid image user ids: […] chat <id> owner <email> at <path> log_id=upload-log-1' },
      { index: 3, src: '<path>', error: "code=MISS message=ENOENT: no such file or directory, open '<path>' log_id=MISS" },
    ])
    // The group card keeps showing each failed image's own path.
    expect(JSON.stringify(result.sent)).toContain('图片上传失败: /home/alice/missing.png')
    const clean = await invoke([Buffer.from(JSON.stringify({ project: 'ops', text: 'done', images: ['relative/ok.png'] }))], '/notify', {
      uploadImageKey: async () => 'img_ok',
    })
    expect(JSON.parse(clean.body).image_errors).toBeUndefined()
  })

  test('HTTP error boundary exposes known Feishu failures and keeps other internal errors private', async () => {
    for (const [error, expected] of [
      [new FeishuRequestError('upload failed', 400, 234001, undefined, 'boundary-log', 'invalid image'), 'code=234001 message=invalid image log_id=boundary-log'],
      [new FeishuRequestError('send failed', 400, 230002, undefined, 'boundary-log',
        'chat oc_0123456789abcdef0123 user ou_0123456789abcdef0123456789abcdef mail a@corp.example at /srv/alpha-team'),
      'code=230002 message=chat <id> user … mail <email> at <path> log_id=boundary-log'],
      [new Error('internal secret'), 'internal error'],
    ] as const) {
      const server = await startNotifyServer({ bind: '127.0.0.1', port: 0, extraHandler: async () => { throw error } })
      const address = server.address() as import('node:net').AddressInfo
      try {
        const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = request({ host: '127.0.0.1', port: address.port, path: '/notify' }, res => {
            let body = ''
            res.setEncoding('utf8')
            res.on('data', chunk => { body += chunk })
            res.on('end', () => resolve({ status: res.statusCode!, body }))
          })
          req.on('error', reject)
          req.end()
        })
        expect(result).toEqual({ status: 500, body: expected })
      } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
    }
  })

  test('browser cross-origin requests are rejected before any route runs; local callers are unaffected', async () => {
    expect(isCrossOriginBrowserRequest({})).toBe(false)
    for (const origin of ['http://localhost:3000', 'http://127.0.0.1:8080', 'http://[::1]:9000']) {
      expect(isCrossOriginBrowserRequest({ origin })).toBe(false)
    }
    for (const origin of ['https://evil.example', 'null', '', 'not a url', 'http://localhost.evil.example']) {
      expect(isCrossOriginBrowserRequest({ origin })).toBe(true)
    }
    expect(isCrossOriginBrowserRequest({ origin: 'http://localhost:3000', 'sec-fetch-site': 'cross-site' })).toBe(true)
    expect(isCrossOriginBrowserRequest({ origin: 'http://localhost:3000', 'sec-fetch-site': 'same-site' })).toBe(false)

    let routed = 0
    const server = await startNotifyServer({ bind: '127.0.0.1', port: 0,
      extraHandler: async (_req, res) => { routed++; res.end('handled'); return true },
    })
    const address = server.address() as import('node:net').AddressInfo
    const send = (headers: Record<string, string>) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: address.port, path: '/notify', method: 'POST', headers }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode!, body }))
      })
      req.on('error', reject)
      req.end('{"project":"demo","text":"x"}')
    })
    try {
      // What a web page's no-preflight fetch(url, { method: 'POST', mode: 'no-cors' }) sends.
      expect(await send({ 'content-type': 'text/plain;charset=UTF-8', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }))
        .toEqual({ status: 403, body: 'cross-origin requests are not accepted' })
      expect(await send({ 'content-type': 'text/plain;charset=UTF-8', origin: 'null' })).toMatchObject({ status: 403 })
      expect(routed).toBe(0)
      expect(await send({ 'content-type': 'application/json' })).toEqual({ status: 200, body: 'handled' })
      expect(await send({ 'content-type': 'application/json', origin: 'http://localhost:5173' })).toEqual({ status: 200, body: 'handled' })
      expect(routed).toBe(2)
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
  })

  test('a malformed Host cannot escape the listener error boundary', async () => {
    const server = await startNotifyServer({ bind: '127.0.0.1', port: 0,
      extraHandler: async (_req, res, url) => { res.end(url.pathname); return true },
    })
    const address = server.address() as import('node:net').AddressInfo
    const get = (host: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: address.port, path: '/health', headers: { host } }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode!, body }))
      })
      req.on('error', reject)
      req.end()
    })
    try {
      expect(await get('[')).toEqual({ status: 403, body: 'requests must address this server by a loopback host' })
      // The listener is still serving.
      expect(await get(`127.0.0.1:${address.port}`)).toEqual({ status: 200, body: '/health' })
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
  })

  test('DNS rebinding: a request naming a non-loopback Host is rejected before any route runs', async () => {
    for (const host of [undefined, 'localhost', 'LOCALHOST:9876', '127.0.0.1', '127.0.0.1:9876', '127.4.5.6:1', '[::1]:9876', '[::ffff:127.0.0.1]']) {
      expect(isLoopbackHostHeader(host)).toBe(true)
    }
    for (const host of ['', 'evil.example:9876', 'localhost.evil.example', 'app.localhost:9876', '10.0.0.5:9876',
      '[::2]:9876', 'user@127.0.0.1', '127.0.0.1/x', '127.0.0.1:9876 evil']) {
      expect(isLoopbackHostHeader(host)).toBe(false)
    }
    let routed = 0
    const server = await startNotifyServer({ bind: '127.0.0.1', port: 0,
      extraHandler: async (_req, res) => { routed++; res.end('handled'); return true },
    })
    const address = server.address() as import('node:net').AddressInfo
    // A rebound same-origin GET: the browser connects to 127.0.0.1 but names its own domain.
    const get = (headers: Record<string, string>) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: address.port, path: '/notify/result/nf_x', headers }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode!, body }))
      })
      req.on('error', reject)
      req.end()
    })
    try {
      expect(await get({ host: `rebind.evil.example:${address.port}`, 'sec-fetch-site': 'same-origin' }))
        .toEqual({ status: 403, body: 'requests must address this server by a loopback host' })
      expect(routed).toBe(0)
      expect(await get({ host: `localhost:${address.port}` })).toEqual({ status: 200, body: 'handled' })
      expect(routed).toBe(1)
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
  })

  test('a port held by another process fails the bind with a ConfigError naming only the address and error code', async () => {
    const holder = createServer((_req, res) => { res.end('another process') })
    holder.listen(0, '127.0.0.1')
    await once(holder, 'listening')
    const port = (holder.address() as import('node:net').AddressInfo).port
    try {
      const failure = await listenNotifyServer('127.0.0.1', port).then(() => undefined, error => error)
      expect(failure).toBeInstanceOf(ConfigError)
      expect(failure.message).toBe(`lodestar: [notify] 无法监听 127.0.0.1:${port}（EADDRINUSE，端口已被其他进程占用）；`
        + '/notify 与 Agent API 依赖这个端口，daemon 不启动。释放该端口或修改 [notify].port 后重新启动')
      expect(failure.cause.code).toBe('EADDRINUSE')
    } finally { await new Promise<void>(resolve => holder.close(() => resolve())) }
    expect(notifyListenError('::1', 9876, { code: 'EADDRNOTAVAIL' }).message).toContain('无法监听 [::1]:9876（EADDRNOTAVAIL，本机没有这个地址）')
    // Only a system error code is copied; an unexpected message (paths, values) never reaches the text.
    const odd = notifyListenError('127.0.0.1', 9876, new Error('listen failed at /Users/alice/private.sock'))
    expect(odd.message).toContain('127.0.0.1:9876（MISS，监听失败）')
    expect(odd.message).not.toContain('/Users/alice')
  })

  test('a request reaching the port before the routes are ready waits for them instead of failing', async () => {
    const listener = await listenNotifyServer('127.0.0.1', 0)
    const port = (listener.server.address() as import('node:net').AddressInfo).port
    let arrived = false
    listener.server.once('request', () => { arrived = true })
    let answered = false
    const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/health' }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('end', () => { answered = true; resolve({ status: res.statusCode!, body }) })
      })
      req.on('error', reject)
      req.end()
    })
    try {
      for (let i = 0; i < 200 && !arrived; i++) await new Promise(resolve => setTimeout(resolve, 5))
      expect(arrived).toBe(true)
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(answered).toBe(false)
      listener.serve({ extraHandler: async (_req, res, url) => { res.end(`ready ${url.pathname}`); return true } })
      expect(await response).toEqual({ status: 200, body: 'ready /health' })
    } finally { await new Promise<void>((resolve, reject) => listener.server.close(error => error ? reject(error) : resolve())) }
  })
})

describe('daemon startup with the [notify] port', () => {
  const root = fileURLToPath(new URL('../', import.meta.url))

  test('the daemon binds before any warmup, Agent or ingress, and routes only once their dependencies exist', () => {
    const daemon = ts.createSourceFile('daemon.ts', readFileSync(join(root, 'daemon.ts'), 'utf8'), ts.ScriptTarget.Latest, true)
    const boot = daemon.statements.find((statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === 'boot')!
    const body = boot.body!.getText(daemon)
    const at = (text: string) => {
      const index = body.indexOf(text)
      expect(index).toBeGreaterThanOrEqual(0)
      return index
    }
    const START_WS = "startWs(ws, 'daemon.websocket.start_failed'"
    const bind = at('await listenNotifyServer(config.notify.bind, config.notify.port)')
    // The recovery list still loads before boot's first await; the bind is that first await.
    expect(at('sessionRecovery.load()')).toBeLessThan(bind)
    expect(body.indexOf('await ')).toBe(bind)
    const serve = at('notifyListener.serve(')
    for (const later of ["await import('./src/token-source-builtins')", 'await refreshAllTokenSourceModels()',
      'createAgentProjectClient(', 'sessionRecovery.enqueue()', START_WS, 'startDebugSocket()', 'notifyReplies.recover(']) {
      expect(at(later)).toBeGreaterThan(bind)
    }
    // Routes need the project capability and loaded callbacks; Agents and ingress start after them.
    expect(at('createAgentProjectClient(')).toBeLessThan(serve)
    expect(at('loadCallbacks()')).toBeLessThan(serve)
    for (const later of ['sessionRecovery.enqueue()', START_WS, 'startDebugSocket()']) expect(at(later)).toBeGreaterThan(serve)
    // A failed boot prints a ConfigError verbatim and exits non-zero through the staged shutdown.
    const handler = daemon.statements.map(statement => statement.getText(daemon)).find(text => text.startsWith('boot().catch('))!
    expect(handler.replace(/\s+/g, ' ')).toBe("boot().catch(e => { reportBootFailure(e) void requestShutdown('boot_fatal', 1) })")
  })

  test('a held port fails startup with that safe message on stderr and a non-zero exit; a free port listens', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lodestar-notify-port-'))
    const holder = createServer((_req, res) => { res.end('another process') })
    holder.listen(0, '127.0.0.1')
    await once(holder, 'listening')
    const port = (holder.address() as import('node:net').AddressInfo).port
    // The daemon's own failure path: the startup guard, the bind and reportBootFailure, never the daemon or an Agent.
    const script = join(directory, 'startup.ts')
    writeFileSync(script, `
      import ${JSON.stringify(join(root, 'src/daemon-startup-logging.ts'))};
      const { finishStartupLogging, reportBootFailure } = await import(${JSON.stringify(join(root, 'src/daemon-startup-logging.ts'))})
      const { listenNotifyServer } = await import(${JSON.stringify(join(root, 'src/notify.ts'))})
      finishStartupLogging()
      await listenNotifyServer('127.0.0.1', ${port}).then(
        listener => { process.stdout.write('listening'); listener.server.close(); process.exit(0) },
        error => { reportBootFailure(error); process.exit(1) },
      )
    `)
    writeFileSync(join(directory, 'private-owner.toml'), ['[feishu]', 'app_id = "cli_test"', 'app_secret = "private-app-secret"'].join('\n'))
    const start = () => {
      const result = Bun.spawnSync([process.execPath, script], {
        env: { ...process.env, NODE_ENV: 'test', LODESTAR_DATA_DIR: directory, LODESTAR_CONFIG: join(directory, 'private-owner.toml') },
        stdout: 'pipe', stderr: 'pipe',
      })
      return { exitCode: result.exitCode, stderr: result.stderr.toString(), stdout: result.stdout.toString() }
    }
    try {
      const held = start()
      expect(held.exitCode).toBe(1)
      expect(held.stderr).toContain(`lodestar: [notify] 无法监听 127.0.0.1:${port}（EADDRINUSE，端口已被其他进程占用）`)
      expect(held.stderr).toContain('daemon.boot.failed reason=EADDRINUSE')
      for (const secret of [directory, root, 'private-owner', 'private-app-secret']) expect(held.stderr).not.toContain(secret)
      expect(held.stdout).toBe('')
      await new Promise<void>(resolve => holder.close(() => resolve()))
      const free = start()
      expect(free.exitCode).toBe(0)
      expect(free.stdout).toBe('listening')
    } finally {
      if (holder.listening) await new Promise<void>(resolve => holder.close(() => resolve()))
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

function cardBody(card: any): any[] {
  return (card as any).body.elements as any[]
}
function findButtonValues(card: any): any[] {
  const out: any[] = []
  for (const el of cardBody(card)) {
    if (el.tag === 'column_set') {
      for (const col of el.columns) {
        for (const e of col.elements) {
          if (e.tag === 'button') out.push(e)
        }
      }
    }
  }
  return out
}

describe('buildNotifyCard', () => {
  test('a near-limit original is sent in full, then a longer receipt retains the result and correct controls', () => {
    const base = {
      title: 'ops', text: '中文😀'.repeat(2_900), level: 'info' as const, notifyId: 'nf_large',
      buttons: [{ id: 'ok', text: '确认', type: 'primary' as const }],
    }
    const initial = buildNotifyCard(base)
    expect(serializedCardBytes(initial)).toBeLessThanOrEqual(CARD_JSON_MAX_BYTES)
    expect(JSON.stringify(initial)).toContain(base.text)
    for (const status of ['delivered', 'failed'] as const) {
      const detail = '接收方说明' + '&'.repeat(480)
      const card = buildNotifyCard({ ...base, resolution: {
        status, text: '确认', buttonId: 'ok', operatorOpenId: 'ou_owner',
        ...(status === 'delivered' ? { reply: detail } : { detail }),
      } })
      expect(serializedCardBytes(card)).toBeLessThanOrEqual(CARD_JSON_MAX_BYTES)
      expect(JSON.stringify(card)).toContain('通知原文过长，已截断')
      expect(JSON.stringify(card)).toContain('接收方说明')
      expect(JSON.stringify(card)).toContain(status === 'delivered' ? '反馈已送达' : '回调失败')
      expect(findButtonValues(card)).toHaveLength(status === 'delivered' ? 0 : 1)
    }
  })

  test('plain card has no button row and empty config', () => {
    const card: any = buildNotifyCard({ title: 'ops', text: 'hi', level: 'info' })
    expect(card.schema).toBe('2.0')
    expect(card.config).toEqual({})
    expect(card.header.template).toBe('blue')
    expect(findButtonValues(card)).toHaveLength(0)
    const tags = cardBody(card).map((e: any) => e.tag)
    expect(tags).toContain('markdown')
    expect(tags).toContain('hr')
  })

  test('level drives template/emoji', () => {
    const err = buildNotifyCard({ title: 't', text: 'x', level: 'error' }) as any
    expect(err.header.template).toBe('red')
    expect(err.header.title.content).toContain('❌')
    const warn = buildNotifyCard({ title: 't', text: 'x', level: 'warn' }) as any
    expect(warn.header.template).toBe('yellow')
  })

  test('buttons stack one-per-row (single full-width column) with routing value + update_multi', () => {
    const card: any = buildNotifyCard({
      title: 'ops', text: 'approve?', level: 'info',
      notifyId: 'nf_abc',
      buttons: [
        { id: 'approve', text: '✅ 通过本次部署并继续', type: 'primary' },
        { id: 'reject', text: '❌ 拒绝并打回', type: 'danger' },
      ],
    })
    expect(card.config).toEqual({ update_multi: true })
    // Exactly one column_set with exactly one full-width column → every
    // button owns its own row, however many there are.
    const columnSets = cardBody(card).filter((e: any) => e.tag === 'column_set')
    expect(columnSets).toHaveLength(1)
    expect(columnSets[0].columns).toHaveLength(1)
    expect(columnSets[0].columns[0].width).toBe('weighted')
    const btns = columnSets[0].columns[0].elements
    expect(btns).toHaveLength(2)
    expect(btns[0].type).toBe('primary')
    expect(btns[0].text.content).toBe('✅ 通过本次部署并继续')
    expect(btns[0].behaviors[0].value).toEqual({
      kind: 'notify_callback', notify_id: 'nf_abc', button_id: 'approve',
    })
    expect(btns[1].behaviors[0].value).toEqual({
      kind: 'notify_callback', notify_id: 'nf_abc', button_id: 'reject',
    })
  })

  test('many buttons (8) all stack — no count cap', () => {
    const card: any = buildNotifyCard({
      title: 'ops', text: 'pick one', level: 'info',
      notifyId: 'nf_many',
      buttons: Array.from({ length: 8 }, (_, i) => ({ id: `b${i}`, text: `opt${i}`, type: 'default' as const })),
    })
    const cs = cardBody(card).filter((e: any) => e.tag === 'column_set')[0]
    expect(cs.columns[0].elements).toHaveLength(8)
  })

  test('text-reply cards have only a fixed reply control below the footer, removed on completion', () => {
    const opts = {
      title: 'ops', text: 'type your reply', level: 'info' as const, notifyId: 'nf_reply', allowReply: true,
    }
    const card: any = buildNotifyCard(opts)
    expect(findButtonValues(card).map(button => button.text.content)).toEqual(['回复'])
    expect(cardBody(card).at(-1).columns[0].elements[0].behaviors[0].value.kind).toBe('notify_reply')
    const done = buildNotifyCard({ ...opts, resolution: {
      status: 'delivered', kind: 'text', text: '晚点', operatorOpenId: 'ou_owner',
    } })
    expect(findButtonValues(done)).toHaveLength(0)
    expect(JSON.stringify(done)).toContain('已回复')
  })

  test('renderer rejects mixed selection and text-reply cards', () => {
    expect(() => buildNotifyCard({
      title: 'ops', text: 'invalid', level: 'info', notifyId: 'nf_mixed', allowReply: true,
      buttons: [{ id: 'yes', text: '可以', type: 'default' }],
    })).toThrow('mutually exclusive')
  })

  test('buttons without notifyId are silently dropped (no dead value)', () => {
    const card: any = buildNotifyCard({
      title: 'ops', text: 'x', level: 'info',
      buttons: [{ id: 'a', text: 'A', type: 'default' }],
      // notifyId intentionally omitted
    })
    expect(card.config).toEqual({})
    expect(findButtonValues(card)).toHaveLength(0)
  })

  test('only retryable failed resolution keeps buttons; the other 4 states remove them', () => {
    const base = {
      title: 'ops', text: 'approve?', level: 'info' as const,
      notifyId: 'nf_abc',
      buttons: [{ id: 'approve', text: '✅ 通过', type: 'primary' as const }],
    }
    const states = [
      { status: 'processing' as const, want: /⏳/, color: 'blue' },
      { status: 'delivered' as const, want: /反馈已送达/, color: 'green' },
      { status: 'failed' as const, want: /回调失败:nope/, color: 'red', detail: 'nope' },
      { status: 'unknown' as const, want: /送达状态未知，禁止自动重试/, color: 'red' },
      { status: 'done' as const, want: /已选择/, color: 'green' },
    ]
    for (const s of states) {
      const card: any = buildNotifyCard({
        ...base,
        resolution: {
          status: s.status, buttonId: 'approve', text: '✅ 通过',
          operatorOpenId: 'ou_x', ...(s.detail ? { detail: s.detail } : {}),
        },
      })
      expect(findButtonValues(card)).toHaveLength(s.status === 'failed' ? 1 : 0)
      const marker: any = cardBody(card).find(
        (e: any) => e.tag === 'markdown' && typeof e.content === 'string' && e.content.includes('已选'),
      )
      expect(marker).toBeTruthy()
      expect(marker.content).toMatch(s.want)
      expect(marker.content).toContain(s.color)
    }
  })

  test('delivered with caller reply renders the reply as its own line', () => {
    const card: any = buildNotifyCard({
      title: 'ops', text: 'approve?', level: 'info',
      notifyId: 'nf_abc',
      buttons: [{ id: 'ship', text: '🚢 发布', type: 'primary' }],
      resolution: {
        status: 'delivered', buttonId: 'ship', text: '🚢 发布',
        operatorOpenId: 'ou_x', reply: '已发布 **v1.2.3** · 提交 `abc123`',
      },
    })
    const md = cardBody(card).filter((e: any) => e.tag === 'markdown').map((e: any) => e.content)
    expect(md.some((c: string) => c.includes('反馈已送达'))).toBe(true)
    expect(md.some((c: string) => c === '已发布 **v1.2.3** · 提交 `abc123`')).toBe(true)
  })

  test('button labels remain literal when copied into a Markdown receipt', () => {
    const text = '<at id=all></at> **上线**'
    const card = buildNotifyCard({
      title: 'ops', text: 'approve?', level: 'info',
      resolution: { status: 'failed', text, operatorOpenId: 'ou_x', detail: 'timeout' },
    })
    expect(JSON.stringify(card)).not.toContain('<at id=all>')
    expect(JSON.stringify(card)).toContain('&#60;at id=all&#62;')
  })

  test('failed image upload surfaces inline in red, never dropped', () => {
    const card: any = buildNotifyCard({
      title: 't', text: 'x', level: 'info',
      images: [{ key: '', src: '/abs/missing.png' }],
    })
    const err = cardBody(card).find(
      (e: any) => e.tag === 'markdown' && e.content.includes('图片上传失败'),
    )
    expect(err).toBeTruthy()
    expect(err.content).toContain('red')
    expect(err.content).toContain('/abs/missing.png')
  })
})

describe('parseButtons', () => {
  test('absent / empty array ⇒ no buttons', () => {
    expect(parseButtons(undefined).buttons).toEqual([])
    expect(parseButtons(null).buttons).toEqual([])
    expect(parseButtons([]).buttons).toEqual([])
  })

  test('happy path with type normalization', () => {
    const r = parseButtons([
      { id: 'a', text: 'A' },                    // type defaults
      { id: 'b', text: 'B', type: 'PRIMARY' },   // case-insensitive
      { id: 'c', text: 'C', type: 'danger' },
    ])
    expect(r.error).toBeUndefined()
    expect(r.buttons).toEqual([
      { id: 'a', text: 'A', type: 'default' },
      { id: 'b', text: 'B', type: 'primary' },
      { id: 'c', text: 'C', type: 'danger' },
    ])
  })

  test('rejects bad id, empty text, dup id, too long text, non-array; no count cap', () => {
    expect(parseButtons('nope').error).toMatch(/array/)
    expect(parseButtons([{ id: 'bad id!', text: 'x' }]).error).toMatch(/invalid/)
    expect(parseButtons([{ id: 'ok', text: '   ' }]).error).toMatch(/missing text/)
    expect(parseButtons([{ id: 'a', text: 'A' }, { id: 'a', text: 'B' }]).error).toMatch(/duplicated/)
    expect(parseButtons([{ id: 'a', text: 'x'.repeat(65) }]).error).toMatch(/> 64/)
    // 8 buttons is fine now (was capped at 5).
    expect(parseButtons(Array.from({ length: 8 }, (_, i) => ({ id: `b${i}`, text: 'x' }))).error).toBeUndefined()
    expect(parseButtons([{ id: 'a', text: 'A', type: 'laser' }]).buttons?.[0].type).toBe('default')
  })
})

describe('parseCallbackUrl', () => {
  test('absent / empty ⇒ no url, no error', () => {
    expect(parseCallbackUrl(undefined)).toEqual({})
    expect(parseCallbackUrl('')).toEqual({})
  })

  test('loopback accepted', () => {
    for (const u of [
      'http://127.0.0.1:9999/hook',
      'http://localhost:9999/hook',
      'http://[::1]:9999/hook',
    ]) {
      expect(parseCallbackUrl(u)).toEqual({ url: u })
    }
  })

  test('non-loopback / https / garbage rejected with reason', () => {
    expect(parseCallbackUrl('http://10.0.0.5:9999/hook').error).toMatch(/loopback/)
    expect(parseCallbackUrl('http://example.com/h').error).toMatch(/loopback/)
    expect(parseCallbackUrl('https://127.0.0.1:9999/h').error).toMatch(/http/)
    expect(parseCallbackUrl('not a url').error).toMatch(/bad URL/)
  })
})
