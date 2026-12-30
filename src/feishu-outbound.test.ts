import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

// Exercise the real wrappers without the shared feishu mock, credentials or
// external requests. Only retry timers are accelerated, with their delays checked.
async function runIsolated(script: string): Promise<string> {
  const child = Bun.spawn([process.execPath, '--eval', `
    import assert from 'node:assert/strict'
    const feishu = await import('./src/feishu')
    const delays = []
    let now = 1800000000000
    Date.now = () => now
    const originalSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = (fn, ms, ...args) => {
      assert.ok(Number.isFinite(ms) && ms >= 0 && ms <= 32 * 60000, 'unexpected timer: ' + ms)
      delays.push(ms)
      now += ms
      return originalSetTimeout(fn, 0, ...args)
    }
    globalThis.fetch = async () => { throw new Error('unexpected network request') }
    feishu.client.im.message.create = async () => { throw new Error('unexpected SDK call') }
    ${script}
  `], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      HTTP_PROXY: '', http_proxy: '', HTTPS_PROXY: '', https_proxy: '', ALL_PROXY: '', all_proxy: '',
      NO_PROXY: '*', no_proxy: '*',
    }, stdout: 'pipe', stderr: 'pipe',
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  expect(code, stdout + stderr).toBe(0)
  return stderr
}

test('SDK diagnostics preserve header request IDs and HTTP response messages', async () => {
  await runIsolated(`
    const body = { code: 99991672, msg: 'missing application permission', error: {
      permission_violations: [{ scope: 'im:message:send_as_bot' }],
    } }
    const response = await feishu.client.httpInstance.request({
      url: 'https://example.invalid/diagnostics',
      adapter: async config => {
        assert.match(config.headers.get('User-Agent'), /lark|oapi/i)
        return { config, data: body, status: 200, statusText: 'OK', headers: { 'x-tt-logid': 'sdk-business-log' } }
      },
    })
    assert.equal(response.log_id, 'sdk-business-log')
    assert.equal(response.msg, body.msg)
    const envelope = await feishu.client.httpInstance.post('https://example.invalid/headers', { test: 'body' }, {
      $return_headers: true,
      adapter: async config => {
        assert.equal(config.method, 'post')
        assert.deepEqual(JSON.parse(config.data), { test: 'body' })
        return { config, data: { code: 0, data: {} }, status: 200, statusText: 'OK', headers: { 'x-tt-logid': 'sdk-envelope-log' } }
      },
    })
    assert.equal(envelope.data.code, 0)
    assert.equal(envelope.headers['x-tt-logid'], 'sdk-envelope-log')
    feishu.client.im.v1.message.patch = async () => response
    await assert.rejects(feishu.updateCard('message', {}), error => {
      assert.match(error.message, /code=99991672/)
      assert.match(error.message, /message=missing application permission/)
      assert.match(error.message, /log_id=sdk-business-log/)
      return true
    })
  `)
})

test('an SDK request outside a recovery window gives up instead of waiting forever for an answer', async () => {
  await runIsolated(`
    const { createServer } = await import('node:http')
    // Accepts the request and never answers, as a half-open connection does.
    const server = createServer(() => {})
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    globalThis.setTimeout = originalSetTimeout
    const originalTimeout = AbortSignal.timeout
    const limits = []
    // Shorten only the clock: the limit asked for is checked below.
    AbortSignal.timeout = ms => { limits.push(ms); return originalTimeout.call(AbortSignal, 50) }
    try {
      await assert.rejects(
        feishu.client.httpInstance.get('http://127.0.0.1:' + server.address().port + '/im/v1/chats'),
        error => error.name === 'TimeoutError',
      )
      assert.deepEqual(limits, [15000])
    } finally {
      AbortSignal.timeout = originalTimeout
      server.closeAllConnections()
      server.close()
    }
  `)
})

test('send and upload failure callbacks expose the final Feishu message and log ID', async () => {
  await runIsolated(`
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const root = mkdtempSync(join(tmpdir(), 'lodestar-failure-details-'))
    try {
      const failures = []
      feishu.client.im.message.create = async () => ({ code: 230001, msg: 'invalid receiver', error: { log_id: 'send-log' } })
      assert.equal(await feishu.sendCard('chat', {}, error => failures.push(error)), null)
      assert.equal(failures.length, 1)
      assert.match(failures[0].message, /code=230001.*message=invalid receiver.*log_id=send-log/)

      const png = join(root, 'picture.png')
      writeFileSync(png, 'png')
      globalThis.fetch = async url => String(url).includes('/tenant_access_token/')
        ? Response.json({ code: 0, tenant_access_token: 'test-token' })
        : Response.json({ code: 99991672, msg: 'image upload forbidden' }, { status: 403, headers: { 'x-tt-logid': 'upload-log' } })
      assert.equal(await feishu.uploadImageKey(png, error => failures.push(error)), null)
      assert.equal(failures.length, 2)
      assert.match(failures[1].message, /code=99991672.*message=image upload forbidden.*log_id=upload-log/)

      globalThis.fetch = async () => Response.json({ code: 0, data: { image_key: 'uploaded' } })
      const notices = []
      feishu.client.im.message.create = async args => {
        if (args.data.msg_type === 'image') return { code: 230001, msg: 'delivery rejected', error: { log_id: 'delivery-log' } }
        notices.push(JSON.parse(args.data.content).text)
        return { code: 0, data: { message_id: 'notice' } }
      }
      assert.equal(await feishu.uploadAndSend('chat', png), false)
      assert.equal(notices.length, 1)
      assert.match(notices[0], /上传已完成/)
      assert.match(notices[0], /code=230001.*message=delivery rejected.*log_id=delivery-log/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  `)
})

test('all message types retry transient SDK failures with the same UUID and reject permanent or incomplete responses', async () => {
  await runIsolated(`
    for (const [type, send] of [
      ['file', () => feishu.sendFile('chat', 'file-key')],
      ['image', () => feishu.sendImage('chat', 'image-key')],
      ['text', () => feishu.sendText('chat', 'hello')],
      ['interactive', () => feishu.sendCard('chat', { schema: '2.0', body: { elements: [] } })],
    ]) {
      const calls = []
      delays.length = 0
      feishu.client.im.message.create = async args => {
        calls.push(args)
        if (calls.length === 1) throw new TypeError('fetch failed', { cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }) })
        if (calls.length === 2) throw Object.assign(new Error('gateway unavailable'), { response: { status: 503 } })
        return { code: 0, data: { message_id: 'delivered-' + type } }
      }
      assert.equal(await send(), 'delivered-' + type)
      assert.equal(calls.length, 3)
      assert.ok(calls[0].data.uuid)
      assert.equal(new Set(calls.map(call => call.data.uuid)).size, 1)
      assert.equal(new Set(calls.map(call => call.data.content)).size, 1)
      assert.ok(calls.every(call => call.data.msg_type === type))
      assert.deepEqual(delays, [3000, 8000])
      await send()
      assert.notEqual(calls[3].data.uuid, calls[0].data.uuid, 'new delivery gets a new UUID')
    }
    for (const failure of [
      { code: 230001, msg: 'invalid parameter' },
      { code: 0, data: {} }, { code: 0, data: { message_id: 42 } },
      { data: { message_id: 'missing-code' } },
      Object.assign(new Error('forbidden'), { response: { status: 403 } }),
      Object.assign(new Error('bad certificate'), { code: 'CERT_HAS_EXPIRED' }),
      Object.assign(new Error('cancelled'), { name: 'AbortError' }),
      new TypeError('programming error'),
    ]) {
      let calls = 0
      delays.length = 0
      feishu.client.im.message.create = async () => {
        calls++
        if (failure instanceof Error) throw failure
        return failure
      }
      assert.equal(await feishu.sendFile('chat', 'key'), null)
      assert.equal(calls, 1)
      // Attachment messages report a definitive rejection at once instead of waiting out a long window.
      assert.deepEqual(delays, [])
    }
    {
      let calls = 0
      delays.length = 0
      feishu.client.im.message.create = async () => { calls++; return { code: 230001, msg: 'invalid parameter' } }
      assert.equal(await feishu.sendText('chat', 'hello'), null)
      assert.equal(calls, 1)
      // Text and cards keep the one-minute output grace.
      assert.deepEqual(delays, [60000])
    }
    let calls = 0
    delays.length = 0
    feishu.client.im.message.create = async () => {
      if (++calls === 1) throw Object.assign(new Error('rate limited'), { response: { status: 429, headers: { 'retry-after': '2' } } })
      return { code: 0, data: { message_id: 'after-rate-limit' } }
    }
    assert.equal(await feishu.sendFile('chat', 'key'), 'after-rate-limit')
    assert.deepEqual(delays, [3000])
    for (const failure of [
      { code: 230020, msg: 'group rate limit' },
      { code: 99991400, msg: 'application rate limit' },
      Object.assign(new Error('rate limited'), { response: { status: 400, data: { code: 230020 }, headers: { 'x-ogw-ratelimit-reset': '2' } } }),
    ]) {
      calls = 0; delays.length = 0
      feishu.client.im.message.create = async () => {
        if (++calls > 1) return { code: 0, data: { message_id: 'after-business-rate-limit' } }
        if (failure instanceof Error) throw failure
        return failure
      }
      assert.equal(await feishu.sendFile('chat', 'key'), 'after-business-rate-limit')
      assert.equal(calls, 2)
      assert.deepEqual(delays, [3000])
    }
  `)
})

// Text messages turn <at user_id="all"> and friends into real mentions; the texts carry user replies,
// Agent output, paths and upstream errors, so neither text exit may let them @all or @someone.
test('text messages cannot carry real mentions: both text exits defuse <at …> without changing what is shown', async () => {
  await runIsolated(`
    const hostile = '模型 <at user_id="all"></at> 未加入；<AT user_id="ou_0123456789abcdef0123456789abcdef">x</at> <at id=all></at> <at\\tuser_id="all"/> 末尾<at'
    const benign = 'a <b> c <attr> d <atx> e ＜at user_id="all"＞ f </at>'
    const sent = []
    feishu.client.im.message.create = async args => {
      assert.equal(args.data.msg_type, 'text')
      sent.push(JSON.parse(args.data.content).text)
      return { code: 0, data: { message_id: 'om_text' } }
    }
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'test-token', expire: 7200 })
      const body = JSON.parse(init.body)
      assert.equal(body.msg_type, 'text')
      sent.push(JSON.parse(body.content).text)
      return Response.json({ code: 0, data: { message_id: 'om_raw' } })
    }
    assert.equal(await feishu.sendText('chat', hostile), 'om_text')
    assert.equal(await feishu.sendTextRaw('chat', hostile), 'om_raw')
    assert.equal(sent.length, 2)
    for (const text of sent) {
      assert.doesNotMatch(text, /<at(?:[\\s/>]|$)/i)
      // Only an invisible zero-width space follows each such <; what the chat shows is unchanged.
      assert.equal(text.split('\\u200b').length - 1, 5)
      assert.equal(text.replaceAll('\\u200b', ''), hostile)
    }
    sent.length = 0
    assert.equal(await feishu.sendText('chat', benign), 'om_text')
    assert.equal(await feishu.sendTextRaw('chat', benign), 'om_raw')
    assert.deepEqual(sent, [benign, benign])
  `)
})

test('Drive explicit retryable errors use the shared bounded retry policy', async () => {
  await runIsolated(`
    const { withFeishuRetry, FeishuRequestError } = await import('./src/feishu-retry')
    let attempts = 0
    const value = await withFeishuRetry('Drive upload', async () => {
      if (++attempts < 3) throw new FeishuRequestError('can retry', 400, 1061045)
      return 'uploaded'
    })
    assert.equal(value, 'uploaded')
    assert.equal(attempts, 3)
    assert.deepEqual(delays, [1000, 4000])
  `)
})

test('outbound SDK requests recover after 55 seconds with their original UUID and remaining transport timeout', async () => {
  await runIsolated(`
    const calls = [], failures = []
    const started = now
    feishu.client.im.message.create = args => feishu.client.httpInstance.request({
      url: 'https://example.invalid/output', method: 'POST', data: args.data,
      adapter: async config => {
        calls.push(JSON.parse(config.data))
        assert.equal(config.timeout, calls.length === 1 ? 15000 : 5000)
        assert.ok(config.signal instanceof AbortSignal)
        if (calls.length === 1) throw Object.assign(new Error('brief outage'), {
          response: { status: 503, data: { code: 99991400, msg: 'try later', log_id: 'recoverable' }, headers: { 'retry-after': '55' } },
        })
        return { config, data: { code: 0, data: { message_id: 'recovered' } }, status: 200, statusText: 'OK', headers: {} }
      },
    })
    assert.equal(await feishu.sendText('chat', 'pending output', error => failures.push(error)), 'recovered')
    assert.equal(now - started, 55000)
    assert.deepEqual(delays, [55000])
    assert.equal(failures.length, 0)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].uuid, calls[1].uuid)
    assert.equal(calls[0].content, calls[1].content)
  `)
})

test('outbound failure callbacks wait one minute and preserve final diagnostics without repeating permanent rejections', async () => {
  await runIsolated(`
    for (const permanent of [false, true]) {
      const started = now, failures = []
      let attempts = 0
      delays.length = 0
      feishu.client.im.message.create = async () => {
        attempts++
        assert.equal(failures.length, 0)
        return { code: permanent ? 230001 : 230020, msg: permanent ? 'invalid receiver' : 'temporary limit', error: { log_id: 'final-' + attempts } }
      }
      assert.equal(await feishu.sendCard('chat', {}, error => {
        assert.equal(now - started, 60000)
        failures.push(error)
      }), null)
      assert.equal(attempts, permanent ? 1 : 6)
      assert.equal(failures.length, 1)
      assert.equal(failures[0].logId, 'final-' + attempts)
      assert.equal(failures[0].apiMessage, permanent ? 'invalid receiver' : 'temporary limit')
      assert.equal(now - started, 60000)
    }
  `)
})

test('chat-tail reads and ordinary card replacements share the output recovery policy', async () => {
  await runIsolated(`
    for (const kind of ['tail', 'patch']) {
      const started = now
      let attempts = 0
      const argsSeen = []
      const operation = async args => {
        argsSeen.push(args)
        if (++attempts === 1) throw Object.assign(new Error('brief outage'), {
          response: { status: 503, headers: { 'retry-after': '55' } },
        })
        return { code: 0, data: { items: [{ message_id: 'actual-tail' }] } }
      }
      if (kind === 'tail') {
        feishu.client.im.message.list = operation
        assert.equal(await feishu.getChatTailMessageId('chat'), 'actual-tail')
      } else {
        feishu.client.im.v1.message.patch = operation
        await feishu.updateCard('card-message', { schema: '2.0', body: { elements: [] } })
      }
      assert.equal(now - started, 55000)
      assert.equal(attempts, 2)
      assert.deepEqual(argsSeen[0], argsSeen[1])
    }
  `)
})

test('expired token waiters stop output without cancelling the shared refresh or sending a late upload', async () => {
  await runIsolated(`
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const root = mkdtempSync(join(tmpdir(), 'lodestar-token-deadline-'))
    const png = join(root, 'picture.png')
    writeFileSync(png, 'image bytes')
    const originalTimeout = AbortSignal.timeout
    const timers = [], failures = []
    let resolveToken, tokenCalls = 0, uploadCalls = 0
    AbortSignal.timeout = ms => {
      const controller = new AbortController()
      timers.push({ ms, controller })
      return controller.signal
    }
    globalThis.fetch = async url => {
      if (String(url).includes('/tenant_access_token/')) {
        tokenCalls++
        return new Promise(resolve => { resolveToken = resolve })
      }
      uploadCalls++
      throw new Error('expired operation must not upload')
    }
    try {
      const started = now
      // The inline (formula) policy: its one-minute window ends while the token refresh is still pending.
      const upload = feishu.uploadImageKey(png, error => failures.push(error), { inline: true })
      while (!resolveToken) await new Promise(resolve => originalSetTimeout(resolve, 0))
      const shared = feishu.getTenantToken()
      assert.equal(tokenCalls, 1)
      const waiter = timers.find(timer => timer.ms === 60000)
      assert.ok(waiter)
      now += 60000
      waiter.controller.abort(new DOMException('waiter expired', 'TimeoutError'))
      assert.equal(await upload, null)
      assert.equal(now - started, 60000)
      assert.equal(failures.length, 1)
      assert.equal(uploadCalls, 0)
      assert.equal(timers.find(timer => timer.ms === 15000).controller.signal.aborted, false)
      resolveToken(Response.json({ code: 0, tenant_access_token: 'shared-token' }))
      assert.equal(await shared, 'shared-token')
      await Promise.resolve()
      assert.equal(uploadCalls, 0)
    } finally {
      AbortSignal.timeout = originalTimeout
      rmSync(root, { recursive: true, force: true })
    }
  `)
})

test('urgent push logs a failed token refresh instead of rejecting its fire-and-forget callers', async () => {
  await runIsolated(`
    let tokenRequests = 0
    globalThis.fetch = async () => { tokenRequests++; throw new Error('ECONNREFUSED simulated outage') }
    // Turn completion and approval prompts call this without awaiting it; a rejection
    // would reach the daemon's unhandledRejection handler and shut the daemon down.
    await assert.doesNotReject(feishu.urgentApp('om_message', ['ou_user']))
    assert.ok(tokenRequests > 0)
  `)
})

test('urgent delivery confirms acceptance, bounds transient retries, and drops obsolete targets', async () => {
  const logs = await runIsolated(`
    const requests = []
    let response
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 't' })
      requests.push([String(url), init.method, init.body])
      return response()
    }
    const send = check => feishu.urgentApp('om_urgent', ['ou_user'], check, {
      notice: 'agent', provider: 'claude', trigger: 'bg_task_resume', chatId: 'oc_private',
    })
    response = () => requests.length < 3 ? new Response('busy', { status: 503 }) : Response.json({ code: 0 })
    assert.equal(await send(), true)
    assert.deepEqual(delays, [1000, 4000])
    assert.equal(requests.length, 3)
    assert.deepEqual(requests[2], requests[0])
    requests.length = delays.length = 0
    response = () => Response.json({ code: 230052, msg: 'forbidden private-body' })
    assert.equal(await send(), false)
    response = () => Response.json({ code: 0, data: { invalid_user_id_list: ['ou_user'] } })
    assert.equal(await send(), false)
    assert.equal(requests.length, 2)
    assert.deepEqual(delays, [])
    response = () => new Response('busy', { status: 429 })
    assert.equal(await send(() => requests.length === 2), false)
    assert.equal(requests.length, 3)
    assert.deepEqual(delays, [1000])
    assert.equal(await send(), false)
    assert.equal(requests.length, 6)
  `)
  const context = 'notice=agent provider=claude trigger=bg_task_resume'
  expect(logs).toContain('feishu urgent delivery accepted ' + context + ' attempt=3')
  expect(logs).toContain('feishu urgent delivery failed ' + context + ' attempt=1 code=230052')
  expect(logs).toContain('feishu urgent delivery partially rejected ' + context + ' attempt=1')
  expect(logs).toContain('feishu urgent delivery superseded ' + context + ' attempt=1')
  expect(logs).not.toMatch(/om_urgent|ou_user|oc_private|private-body/)
})

test('urgent push refuses a message id that is not a single path segment and encodes the rest', async () => {
  await runIsolated(`
    const urls = []
    globalThis.fetch = async url => {
      urls.push(String(url))
      return String(url).includes('/tenant_access_token/')
        ? Response.json({ code: 0, tenant_access_token: 'test-token' })
        : Response.json({ code: 0, data: {} })
    }
    for (const messageId of ['..', '.', '../../chats/oc_x', 'om_a/b', 'om_a#b', 'om_a?b=1', 'om_%2e%2e']) {
      await feishu.urgentApp(messageId, ['ou_user'])
    }
    assert.deepEqual(urls, [])
    await feishu.urgentApp('om_message-1.v2', ['ou_user'])
    assert.equal(urls.at(-1), feishu.OPEN_API_BASE + '/im/v1/messages/om_message-1.v2/urgent_app?user_id_type=open_id')
  `)
})

test('interactive card replacement requires explicit API confirmation', async () => {
  await runIsolated(`
    const card = { schema: '2.0', body: { elements: [] } }
    for (const response of [undefined, null, {}, { data: {} }, { code: '0' }, { code: 230001, msg: 'invalid card' }]) {
      feishu.client.im.v1.message.patch = async () => response
      await assert.rejects(feishu.updateCard('message', card), /feishu message.patch failed/)
    }
    feishu.client.im.v1.message.patch = async args => {
      assert.equal(args.path.message_id, 'message')
      assert.deepEqual(JSON.parse(args.data.content), card)
      return { code: 0 }
    }
    await feishu.updateCard('message', card)
  `)
})

test('the 1:1 panel refresh update fails fast on a definitive rejection and retries transient errors only within 20 seconds', async () => {
  await runIsolated(`
    const card = { schema: '2.0', body: { elements: [] } }
    // A definitive rejection (e.g. a message too old to update) is thrown at once: no retry and
    // no one-minute output grace period, so the caller can send a new panel straight away.
    let attempts = 0
    let started = now
    feishu.client.im.v1.message.patch = async () => { attempts++; return { code: 230001, msg: 'definitive rejection' } }
    await assert.rejects(feishu.updateCardFailFast('om_secret_panel', card), error => {
      assert.match(String(error.message), /feishu message\\.patch/)
      // The error never names the message.
      assert.doesNotMatch(String(error.message), /om_secret_panel/)
      return true
    })
    assert.equal(attempts, 1)
    assert.equal(now - started, 0)

    // A transient failure is retried with the usual backoff.
    attempts = 0
    started = now
    feishu.client.im.v1.message.patch = async args => {
      assert.equal(args.path.message_id, 'om_panel')
      assert.deepEqual(JSON.parse(args.data.content), card)
      return ++attempts === 1 ? { code: 230020, msg: 'temporary limit' } : { code: 0 }
    }
    await feishu.updateCardFailFast('om_panel', card)
    assert.equal(attempts, 2)
    assert.equal(now - started, 3000)

    // One that never recovers gives up when the 20-second window closes, not after a minute.
    attempts = 0
    started = now
    feishu.client.im.v1.message.patch = async () => { attempts++; return { code: 230020, msg: 'temporary limit' } }
    await assert.rejects(feishu.updateCardFailFast('om_panel', card), /temporary limit/)
    assert.equal(attempts, 3)
    assert.equal(now - started, 20000)

    // Success still needs the explicit API confirmation.
    for (const response of [undefined, {}, { code: '0' }]) {
      feishu.client.im.v1.message.patch = async () => response
      await assert.rejects(feishu.updateCardFailFast('om_panel', card), /feishu message\\.patch failed/)
    }
  `)
})

test('simultaneous same-name attachments retain separate bytes in the shared inbox', async () => {
  await runIsolated(`
    const { readFileSync, rmSync } = await import('node:fs')
    const originalNow = Date.now
    const paths = []
    try {
      Date.now = () => 1800000000000
      globalThis.fetch = async url => {
        if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'test-token' })
        return new Response(String(url).includes('/message-a/') ? 'first private report' : 'second private report')
      }
      paths.push(...await Promise.all([
        feishu.downloadAttachment('message-a', 'key-a', 'file', 'report.txt'),
        feishu.downloadAttachment('message-b', 'key-b', 'file', 'report.txt'),
      ]))
      assert.ok(paths.every(path => typeof path === 'string'))
      assert.notEqual(paths[0], paths[1], 'shared inbox paths must not collide across messages')
      assert.equal(readFileSync(paths[0], 'utf8'), 'first private report')
      assert.equal(readFileSync(paths[1], 'utf8'), 'second private report')
    } finally {
      Date.now = originalNow
      for (const path of new Set(paths)) if (path) rmSync(path, { force: true })
    }
  `)
})

test('attachment downloads refuse ids that are not single path segments and stream bodies to a private file', async () => {
  await runIsolated(`
    const { readFileSync, readdirSync, rmSync, statSync } = await import('node:fs')
    const { attachmentDir } = await import('./src/attachments')
    const urls = []
    let body = () => new Response('unused')
    globalThis.fetch = async url => {
      urls.push(String(url))
      if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'test-token' })
      return body()
    }
    // A post's image_key/file_key comes from message content: a crafted key must not walk the
    // authenticated request onto another OpenAPI path.
    for (const [messageId, key] of [
      ['om_message', '..'], ['om_message', '.'], ['om_message', '../../../chats/oc_x'], ['om_message', 'img#frag'],
      ['om_message', 'img?type=x'], ['om_message', 'img%2f'], ['om_message', ''], ['..', 'img_v3_key'], ['om/message', 'img_v3_key'],
    ]) {
      assert.equal(await feishu.downloadAttachment(messageId, key, 'image'), undefined)
    }
    assert.deepEqual(urls, [])

    // A large body reaches the disk while it is still arriving instead of being buffered whole.
    const { join } = await import('node:path')
    const chunk = new Uint8Array(1024 * 1024).fill(7)
    let pulled = 0, release
    const gate = new Promise(resolve => { release = resolve })
    body = () => new Response(new ReadableStream({
      async pull(controller) {
        if (pulled === 4) await gate
        if (pulled++ < 8) controller.enqueue(chunk); else controller.close()
      },
    }))
    const download = feishu.downloadAttachment('om_message-1', 'file_v3_00ab-cd', 'file', 'video.mp4')
    let partial = 0
    for (let attempt = 0; attempt < 400 && partial === 0; attempt++) {
      await new Promise(resolve => originalSetTimeout(resolve, 5))
      const names = readdirSync(attachmentDir()).filter(name => name.endsWith('-video.mp4'))
      partial = names.length ? statSync(join(attachmentDir(), names[0])).size : 0
    }
    assert.ok(partial > 0 && partial < 8 * 1024 * 1024, 'bytes must be on disk before the body completes: ' + partial)
    release()
    const path = await download
    try {
      assert.equal(urls.at(-1), feishu.OPEN_API_BASE + '/im/v1/messages/om_message-1/resources/file_v3_00ab-cd?type=file')
      assert.equal(statSync(path).size, 8 * 1024 * 1024)
      assert.equal(statSync(path).mode & 0o777, process.platform === 'win32' ? statSync(path).mode & 0o777 : 0o600)
      assert.equal(readFileSync(path)[5 * 1024 * 1024], 7)
    } finally { rmSync(path, { force: true }) }

    // A body that breaks mid-transfer leaves no partial file behind.
    const before = readdirSync(attachmentDir()).length
    body = () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(chunk); controller.error(new Error('connection reset')) },
    }))
    assert.equal(await feishu.downloadAttachment('om_message-2', 'file_v3_key', 'file', 'broken.bin'), undefined)
    assert.equal(readdirSync(attachmentDir()).length, before)
  `)
})

test('a failed attachment download reads at most 64 KB of the error body per attempt and retries transient 5xx failures', async () => {
  await runIsolated(`
    const { readdirSync } = await import('node:fs')
    const { attachmentDir } = await import('./src/attachments')
    const chunk = new TextEncoder().encode('{"code":234003,"msg":"' + 'x'.repeat(16 * 1024))
    let attempts = 0, cancelled = 0
    delays.length = 0
    globalThis.fetch = async url => {
      if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'test-token' })
      attempts++
      let pulled = 0, chunks = 0
      // An 8 MB error body: only its first 64 KB may be read on each attempt, the rest is cancelled.
      return new Response(new ReadableStream({
        pull(controller) {
          if (chunks++ === 512) return controller.close()
          pulled += chunk.length
          assert.ok(pulled <= 64 * 1024 + 2 * chunk.length, 'error body bytes read in one attempt: ' + pulled)
          controller.enqueue(chunk)
        },
        cancel() { cancelled++ },
      }), { status: 500, headers: { 'x-tt-logid': 'download-log' } })
    }
    let before = []
    try { before = readdirSync(attachmentDir()) } catch {}
    assert.equal(await feishu.downloadAttachment('om_message', 'file_v3_key', 'file', 'big.bin'), undefined)
    assert.equal(attempts, 3)
    assert.equal(cancelled, 3)
    assert.deepEqual(delays, [1000, 4000])
    let after = []
    try { after = readdirSync(attachmentDir()) } catch {}
    assert.deepEqual(after, before)

    // A small permanent 4xx error body is not retried and is surfaced to onError.
    let permanentAttempts = 0, reportedError
    delays.length = 0
    globalThis.fetch = async url => {
      if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'test-token' })
      permanentAttempts++
      return Response.json({ code: 234003, msg: 'resource gone' }, { status: 400, headers: { 'x-tt-logid': 'gone-log' } })
    }
    const output = []
    const originalWrite = process.stderr.write
    process.stderr.write = text => { output.push(String(text)); return true }
    try {
      assert.equal(
        await feishu.downloadAttachment('om_message', 'file_v3_gone', 'file', 'gone.bin', err => { reportedError = err }),
        undefined,
      )
    } finally { process.stderr.write = originalWrite }
    assert.equal(permanentAttempts, 1)
    assert.deepEqual(delays, [])
    assert.equal(reportedError?.code, 234003)
    assert.equal(reportedError?.logId, 'gone-log')
    assert.match(output.join(''), /feishu attachment download failed.*code=234003/)
  `)
})

test('oversized file/video attachments switch on 234037 to <=32 MB Range chunks with in-place chunk retries', async () => {
  await runIsolated(`
    const { openSync, readSync, closeSync, rmSync, statSync } = await import('node:fs')
    const chunkSize = feishu.ATTACHMENT_RANGE_CHUNK_BYTES
    assert.ok(chunkSize > 0 && chunkSize <= 32 * 1024 * 1024)
    const mib = 1024 * 1024
    // 35 MiB spans 3 chunks (16 MiB + 16 MiB + 3 MiB) using the real production chunk size.
    const totalBytes = 2 * chunkSize + 3 * mib
    const rangeHeaders = []
    let chunk1Failures = 0
    const output = []
    const originalWrite = process.stderr.write
    process.stderr.write = text => { output.push(String(text)); return true }

    const sliceStream = (start, end, truncateAfterBytes) => new ReadableStream({
      start(controller) {
        for (let pos = start; pos <= end;) {
          const blockIndex = Math.floor(pos / mib)
          const blockEnd = Math.min(end + 1, (blockIndex + 1) * mib)
          const len = blockEnd - pos
          if (truncateAfterBytes !== undefined && pos - start + len > truncateAfterBytes) {
            const cut = Math.max(0, truncateAfterBytes - (pos - start))
            if (cut > 0) controller.enqueue(new Uint8Array(cut).fill((blockIndex * 37 + 11) & 0xff))
            controller.close()
            return
          }
          controller.enqueue(new Uint8Array(len).fill((blockIndex * 37 + 11) & 0xff))
          pos = blockEnd
        }
        controller.close()
      },
    })

    globalThis.fetch = async (url, init = {}) => {
      if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'test-token' })
      const headers = new Headers(init.headers)
      const range = headers.get('range')
      if (!range) {
        return Response.json({ code: 234037, msg: 'Downloaded file size exceeds limit.' }, { status: 400 })
      }
      rangeHeaders.push(range)
      const m = /^bytes=(\\d+)-(\\d+)$/.exec(range)
      assert.ok(m, 'unexpected Range header: ' + range)
      const start = Number(m[1]), end = Number(m[2])
      assert.ok(end >= start && end - start + 1 <= 32 * 1024 * 1024, 'chunk exceeds Feishu 32 MB Range limit: ' + range)
      if (start > 0) assert.ok(end < totalBytes, 'subsequent chunk must clamp to known totalBytes: ' + range)
      const actualEnd = Math.min(end, totalBytes - 1)
      if (start === chunkSize && chunk1Failures < 2) {
        chunk1Failures++
        // First failure: silent mid-chunk truncation (detected via Content-Range length mismatch).
        if (chunk1Failures === 1) {
          return new Response(sliceStream(start, actualEnd, 2 * mib), {
            status: 206,
            headers: { 'Content-Range': 'bytes ' + start + '-' + actualEnd + '/' + totalBytes },
          })
        }
        // Second failure: transient 503 gateway error.
        return new Response('upstream busy', { status: 503 })
      }
      return new Response(sliceStream(start, actualEnd), {
        status: 206,
        headers: {
          'Content-Range': 'bytes ' + start + '-' + actualEnd + '/' + totalBytes,
          'Content-Length': String(actualEnd - start + 1),
        },
      })
    }

    let path
    try {
      delays.length = 0
      path = await feishu.downloadAttachment('om_vlog', 'file_v3_vlog', 'file', 'vlog.mp4')
      assert.equal(typeof path, 'string')
      assert.equal(statSync(path).size, totalBytes)
      assert.deepEqual(rangeHeaders, [
        'bytes=0-' + (chunkSize - 1),
        'bytes=' + chunkSize + '-' + (2 * chunkSize - 1),
        'bytes=' + chunkSize + '-' + (2 * chunkSize - 1),
        'bytes=' + chunkSize + '-' + (2 * chunkSize - 1),
        'bytes=' + (2 * chunkSize) + '-' + (totalBytes - 1),
      ])
      assert.deepEqual(delays, [1000, 4000])
      // 234037 when followed by successful Range recovery must not emit a download failure log.
      assert.doesNotMatch(output.join(''), /feishu attachment download failed|code=234037/)

      // Verify every single MiB block landed at the exact byte offset without corruption from the retried chunk.
      const fd = openSync(path, 'r')
      try {
        const probe = new Uint8Array(16)
        for (let blockIndex = 0; blockIndex < totalBytes / mib; blockIndex++) {
          for (const offset of [blockIndex * mib, blockIndex * mib + mib - 16]) {
            readSync(fd, probe, 0, 16, offset)
            const expected = (blockIndex * 37 + 11) & 0xff
            assert.ok(probe.every(byte => byte === expected), 'corrupt byte at block ' + blockIndex + ' offset ' + offset)
          }
        }
      } finally { closeSync(fd) }

      // Images do not support Feishu Range downloads: 234037 fails cleanly without Range retries.
      rangeHeaders.length = 0
      let imageError
      assert.equal(
        await feishu.downloadAttachment('om_img', 'img_v3_huge', 'image', undefined, err => { imageError = err }),
        undefined,
      )
      assert.deepEqual(rangeHeaders, [])
      assert.equal(imageError?.code, 234037)

      // Unknown total in Content-Range ('*') + 234046 on the trailing fixed chunk falls back to open-ended bytes=<start>-.
      rangeHeaders.length = 0
      const unknownTotalBytes = chunkSize + 2048
      globalThis.fetch = async (url, init = {}) => {
        if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'test-token' })
        const range = new Headers(init.headers).get('range')
        if (!range) return Response.json({ code: 234037, msg: 'Downloaded file size exceeds limit.' }, { status: 400 })
        rangeHeaders.push(range)
        if (range === 'bytes=0-' + (chunkSize - 1)) {
          return new Response(new Uint8Array(chunkSize).fill(0x5a), {
            status: 206,
            headers: { 'Content-Range': 'bytes 0-' + (chunkSize - 1) + '/*' },
          })
        }
        if (range === 'bytes=' + chunkSize + '-' + (2 * chunkSize - 1)) {
          return Response.json({ code: 234046, msg: 'Range Not Satisfiable' }, { status: 400 })
        }
        assert.equal(range, 'bytes=' + chunkSize + '-')
        return new Response(new Uint8Array(2048).fill(0xa5), {
          status: 206,
          headers: { 'Content-Range': 'bytes ' + chunkSize + '-' + (unknownTotalBytes - 1) + '/' + unknownTotalBytes },
        })
      }
      const tailPath = await feishu.downloadAttachment('om_tail', 'file_v3_tail', 'file', 'tail.mp4')
      try {
        assert.equal(typeof tailPath, 'string')
        assert.equal(statSync(tailPath).size, unknownTotalBytes)
        assert.deepEqual(rangeHeaders, [
          'bytes=0-' + (chunkSize - 1),
          'bytes=' + chunkSize + '-' + (2 * chunkSize - 1),
          'bytes=' + chunkSize + '-',
        ])
      } finally { if (tailPath) rmSync(tailPath, { force: true }) }

      // Node runtime body timeout (AbortError on an expired AbortSignal.timeout) also retries cleanly.
      const originalTimeout = AbortSignal.timeout
      try {
        let controller, timeoutAttempts = 0
        delays.length = 0
        AbortSignal.timeout = () => {
          controller = new AbortController()
          return controller.signal
        }
        globalThis.fetch = async url => {
          if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'test-token' })
          if (++timeoutAttempts === 1) {
            controller.abort(new DOMException('deadline exceeded', 'TimeoutError'))
            const abortErr = new DOMException('The operation was aborted', 'AbortError')
            return new Response(new ReadableStream({ start(stream) { stream.error(abortErr) } }))
          }
          return new Response('recovered video payload')
        }
        const recoveredPath = await feishu.downloadAttachment('om_timeout', 'file_v3_timeout', 'file', 'clip.mp4')
        try {
          assert.equal(typeof recoveredPath, 'string')
          assert.equal(timeoutAttempts, 2)
          assert.deepEqual(delays, [1000])
        } finally { if (recoveredPath) rmSync(recoveredPath, { force: true }) }
      } finally { AbortSignal.timeout = originalTimeout }
    } finally {
      process.stderr.write = originalWrite
      if (path) rmSync(path, { force: true })
    }
  `)
})

test('HTML stats are delivered as one file from memory and a rejected message fails the job', async () => {
  await runIsolated(`
    const content = '<!doctype html><title>Token 月报</title>'
    let uploads = 0, sends = 0
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/tenant_access_token/')) {
        return Response.json({ code: 0, tenant_access_token: 'test-token' })
      }
      assert.ok(String(url).endsWith('/im/v1/files'))
      assert.equal(init.body.get('file_type'), 'stream')
      assert.equal(init.body.get('file_name'), 'report.html')
      assert.equal(init.body.get('file').name, 'report.html')
      assert.equal(await init.body.get('file').text(), content)
      uploads++
      return Response.json({ code: 0, data: { file_key: 'html-key' } })
    }
    feishu.client.im.message.create = async args => {
      assert.equal(args.data.receive_id, 'chat')
      assert.equal(args.data.msg_type, 'file')
      assert.equal(JSON.parse(args.data.content).file_key, 'html-key')
      return ++sends === 1 ? { code: 0, data: { message_id: 'delivered' } } : { code: 230001, msg: 'file rejected' }
    }
    await feishu.sendHtmlFile('chat', 'report.html', content)
    assert.deepEqual([uploads, sends], [1, 1])
    await assert.rejects(feishu.sendHtmlFile('chat', 'report.html', content), /file rejected/)
    assert.deepEqual([uploads, sends], [2, 2])
  `)
})

test('uploads retry token failures and rebuild multipart bodies; message retries reuse the uploaded key', async () => {
  await runIsolated(`
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const root = mkdtempSync(join(tmpdir(), 'lodestar-outbound-'))
    const png = join(root, 'picture.png')
    writeFileSync(png, 'image content')
    try {
      let tokenCalls = 0
      globalThis.fetch = async url => {
        if (String(url).includes('/tenant_access_token/')) {
          if (++tokenCalls === 1) return new Response('gateway unavailable', { status: 503 })
          return Response.json({ code: 0, tenant_access_token: 'test-token' })
        }
        return Response.json({ code: 0, data: { image_key: 'token-recovered' } })
      }
      assert.equal(await feishu.uploadImageKey(png), 'token-recovered')
      assert.equal(tokenCalls, 2)
      assert.deepEqual(delays, [3000])

      for (const [type, extension] of [['file', 'txt'], ['image', 'png']]) {
        const path = join(root, '附件.' + extension)
        writeFileSync(path, 'complete upload contents')
        const forms = [], signals = [], sends = []
        delays.length = 0
        globalThis.fetch = async (url, init) => {
          assert.ok(String(url).endsWith('/im/v1/' + type + 's'))
          forms.push(init.body)
          signals.push(init.signal)
          assert.equal(await init.body.get(type).text(), 'complete upload contents')
          assert.equal(init.body.get(type).name, '附件.' + extension)
          if (type === 'image') assert.equal(init.body.get('image_type'), 'message')
          else {
            assert.equal(init.body.get('file_type'), 'stream')
            assert.equal(init.body.get('file_name'), '附件.txt')
          }
          if (forms.length === 1) {
            writeFileSync(path, 'changed while retrying')
            throw Object.assign(new Error('connection refused'), { code: 'ConnectionRefused' })
          }
          if (forms.length === 2) return new Response('<html>bad gateway</html>', { status: 502 })
          return Response.json({ code: 0, data: { [type + '_key']: 'uploaded-once' } })
        }
        feishu.client.im.message.create = async args => {
          sends.push(args.data)
          assert.equal(args.data.msg_type, type)
          assert.equal(JSON.parse(args.data.content)[type + '_key'], 'uploaded-once')
          if (sends.length === 1) throw Object.assign(new Error('response lost'), { code: 'ETIMEDOUT' })
          return { code: 0, data: { message_id: 'delivered' } }
        }
        assert.equal(await feishu.uploadAndSend('chat', path), true)
        assert.equal(forms.length, 3, 'send retry must not upload again')
        assert.equal(new Set(forms).size, 3)
        assert.equal(new Set(signals).size, 3)
        assert.equal(sends.length, 2)
        assert.equal(sends[0].uuid, sends[1].uuid)
        assert.deepEqual(delays, [3000, 8000, 3000])
      }
      for (const [failure, delay] of [
        [() => new Response('busy', { status: 429, headers: { 'Retry-After': '2' } }), 3000],
        [() => Response.json({ code: 99991400, msg: 'rate limited' }, { status: 400, headers: { 'x-ogw-ratelimit-reset': '2' } }), 3000],
        [() => { throw new DOMException('upload timed out', 'TimeoutError') }, 3000],
      ]) {
        let attempts = 0
        delays.length = 0
        globalThis.fetch = async () => ++attempts === 1 ? failure() : Response.json({ code: 0, data: { image_key: 'recovered' } })
        assert.equal(await feishu.uploadImageKey(png), 'recovered')
        assert.equal(attempts, 2)
        assert.deepEqual(delays, [delay])
      }
      // node-fetch rejects a timed-out fetch/body with AbortError. The owned
      // signal's TimeoutError must still trigger retries on the Node runtime.
      const originalTimeout = AbortSignal.timeout
      try {
        for (const phase of ['headers', 'body']) {
          let controller, attempts = 0
          delays.length = 0
          AbortSignal.timeout = () => {
            controller = new AbortController()
            return controller.signal
          }
          globalThis.fetch = async () => {
            if (++attempts > 1) return Response.json({ code: 0, data: { image_key: 'after-node-timeout' } })
            controller.abort(new DOMException('deadline exceeded', 'TimeoutError'))
            const error = new DOMException('The operation was aborted', 'AbortError')
            if (phase === 'headers') throw error
            return new Response(new ReadableStream({ start(stream) { stream.error(error) } }))
          }
          assert.equal(await feishu.uploadImageKey(png), 'after-node-timeout')
          assert.equal(attempts, 2)
          assert.deepEqual(delays, [3000])
        }
      } finally { AbortSignal.timeout = originalTimeout }
    } finally { rmSync(root, { recursive: true, force: true }) }
  `)
})

test('file uploads allow five-minute attempts and keep retrying until the 32-minute window ends, including Node timeout errors', async () => {
  await runIsolated(`
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const root = mkdtempSync(join(tmpdir(), 'lodestar-slow-upload-'))
    const path = join(root, 'video.mp4')
    writeFileSync(path, 'video bytes')
    const originalTimeout = AbortSignal.timeout
    try {
      globalThis.fetch = async () => Response.json({ code: 0, tenant_access_token: 'test-token' })
      await feishu.getTenantToken()
      const timers = new WeakMap()
      AbortSignal.timeout = ms => {
        const controller = new AbortController()
        timers.set(controller.signal, { ms, controller })
        return controller.signal
      }
      for (const succeeds of [true, false]) {
        const started = now, starts = [], forms = [], signals = [], sent = []
        delays.length = 0
        globalThis.fetch = async (url, init) => {
          assert.ok(String(url).endsWith('/im/v1/files'))
          const timer = timers.get(init.signal)
          // Five minutes per attempt, the last one capped at what is left of the window.
          assert.equal(timer.ms, Math.min(300000, 1920000 - (now - started)))
          starts.push(now - started)
          forms.push(init.body)
          signals.push(init.signal)
          assert.equal(await init.body.get('file').text(), 'video bytes')
          if (starts.length === 6 && succeeds) {
            now += 120000
            return Response.json({ code: 0, data: { file_key: 'slow-upload' } })
          }
          now += timer.ms
          timer.controller.abort(new DOMException('upload attempt ' + starts.length + ' timed out', 'TimeoutError'))
          const error = new DOMException('The operation was aborted', 'AbortError')
          if (starts.length % 2) throw error
          return new Response(new ReadableStream({ start(stream) { stream.error(error) } }))
        }
        feishu.client.im.message.create = async args => {
          sent.push(args.data)
          return { code: 0, data: { message_id: 'result' } }
        }
        assert.equal(await feishu.uploadAndSend('chat', path), succeeds)
        const attempts = succeeds ? 6 : 7
        assert.deepEqual(starts, [0, 303000, 611000, 926000, 1241000, 1556000, 1871000].slice(0, attempts))
        assert.deepEqual(delays, [3000, 8000, 15000, 15000, 15000, 15000].slice(0, attempts - 1))
        assert.equal(new Set(forms).size, attempts)
        assert.equal(new Set(signals).size, attempts)
        assert.equal(now - started, succeeds ? 1676000 : 1920000)
        assert.equal(sent.length, 1)
        assert.equal(sent[0].msg_type, succeeds ? 'file' : 'text')
        if (succeeds) assert.equal(JSON.parse(sent[0].content).file_key, 'slow-upload')
        else assert.match(JSON.parse(sent[0].content).text, /code=23 message=upload attempt 7 timed out/)
      }
    } finally {
      AbortSignal.timeout = originalTimeout
      rmSync(root, { recursive: true, force: true })
    }
  `)
})

test('file uploads honor server cooldown and cap their last request at the remaining total budget', async () => {
  await runIsolated(`
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const root = mkdtempSync(join(tmpdir(), 'lodestar-upload-deadline-'))
    const path = join(root, 'report.txt')
    writeFileSync(path, 'report')
    const originalTimeout = AbortSignal.timeout
    try {
      globalThis.fetch = async () => Response.json({ code: 0, tenant_access_token: 'test-token' })
      await feishu.getTenantToken()
      const timeouts = [], notices = []
      let controller, attempts = 0
      AbortSignal.timeout = ms => {
        timeouts.push(ms)
        controller = new AbortController()
        return controller.signal
      }
      globalThis.fetch = async () => {
        if (++attempts === 1) return new Response('busy', { status: 503, headers: { 'Retry-After': '1800' } })
        now += timeouts.at(-1)
        controller.abort(new DOMException('total upload deadline', 'TimeoutError'))
        throw new DOMException('The operation was aborted', 'AbortError')
      }
      feishu.client.im.message.create = async args => {
        notices.push(JSON.parse(args.data.content).text)
        return { code: 0, data: { message_id: 'error-notice' } }
      }
      const started = now
      assert.equal(await feishu.uploadAndSend('chat', path), false)
      assert.equal(attempts, 2)
      assert.deepEqual(timeouts, [300000, 120000])
      assert.deepEqual(delays, [1800000])
      assert.equal(now - started, 1920000)
      assert.equal(notices.length, 1)
      assert.match(notices[0], /code=23 message=total upload deadline/)
    } finally {
      AbortSignal.timeout = originalTimeout
      rmSync(root, { recursive: true, force: true })
    }
  `)
})

test('upload and send exhaustion produce visible errors; invalid files and permanent rejections do not retry', async () => {
  await runIsolated(`
    const { mkdtempSync, writeFileSync, rmSync, openSync, ftruncateSync, closeSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const root = mkdtempSync(join(tmpdir(), 'lodestar-outbound-fail-'))
    const path = join(root, 'report.txt')
    writeFileSync(path, 'report')
    const notices = [], sends = []
    feishu.client.im.message.create = async args => {
      if (args.data.msg_type === 'text') {
        notices.push(JSON.parse(args.data.content).text)
        return { code: 0, data: { message_id: 'error-notice' } }
      }
      sends.push(args.data)
      throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })
    }
    let uploads = 0
    globalThis.fetch = async url => {
      if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'test-token' })
      uploads++
      return Response.json({ code: 0, data: { file_key: 'uploaded-key' } })
    }
    try {
      assert.equal(await feishu.uploadAndSend('chat', path), false)
      assert.equal(uploads, 1)
      // The attachment message keeps the upload's long window: 3s, 8s, then every 15s until it closes.
      assert.equal(sends.length, 130)
      assert.equal(new Set(sends.map(send => send.uuid)).size, 1)
      assert.equal(notices.length, 1)
      assert.match(notices[0], /出站文件发送失败.*report.txt/)
      assert.deepEqual(delays.slice(0, 3), [3000, 8000, 15000])
      assert.equal(delays.reduce((sum, delay) => sum + delay, 0), 1920000)

      for (const [response, expectedAttempts, expectedWait] of [
        [() => new Response('busy', { status: 503 }), 130, 1920000],
        [() => Response.json({ code: 234002, msg: 'unauthorized' }, { status: 401 }), 1, 0],
        [() => Response.json({ code: 234001, msg: 'invalid parameters' }), 1, 0],
        [() => Response.json({ code: 0, data: {} }), 1, 0],
        [() => Response.json({ data: { file_key: 'missing-code' } }), 1, 0],
        [() => new Response('invalid JSON'), 1, 0],
        [() => { throw new DOMException('cancelled', 'AbortError') }, 1, 0],
        [() => new Response('busy', { status: 429, headers: { 'Retry-After': '120' } }), 16, 1920000],
        [() => new Response('busy', { status: 429, headers: { 'Retry-After': '2000' } }), 1, 1920000],
      ]) {
        uploads = 0; notices.length = 0; sends.length = 0; delays.length = 0
        globalThis.fetch = async () => { uploads++; return response() }
        assert.equal(await feishu.uploadAndSend('chat', path), false)
        assert.equal(uploads, expectedAttempts)
        assert.equal(sends.length, 0)
        assert.equal(notices.length, 1)
        assert.match(notices[0], /出站文件上传失败.*report.txt/)
        assert.match(notices[0], /code=.*message=.*log_id=/)
        assert.equal(delays.reduce((sum, delay) => sum + delay, 0), expectedWait)
      }
      globalThis.fetch = async () => { throw new Error('invalid file must not upload') }
      const fd = openSync(path, 'w')
      try { ftruncateSync(fd, feishu.MAX_UPLOAD_BYTES + 1) } finally { closeSync(fd) }
      for (const badPath of [path, root, join(root, 'missing.txt')]) {
        notices.length = 0; delays.length = 0
        assert.equal(await feishu.uploadAndSend('chat', badPath), false)
        assert.equal(notices.length, 1)
        assert.deepEqual(delays, [])
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  `)
})

// stop/kill/restart and a dissolved group cancel an attachment through its signal: the transfer,
// its retry wait and the send stop at once and post nothing; a message already sent stays.
test('a cancelled attachment stops its upload, retry wait and send without posting anything', async () => {
  await runIsolated(`
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const root = mkdtempSync(join(tmpdir(), 'lodestar-upload-cancel-'))
    const path = join(root, 'report.txt')
    writeFileSync(path, 'report')
    const notices = [], sends = []
    let controller, uploads = 0, onUpload, onSend
    feishu.client.im.message.create = async args => {
      if (args.data.msg_type === 'text') {
        notices.push(JSON.parse(args.data.content).text)
        return { code: 0, data: { message_id: 'notice' } }
      }
      sends.push(args.data)
      onSend?.()
      return { code: 0, data: { message_id: 'delivered' } }
    }
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'test-token' })
      uploads++
      return onUpload(init)
    }
    const stop = reason => controller.abort(new DOMException(reason, 'AbortError'))
    const run = async (upload, send) => {
      controller = new AbortController()
      uploads = 0; notices.length = 0; sends.length = 0; delays.length = 0
      onUpload = upload
      onSend = send
      return await feishu.uploadAndSend('chat', path, controller.signal).then(value => ({ value }), error => ({ error }))
    }
    try {
      // During the transfer: the request itself is aborted with the caller's reason.
      let result = await run(init => {
        stop('用户停止了任务')
        assert.equal(init.signal.aborted, true)
        throw init.signal.reason
      })
      assert.equal(result.error?.name, 'AbortError')
      assert.equal(result.error?.message, '用户停止了任务')
      assert.deepEqual([uploads, sends.length, notices.length], [1, 0, 0])

      // During the wait after a transient failure: no second attempt.
      result = await run(() => {
        originalSetTimeout(() => stop('已终止'), 0)
        return new Response('busy', { status: 503 })
      })
      assert.equal(result.error?.message, '已终止')
      assert.deepEqual([uploads, sends.length, notices.length], [1, 0, 0])

      // Uploaded, then cancelled before the message goes out: nothing is sent.
      result = await run(() => {
        stop('会话正在重启')
        return Response.json({ code: 0, data: { file_key: 'uploaded' } })
      })
      assert.equal(result.error?.message, '会话正在重启')
      assert.deepEqual([uploads, sends.length, notices.length], [1, 0, 0])

      // Cancelled while the message is already being sent: it went out, so it counts as delivered.
      result = await run(() => Response.json({ code: 0, data: { file_key: 'uploaded' } }), () => stop('用户停止了任务'))
      assert.equal(result.value, true)
      assert.deepEqual([uploads, sends.length, notices.length], [1, 1, 0])

      // Already cancelled: nothing is read or uploaded.
      controller = new AbortController()
      stop('群已解散')
      uploads = 0
      const early = await feishu.uploadAndSend('chat', path, controller.signal).then(() => null, error => error)
      assert.equal(early?.message, '群已解散')
      assert.equal(uploads, 0)

      for (const stage of ['request', 'backoff']) {
        controller = new AbortController()
        uploads = 0
        onUpload = init => {
          if (stage === 'request') {
            stop('取消生图')
            assert.equal(init.signal.aborted, true)
            throw init.signal.reason
          }
          originalSetTimeout(() => stop('取消生图'), 0)
          return new Response('busy', { status: 503 })
        }
        const aborted = await feishu.uploadImageKey(path, undefined, { signal: controller.signal }).then(() => null, error => error)
        assert.equal(aborted?.message, '取消生图')
        assert.equal(uploads, 1)
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  `)
})

// Uploading several large files at once over a slow uplink let every one of them time out, again and again.
async function runUploadQueue(script: string): Promise<void> {
  await runIsolated(`
    const { mkdtempSync, writeFileSync, truncateSync, rmSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const root = mkdtempSync(join(tmpdir(), 'lodestar-upload-queue-'))
    const file = (name, bytes = feishu.QUEUED_UPLOAD_BYTES + 1) => {
      const path = join(root, name)
      writeFileSync(path, '')
      truncateSync(path, bytes)
      return path
    }
    const realWait = ms => new Promise(resolve => originalSetTimeout(resolve, ms))
    const until = async (condition, what) => {
      for (let i = 0; !condition(); i++) {
        assert.ok(i < 1000, 'timed out waiting for ' + what)
        await realWait(5)
      }
    }
    // An upload waiting in the queue listens for its caller's cancellation meanwhile.
    const send = (chat, path) => {
      const controller = new AbortController()
      const { signal } = controller
      const listen = signal.addEventListener.bind(signal)
      let waiting = false
      signal.addEventListener = (...args) => { waiting = true; listen(...args) }
      return {
        controller,
        entered: () => waiting || requests.some(item => path.endsWith(item.name)),
        result: feishu.uploadAndSend(chat, path, signal).catch(error => error.message),
      }
    }
    const originalTimeout = AbortSignal.timeout
    let limit = 0
    // Every request stays open until the test answers it.
    const requests = [], notices = [], delivered = []
    const inFlight = prefix => requests.filter(item => !item.answered && item.name.startsWith(prefix))
    feishu.client.im.message.create = async args => {
      const content = JSON.parse(args.data.content)
      if (args.data.msg_type === 'text') notices.push(content.text)
      else delivered.push(content.file_key ?? content.image_key)
      return { code: 0, data: { message_id: 'message' } }
    }
    try {
      globalThis.fetch = async () => Response.json({ code: 0, tenant_access_token: 'test-token', expire: 7200000 })
      await feishu.getTenantToken()
      AbortSignal.timeout = ms => { limit = ms; return new AbortController().signal }
      globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
        const field = String(url).endsWith('/images') ? 'image' : 'file'
        const item = { name: init.body.get(field).name, limit, answered: false }
        const answer = response => { item.answered = true; resolve(response) }
        item.succeed = () => answer(Response.json({ code: 0, data: { [field + '_key']: item.name } }))
        item.fail = () => answer(new Response('busy', { status: 503 }))
        init.signal.addEventListener('abort', () => { item.answered = true; reject(init.signal.reason) }, { once: true })
        requests.push(item)
      })
      ${script}
    } finally {
      AbortSignal.timeout = originalTimeout
      rmSync(root, { recursive: true, force: true })
    }
  `)
}

test('large attachments of all chats upload one at a time without queue time counting; small files and images do not wait', async () => {
  await runUploadQueue(`
    const large = [send('chat-0', file('large-0.zip'))]
    await until(() => requests.length === 1, 'the first upload')
    for (let i = 1; i < 10; i++) large.push(send('chat-' + i % 2, file('large-' + i + '.zip')))
    const direct = [send('chat-1', file('small.pdf', feishu.QUEUED_UPLOAD_BYTES)), send('chat-1', file('photo.png', feishu.MAX_IMAGE_UPLOAD_BYTES))]
    await until(() => inFlight('small').length && inFlight('photo').length, 'the small file and the image')
    await until(() => large.every(item => item.entered()), 'the large files to queue')
    assert.deepEqual(inFlight('large').map(item => item.name), ['large-0.zip'])
    inFlight('small')[0].succeed()
    inFlight('photo')[0].succeed()
    await until(() => delivered.length === 2, 'the small file and the image in the chat')

    // The first one fails once and goes back to the end; the others then take four minutes each.
    const started = now
    inFlight('large')[0].fail()
    for (let done = 0; done < 10; done++) {
      await until(() => inFlight('large').length, 'the next upload')
      const [current, ...others] = inFlight('large')
      assert.deepEqual(others, [])
      assert.equal(current.limit, 300000)
      now += 4 * 60000
      current.succeed()
    }
    assert.ok(now - started > 32 * 60000)
    assert.deepEqual(await Promise.all([...large, ...direct].map(item => item.result)), Array(12).fill(true))
    assert.equal(requests.at(-1).name, 'large-0.zip')
    assert.equal(requests.length, 13)
    assert.equal(new Set(delivered).size, 12)
    assert.deepEqual(notices, [])
  `)
}, 20_000)

test('a queued large attachment is cancelled at once and nothing overtakes the upload in progress', async () => {
  await runUploadQueue(`
    const uploads = []
    for (const name of ['running', 'queued', 'next']) {
      uploads.push(send('chat-' + name, file(name + '.zip')))
      await until(uploads.at(-1).entered, name + ' to queue')
    }
    const [running, queued, next] = uploads
    await until(() => requests.length, 'the first upload')
    queued.controller.abort(new DOMException('用户停止了任务', 'AbortError'))
    assert.equal(await Promise.race([queued.result, realWait(500).then(() => 'still waiting')]), '用户停止了任务')
    await realWait(20)
    assert.deepEqual(requests.map(item => item.name), ['running.zip'])
    requests[0].succeed()
    await until(() => requests.length === 2, 'the next upload')
    requests[1].succeed()
    assert.deepEqual(await Promise.all([running.result, next.result]), [true, true])
    assert.deepEqual(delivered, ['running.zip', 'next.zip'])
    assert.deepEqual(notices, [])
  `)
}, 20_000)

test('large attachments that cannot get through take turns and all report within about one recovery window', async () => {
  await runUploadQueue(`
    const started = now
    const uploads = ['a', 'b', 'c'].map(name => send('chat-' + name, file(name + '.zip')))
    await until(() => requests.length && uploads.every(item => item.entered()), 'all of them to queue')
    while (notices.length < uploads.length) {
      const open = inFlight('')
      assert.ok(open.length <= 1, 'large uploads overlap')
      if (open.length) { now += 60000; open[0].fail() }
      await realWait(1)
    }
    assert.deepEqual(await Promise.all(uploads.map(item => item.result)), [false, false, false])
    assert.equal(new Set(requests.slice(0, 3).map(item => item.name)).size, 3)
    assert.ok(now - started < 40 * 60000, 'failures are reported one window after another')
  `)
}, 20_000)

// The file is checked and read through one descriptor, so a path that turns into a FIFO
// cannot block the open or the read; uploads read no more than the checked size.
test.skipIf(process.platform === 'win32')('outbound uploads refuse a FIFO at once instead of blocking on it', async () => {
  await runIsolated(`
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { execFileSync } = await import('node:child_process')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const root = mkdtempSync(join(tmpdir(), 'lodestar-outbound-fifo-'))
    const notices = [], failures = []
    feishu.client.im.message.create = async args => {
      notices.push(JSON.parse(args.data.content).text)
      return { code: 0, data: { message_id: 'notice' } }
    }
    globalThis.fetch = async () => { throw new Error('a FIFO must not upload') }
    try {
      for (const name of ['pipe.txt', 'pipe.png']) {
        const fifo = join(root, name)
        execFileSync('mkfifo', [fifo])
        let timer
        const settled = await Promise.race([
          Promise.all([feishu.uploadAndSend('chat', fifo), feishu.uploadImageKey(fifo, error => failures.push(error))]),
          new Promise(resolve => { timer = originalSetTimeout(() => resolve('blocked'), 3000) }),
        ])
        clearTimeout(timer)
        assert.deepEqual(settled, [false, null])
      }
      assert.equal(notices.length, 2)
      assert.ok(notices.every(text => text.includes('路径不是文件')))
      assert.equal(failures.length, 2)
      assert.ok(failures.every(error => error.message === '路径不是普通文件'))
    } finally { rmSync(root, { recursive: true, force: true }) }
  `)
})


test('SDK logger drops normal chatter and excludes identities, bodies, paths and credentials from failures', async () => {
  await runIsolated(`
    const output = []
    const originalWrite = process.stderr.write
    process.stderr.write = chunk => { output.push(String(chunk)); return true }
    try {
      const privateText = 'user-private@example.invalid oc_private_chat project-private /Users/private/report.txt Bearer private-token'
      const details = Object.assign(new Error('permission denied ' + privateText), {
        code: 'EACCES', response: { status: 403, data: { code: 99991672, msg: privateText } },
        config: { headers: { Authorization: privateText }, data: privateText },
      })
      for (const level of ['info', 'debug', 'trace']) feishu.client.logger[level](privateText, details)
      assert.equal(output.length, 0)
      feishu.client.logger.error(details)
      feishu.client.logger.warn(details)
      const text = output.join('')
      assert.match(text, /feishu sdk error/)
      assert.match(text, /status=403/)
      assert.match(text, /code=99991672/)
      assert.doesNotMatch(text, /user-private|oc_private_chat|project-private|Users|report[.]txt|private-token|Authorization/)
    } finally { process.stderr.write = originalWrite }
  `)
})

test('card preparation failures stop locally and report the original cause exactly once', async () => {
  await runIsolated(`
    const failures = []
    const card = { body: { elements: [{ tag: 'markdown', content: '！'.repeat(11000) }] } }
    assert.equal(await feishu.sendCard('chat', card, error => failures.push(error)), null)
    assert.match(failures[0].message, /30 KB/)
    await assert.rejects(feishu.updateCard('message', card), /30 KB/)
    for (const id of ['..', 'message/other', ' ', 'bad?query']) {
      await assert.rejects(feishu.updateCard(id, {}), /invalid message_id/)
      await assert.rejects(feishu.updateCardFailFast(id, {}), /invalid message_id/)
    }
    await assert.rejects(feishu.updateCardFailFast('message', card), /30 KB/)
    assert.equal(await feishu.sendCard('chat', { invalid: BigInt(3) }, error => failures.push(error)), null)
    assert.equal(failures.length, 2)
    assert.deepEqual(delays, [])
  `)
})

test('business rate limits honor headers over HTTP 200 and raw fallback shares the same five-per-chat window', async () => {
  await runIsolated(`
    const sdk = []
    feishu.client.im.message.create = async args => feishu.client.httpInstance.request({
      url: 'https://example.invalid/open-apis/im/v1/messages', method: 'POST', data: args.data,
      adapter: async config => {
        sdk.push(JSON.parse(config.data))
        const data = sdk.length === 1 ? { code: '230020', msg: 'busy' } : { code: 0, data: { message_id: 'ok' } }
        return { config, data, status: 200, statusText: 'OK', headers: { 'x-ogw-ratelimit-reset': '7' } }
      },
    })
    globalThis.fetch = async url => String(url).includes('/tenant_access_token/')
      ? Response.json({ code: 0, tenant_access_token: 'test-token' })
      : Response.json({ code: 0, data: { message_id: 'raw' } })
    for (let i = 0; i < 5; i++) assert.equal(await feishu.sendCard('chat', {}), 'ok')
    assert.equal(sdk[0].uuid, sdk[1].uuid)
    assert.equal(await feishu.sendTextRaw('other', 'independent'), 'raw')
    assert.deepEqual(delays, [7000])
    assert.equal(await feishu.sendTextRaw('chat', 'fallback'), 'raw')
    assert.deepEqual(delays, [7000, 1000])
  `)
})

test('long card fallbacks keep UTF-8 and chat order, stop on partial failure and reuse UUID only for retries', async () => {
  await runIsolated(`
    const parts = []
    const long = 'a'.repeat(139999) + '🌙<at user_id="all">' + ('中文\\n"🌙').repeat(24000)
    const target = feishu.neutralizeTextMentions(long)
    const accept = data => {
      assert.ok(Buffer.byteLength(data.content) < 150000)
      assert.ok(JSON.parse(data.content).text.isWellFormed())
      parts.push(data)
      return { code: 0, data: { message_id: 'part-' + parts.length } }
    }
    feishu.client.im.message.create = async args => accept(args.data)
    const receipt = feishu.sendText('chat', long)
    const next = feishu.sendText('chat', 'next')
    const id = await receipt
    await next
    assert.equal(JSON.parse(parts.pop().content).text, 'next')
    assert.equal(id, 'part-' + parts.length)
    assert.ok(parts.length >= 3)
    assert.equal(parts.map(item => JSON.parse(item.content).text).join(''), target)
    assert.equal(new Set(parts.map(item => item.uuid)).size, parts.length)
    parts.length = 0
    let first
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'test-token' })
      if (!first) { first = init.body; return new Response('temporary', { status: 503 }) }
      if (!parts.length) assert.equal(first, init.body)
      return Response.json(accept(JSON.parse(init.body)))
    }
    assert.ok(await feishu.sendTextRaw('chat', long))
    assert.equal(parts.map(item => JSON.parse(item.content).text).join(''), target)
    assert.equal(new Set(parts.map(item => item.uuid)).size, parts.length)
    assert.deepEqual(delays, [3000])
    let attempts = 0
    globalThis.fetch = async () => ++attempts === 1 ? Response.json({ code: 0, data: { message_id: 'first' } })
      : Response.json({ code: 0, data: { message_id: ' ' } })
    assert.equal(await feishu.sendTextRaw('chat', long), null)
    assert.equal(attempts, 2)
  `)
})

test('whole-card updates serialize across both patch paths, isolate different messages, and close abandoned shells', async () => {
  await runIsolated(`
    const calls = []
    let release
    const gate = new Promise(resolve => { release = resolve })
    feishu.client.im.v1.message.patch = async args => {
      const content = JSON.parse(args.data.content)
      calls.push(content)
      if (content.phase === 'pending') { await gate; return { code: 230031, msg: 'expired' } }
      return { code: 0 }
    }
    const first = feishu.updateCard('same', { phase: 'pending' }).catch(error => error)
    const final = feishu.updateCardFailFast('same', { phase: 'done' })
    await feishu.closeUninitializedCard('other', '初始化失败 <at id=all>')
    assert.equal(calls.length, 2)
    assert.equal(calls[1].config.streaming_mode, false)
    assert.doesNotMatch(calls[1].body.elements[0].content, /<at/)
    release()
    assert.equal((await first).code, 230031)
    await final
    assert.equal(calls[2].phase, 'done')
  `)
})

test('real SDK token lookup preserves HTTP 200 diagnostics and retries only the rate-limited lookup', async () => {
  await runIsolated(`
    const lark = await import('@larksuiteoapi/node-sdk')
    // im.v1.message.create is the generated SDK method, bypass the fixture's
    // default im.message.create guard while intercepting every HTTP request.
    feishu.client.im.message.create = feishu.client.im.v1.message.create
    let tokens = 0, creates = 0
    lark.defaultHttpInstance.request = async options => {
      if (options.url.endsWith('/auth/v3/tenant_access_token/internal')) {
        tokens++
        if (tokens === 1) return { data: { code: 99991672, msg: 'denied' }, headers: { 'x-tt-logid': 'token-failure' } }
        if (tokens === 2) return { data: { code: 99991400, msg: 'rate limit' }, headers: { 'retry-after': '6' } }
        return { data: { code: 0, tenant_access_token: 'local-token', expire: 7200 }, headers: {} }
      }
      assert.ok(options.url.endsWith('/im/v1/messages'))
      assert.equal(options.data.msg_type, 'interactive')
      creates++
      return { data: { code: 0, data: { message_id: 'om_local' } }, headers: {} }
    }
    let problem
    assert.equal(await feishu.sendCard('chat', {}, error => problem = error), null)
    assert.equal(problem.code, 99991672)
    assert.equal(problem.logId, 'token-failure')
    assert.equal(tokens, 1)
    assert.equal(creates, 0)
    assert.equal(await feishu.sendCard('chat', {}), 'om_local')
    assert.deepEqual(delays, [60000, 6000])
    assert.equal(tokens, 3)
    assert.equal(creates, 1)
  `)
})

test('an auto BTW requirement is forwarded message by message, and falls back to its text at once when refused', async () => {
  await runIsolated(`
    const requests = [], texts = []
    let refuse = () => false
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 't' })
      requests.push([String(url).replace(/uuid=[0-9a-f-]{36}$/, 'uuid=U'), init.method, init.body])
      return refuse(String(url)) ? Response.json({ code: 230027, msg: 'forward refused' }) : Response.json({ code: 0, data: { message_id: 'om_new' } })
    }
    feishu.client.im.message.create = async ({ params, data }) => {
      texts.push([data.receive_id, data.msg_type, JSON.parse(data.content).text])
      return { code: 0, data: { message_id: 'om_text' } }
    }
    const first = { text: '登录页要点两次', files: ['/tmp/private/1766590000000-3f2504e0-4f89-41d3-9a0c-0305e82c3301-截图.png'], messageIds: ['om_a', 'om_b'] }
    await feishu.postRequirement('oc_new', first)
    assert.deepEqual(requests, ['om_a', 'om_b'].map(id => [
      feishu.OPEN_API_BASE + '/im/v1/messages/' + id + '/forward?receive_id_type=chat_id&uuid=U', 'POST', '{"receive_id":"oc_new"}']))
    assert.deepEqual(texts, [])

    requests.length = delays.length = 0
    refuse = url => url.includes('/om_a/')
    await feishu.postRequirement('oc_new', first)
    assert.equal(requests.length, 1)
    assert.deepEqual(delays, [])
    assert.deepEqual(texts, [['oc_new', 'text', '[附件] 截图.png\\n登录页要点两次']])

    feishu.client.im.message.create = async () => ({ code: 230002, msg: 'bot not in chat' })
    await assert.rejects(feishu.postRequirement('oc_new', first), /需求原文没有发到新群：.*bot not in chat/)
  `)
})
