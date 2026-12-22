import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
// 注册共享 ./feishu mock(见该文件头注释:多文件各自 mock 会互相覆盖)
import './feishu-test-mock'

const cardkit = await import('./cardkit')
const { FeishuRecoveryWindow } = await import('./feishu-retry')

interface FetchCall {
  method: string
  path: string
  body: any
}

const originalFetch = globalThis.fetch
let calls: FetchCall[] = []
let failureNotificationWait: { mockRestore(): void }

beforeEach(() => {
  // Verify failure propagation without real notification delays. Deadline
  // behavior is covered independently in cardkit-retry.test.ts.
  failureNotificationWait = spyOn(FeishuRecoveryWindow.prototype, 'waitUntilDeadline').mockResolvedValue(undefined)
  calls = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push({
      method: String(init?.method ?? 'GET'),
      path: url.pathname.replace('/open-apis/cardkit/v1', ''),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    })
    return new Response(JSON.stringify({ code: 0, data: {} }), {
      headers: { 'Content-Type': 'application/json' },
    })
  }) as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  failureNotificationWait.mockRestore()
})

describe('cardkit card operations', () => {
  test('conversation byte budget counts initial and queued JSON and defers later tools in order', async () => {
    const cardId = 'queued_budget'
    const deferred: string[] = []
    const element = (id: string, content: string) => ({ tag: 'markdown', element_id: id, content })
    const panel = element('tool_0', '"'.repeat(6_000))
    const card = { body: { elements: [element('user_input', '字'.repeat(4_000)), element('footer', 'Thinking')] } }
    cardkit.recordCardCreated(cardId, { card, deferOverflow(id) { deferred.push(id); return true } })
    try {
      const first = cardkit.addElementResult(cardId, panel)
      const update = cardkit.replaceElementResult(cardId, 'tool_0', panel)
      const overflow = cardkit.addElementResult(cardId, element('tool_1', '🌕'.repeat(1_000)))
      expect(deferred).toEqual(['tool_1'])
      expect((await first).landed).toBe(true)
      expect((await update).landed).toBe(true)
      expect(await overflow).toEqual({ landed: false })
      expect(cardkit.isDeadElement(cardId, 'tool_1')).toBe(true)
      expect(cardkit.getElementCount(cardId)).toBe(3)
      expect(await cardkit.addElementChecked(cardId, element('tool_2', 'small'))).toBe(false)
      expect(deferred).toEqual(['tool_1', 'tool_2'])
      expect(await cardkit.replaceElementChecked(cardId, 'tool_0', element('tool_0', 'done'))).toBe(true)
      expect(calls.map(call => [call.method, call.body.sequence])).toEqual([
        ['POST', 1], ['PUT', 2], ['PUT', 3],
      ])
    } finally { await cardkit.dispose(cardId) }
  })

  test('failed and shrinking replacements and deletes release reserved space', async () => {
    const cardId = 'rejected_budget'
    const element = (id: string, n: number) => ({ tag: 'markdown', element_id: id, content: 'x'.repeat(n) })
    const card = { body: { elements: [element('tool_0', 10_000), element('footer', 10)] } }
    cardkit.recordCardCreated(cardId, { card, deferOverflow: () => true })
    try {
      const goodFetch = globalThis.fetch
      globalThis.fetch = (async () => Response.json({ code: 300121, msg: 'rejected' })) as unknown as typeof fetch
      expect(await cardkit.replaceElementChecked(cardId, 'tool_0', element('tool_0', 23_000))).toBe(false)
      globalThis.fetch = goodFetch
      expect(await cardkit.addElementChecked(cardId, element('tool_1', 10_000))).toBe(true)
      expect(await cardkit.replaceElementChecked(cardId, 'tool_0', element('tool_0', 1_000))).toBe(true)
      expect(await cardkit.addElementChecked(cardId, element('tool_2', 8_000))).toBe(true)
      await cardkit.deleteElement(cardId, 'tool_1')
      expect(await cardkit.addElementChecked(cardId, element('tool_3', 15_000))).toBe(true)
      expect(await cardkit.addElementChecked(cardId, element('tool_4', 3_000))).toBe(false)
    } finally { await cardkit.dispose(cardId) }
  })

  test('settings failures preserve the upstream error for the caller', async () => {
    const cardId = 'settings_error_details'
    cardkit.recordCardCreated(cardId, 1)
    globalThis.fetch = (async () => Response.json({ code: 300317, msg: 'sequence number compare failed' },
      { headers: { 'x-tt-logid': 'settings-error-request-id' } })) as unknown as typeof fetch
    const failures: import('./cardkit').CardWriteFailure[] = []
    expect(await cardkit.patchSettingsChecked(cardId, { config: { streaming_mode: false } }, failure => { failures.push(failure) })).toBe(false)
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ cardId, operation: 'patchSettings', code: 300317, httpStatus: 200, logId: 'settings-error-request-id' })
    expect(failures[0]!.message).toContain('sequence number compare failed')
    await cardkit.dispose(cardId)
  })

  test('checked replacement returns the capacity error and does not revive disposed cards', async () => {
    const cardId = 'delegation_replace_result'
    cardkit.recordCardCreated(cardId, 1)
    globalThis.fetch = (async () => Response.json({ code: 200860, msg: 'card over max size' })) as unknown as typeof fetch
    const element = { tag: 'markdown', element_id: 'run', content: 'result' }
    const result = await cardkit.replaceElementResult(cardId, 'run', element)
    expect(result.landed).toBe(false)
    expect(result.failure).toMatchObject({ code: 200860, cardId, elementId: 'run' })
    expect(cardkit.isDeadElement(cardId, 'run')).toBe(true)
    globalThis.fetch = (async () => Response.json({ code: 0 })) as unknown as typeof fetch
    expect((await cardkit.replaceElementResult(cardId, 'run', element)).landed).toBe(true)
    await cardkit.dispose(cardId)
    expect(await cardkit.replaceElementResult(cardId, 'run', element)).toEqual({ landed: false })
  })

  test('classifies card size and component limits without treating schema errors as capacity', () => {
    expect(cardkit.isCardCapacityFailure(200860, { message: 'ErrMsg: card over max size;' })).toBe(true)
    expect(cardkit.isCardCapacityFailure(300315, {
      message: 'Failed to add element: inner code: 200860, card over max size',
    })).toBe(true)
    expect(cardkit.isCardCapacityFailure(300315, {
      message: 'Failed to add element: ErrMsg: card over max size;',
    })).toBe(true)
    expect(cardkit.isCardCapacityFailure(300305, { message: 'component limit' })).toBe(true)
    expect(cardkit.isCardCapacityFailure(300315, {
      message: 'Failed to add element: inner code: 300305, element exceeds limit',
    })).toBe(true)
    expect(cardkit.isCardCapacityFailure(300315, {
      message: 'Duplicate ID, inner code: 300301',
    })).toBe(false)
    expect(cardkit.isCardCapacityFailure(300315, {
      message: 'elementID format error. Only alphabets, numbers, and underscores are allowed. It must start with an alphabet and not exceed 20 characters; code: 300301',
    })).toBe(false)
    expect(cardkit.isCardCapacityFailure(300315, {
      message: 'number of elements in a column exceeds the maximum; code: 300301',
    })).toBe(false)
    expect(cardkit.isCardCapacityFailure(300315, {
      message: 'markdown element content exceeds maximum length; code: 300301',
    })).toBe(false)
    expect(cardkit.isCardCapacityFailure(200570, { message: 'invalid image keys' })).toBe(false)
    expect(cardkit.isCardCapacityFailure(300308, { message: 'server internal error' })).toBe(false)
    expect(cardkit.isDuplicateElementFailure(300315, { message: 'Duplicate ID; code: 300301' })).toBe(true)
    expect(cardkit.isDuplicateElementFailure(300301, { message: 'Duplicate element_id in card component.' })).toBe(true)
    expect(cardkit.isDuplicateElementFailure(300301, { message: 'elementID format error' })).toBe(false)
    expect(cardkit.isDuplicateElementFailure(300315, { message: 'elementID format error; code: 300301' })).toBe(false)
  })

  test('reports the failing card, operation, element, target and Feishu log id', async () => {
    const cardId = 'card_failure_context'
    let capturedCode: number | undefined
    let captured: any = null
    cardkit.recordCardCreated(cardId, 1, (code, failure) => {
      capturedCode = code
      captured = failure
    })
    globalThis.fetch = (async () => new Response(JSON.stringify({
      code: 300315,
      msg: 'Duplicate ID; inner code: 300301',
    }), {
      headers: {
        'Content-Type': 'application/json',
        'x-tt-logid': 'log_card_failure_context',
      },
    })) as unknown as typeof fetch

    await cardkit.addElement(cardId, {
      tag: 'markdown', element_id: 'assistant_0', content: 'x',
    }, {
      type: 'insert_before', targetElementId: 'footer',
    })

    expect(capturedCode).toBe(300315)
    expect(captured).toMatchObject({
      cardId,
      operation: 'addElement',
      elementId: 'assistant_0',
      targetElementId: 'footer',
      code: 300315,
      httpStatus: 200,
      logId: 'log_card_failure_context',
    })
    expect(captured.message).toContain('Duplicate ID')
    await cardkit.dispose(cardId)
  })

  test('capacity fingerprints follow accepted content across renumbering, updates and deletions', async () => {
    const ids = ['card_fingerprint_old', 'card_fingerprint_new']
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Response(JSON.stringify(String(init?.body).includes('oversized')
        ? { code: 200860, msg: 'card over max size' }
        : { code: 0, data: {} }), { headers: { 'Content-Type': 'application/json' } })
    ) as typeof fetch
    const element = (id: string, content: string) => ({
      tag: 'column_set', element_id: id,
      columns: [{ tag: 'column', elements: [{ tag: 'markdown', element_id: `${id}_text`, content }] }],
    })
    const reject = async (cardId: string, id: string) => {
      const result = await cardkit.addElementResult(cardId, element(id, 'oversized'))
      expect(result.landed).toBe(false)
      expect(result.failure?.capacityFingerprint).toMatch(/^[a-f0-9]{64}$/)
      return result.failure!.capacityFingerprint
    }
    try {
      for (const id of ids) cardkit.recordCardCreated(id, 2)
      await cardkit.addElement(ids[0]!, element('tool_0', 'previous'))
      await cardkit.replaceElement(ids[0]!, 'tool_0', element('tool_0', 'current'))
      const old = await reject(ids[0]!, 'assistant_5')
      await cardkit.addElement(ids[1]!, element('tool_7', 'current'))
      await cardkit.replaceElement(ids[1]!, 'footer', { tag: 'markdown', content: 'Thinking(17s)' })
      expect(await reject(ids[1]!, 'assistant_0')).toBe(old)
      await cardkit.replaceElement(ids[1]!, 'tool_7', element('tool_7', 'new output'))
      expect(await reject(ids[1]!, 'assistant_1')).not.toBe(old)
      await cardkit.deleteElement(ids[0]!, 'tool_0')
      await cardkit.deleteElement(ids[1]!, 'tool_7')
      const empty = await reject(ids[0]!, 'assistant_6')
      expect(empty).not.toBe(old)
      expect(await reject(ids[1]!, 'assistant_2')).toBe(empty)
    } finally {
      for (const id of ids) await cardkit.dispose(id)
    }
  })

  test('serializes safe markdown while preserving structured image components', async () => {
    const cardId = 'card_markdown_image_boundary'
    cardkit.recordCardCreated(cardId, 1)
    await cardkit.addElement(cardId, {
      tag: 'column_set',
      element_id: 'assistant_0',
      columns: [{
        tag: 'column',
        elements: [
          { tag: 'markdown', content: 'bad ![x](img_key)' },
          { tag: 'img', img_key: 'img_v2_uploaded' },
        ],
      }],
    })

    const add = calls.find(call =>
      call.method === 'POST' && call.path === `/cards/${cardId}/elements`
    )
    const sent = JSON.parse(add?.body.elements ?? '[]')[0]
    expect(sent.columns[0].elements[0].content).not.toContain('![')
    expect(sent.columns[0].elements[0].content).toContain('img_key')
    expect(sent.columns[0].elements[1]).toEqual({ tag: 'img', img_key: 'img_v2_uploaded' })
    await cardkit.dispose(cardId)
  })

  test('retries id_convert when Feishu has not indexed the just-sent message yet', async () => {
    let attempt = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      calls.push({
        method: String(init?.method ?? 'GET'),
        path: url.pathname.replace('/open-apis/cardkit/v1', ''),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      })
      attempt++
      if (attempt === 1) {
        return new Response(JSON.stringify({
          code: 200740,
          msg: 'ErrMsg: queried result is empty;',
        }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({
        code: 0,
        data: { card_id: 'card_ready' },
      }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    await expect(cardkit.convertMessageToCard('om_recent', { retryDelaysMs: [0, 0] }))
      .resolves.toBe('card_ready')

    expect(calls.map(call => call.path)).toEqual(['/cards/id_convert', '/cards/id_convert'])
  })

  test('id conversion rejects whitespace-only identifiers at both boundaries', async () => {
    await expect(cardkit.convertMessageToCard('  ')).rejects.toThrow('missing message_id')
    expect(calls).toHaveLength(0)
    globalThis.fetch = (async () => Response.json({ code: 0, data: { card_id: '  ' } })) as unknown as typeof fetch
    await expect(cardkit.convertMessageToCard('om_recent')).rejects.toThrow('missing card_id')
  })

  test('flush waits for queued card writes', async () => {
    const cardId = 'card_flush_queue'
    const element = { tag: 'markdown', element_id: 'assistant_0', content: 'complete assistantMessage' }

    cardkit.recordCardCreated(cardId, 1)
    const write = cardkit.addElement(cardId, element, {
      type: 'insert_before',
      targetElementId: 'footer',
    })

    await cardkit.flush(cardId)
    await write
    await cardkit.dispose(cardId)

    const add = calls.find(call =>
      call.method === 'POST' &&
      call.path === `/cards/${cardId}/elements`
    )
    expect(add?.body.type).toBe('insert_before')
    expect(add?.body.target_element_id).toBe('footer')
    expect(JSON.parse(add?.body.elements ?? '[]')).toEqual([element])
  })
})

describe('checked card writes', () => {
  let retryTimer: { mockRestore(): void }
  let retryClock: { mockRestore(): void }
  let previousProxyEnv: Record<string, string | undefined>
  beforeEach(() => {
    // HTTP is mocked; system-proxy probes must not share accelerated timers.
    const proxyKeys = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy']
    previousProxyEnv = Object.fromEntries(proxyKeys.map(key => [key, process.env[key]]))
    for (const key of proxyKeys) delete process.env[key]
    process.env.NO_PROXY = process.env.no_proxy = '*'
    // Exercise the real retry/confirmation paths without waiting through an
    // outage. Other timers (including summary coalescing) retain their timing.
    let now = Date.now()
    retryClock = spyOn(Date, 'now').mockImplementation(() => now)
    const originalSetTimeout = globalThis.setTimeout
    retryTimer = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: any, delay: number, ...args: any[]) => {
      if ([3000, 4000, 5000, 8000, 15000, 60000].includes(delay)) {
        now += delay
        return originalSetTimeout(callback, 0, ...args)
      }
      return originalSetTimeout(callback, delay, ...args)
    }) as typeof setTimeout)
  })
  afterEach(() => {
    retryTimer.mockRestore()
    retryClock.mockRestore()
    for (const [key, value] of Object.entries(previousProxyEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  test('a lost add acknowledgement followed by a duplicate reconciles once with a new PUT identity', async () => {
    const id = 'card_uncertain_add'
    const failures: import('./cardkit').CardWriteFailure[] = []
    cardkit.recordCardCreated(id, 1, (_code, failure) => { if (failure) failures.push(failure) })
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: String(init?.method), path: new URL(String(input)).pathname,
        body: JSON.parse(String(init?.body)) })
      if (calls.length === 1) return Response.json({ code: 300308, msg: 'Server Internal Error' })
      if (calls.length === 2) return Response.json({ code: 300315, msg: 'Duplicate ID; code: 300301' })
      return Response.json({ code: 0 })
    }) as typeof fetch
    try {
      const element = { tag: 'markdown', element_id: 'tool_0', content: 'working' }
      expect(await cardkit.addElementResult(id, element)).toEqual({ landed: true })
      expect(calls.map(call => call.method)).toEqual(['POST', 'POST', 'PUT'])
      expect(calls.map(call => call.body.sequence)).toEqual([1, 1, 2])
      expect(calls[0]!.body).toEqual(calls[1]!.body)
      expect(calls[2]!.body.uuid).not.toBe(calls[0]!.body.uuid)
      expect(JSON.parse(calls[2]!.body.element)).toEqual(element)
      expect(cardkit.getElementCount(id)).toBe(2)
      expect(cardkit.isDeadElement(id, 'tool_0')).toBe(false)
      expect(failures).toEqual([])
      expect(await cardkit.replaceElementChecked(id, 'tool_0', { ...element, content: 'complete' })).toBe(true)
      expect(cardkit.getElementCount(id)).toBe(2)
    } finally { await cardkit.dispose(id) }
  })

  test('a later result reconciles an uncertain add; a rejected PUT preserves diagnostics and dead state', async () => {
    const id = 'card_uncertain_result'
    cardkit.recordCardCreated(id, 1)
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: String(init?.method), path: new URL(String(input)).pathname,
        body: JSON.parse(String(init?.body)) })
      if (calls.length === 1) return Response.json({ code: 300308, msg: 'Server Internal Error' },
        { headers: { 'retry-after': '61' } })
      if (init?.method === 'POST') return Response.json({ code: 300315, msg: 'Duplicate ID; code: 300301' })
      if (calls.length === 3) return Response.json({ code: 300121, msg: 'replacement rejected' },
        { headers: { 'x-tt-logid': 'reconcile-failure' } })
      return Response.json({ code: 0 })
    }) as typeof fetch
    try {
      const element = { tag: 'markdown', element_id: 'tool_0', content: 'working' }
      expect((await cardkit.addElementResult(id, element,
        { type: 'insert_before', targetElementId: 'footer' })).landed).toBe(false)
      const failed = await cardkit.replaceElementResult(id, 'tool_0', { ...element, content: 'complete' })
      expect(failed.landed).toBe(false)
      expect(failed.failure).toMatchObject({ code: 300121, logId: 'reconcile-failure', apiMessage: 'replacement rejected' })
      expect(cardkit.getElementCount(id)).toBe(1)
      expect(cardkit.isDeadElement(id, 'tool_0')).toBe(true)
      expect(calls[1]!.body.target_element_id).toBe('footer')
      expect(await cardkit.replaceElementResult(id, 'tool_0', { ...element, content: 'latest result' })).toEqual({ landed: true })
      expect(calls.map(call => call.method)).toEqual(['POST', 'POST', 'PUT', 'POST', 'PUT'])
      expect(calls.map(call => call.body.sequence)).toEqual([1, 2, 3, 4, 5])
      expect(new Set(calls.map(call => call.body.uuid)).size).toBe(5)
      expect(JSON.parse(calls.at(-1)!.body.element).content).toBe('latest result')
      expect(cardkit.getElementCount(id)).toBe(2)
      expect(cardkit.isDeadElement(id, 'tool_0')).toBe(false)
    } finally { await cardkit.dispose(id) }
  })

  test('a duplicate does not authorize overwriting an unknown ID or a definitively rejected add', async () => {
    for (const prior of [undefined, 300121, 230020]) {
      const id = `card_unknown_duplicate_${prior ?? 'first'}`
      cardkit.recordCardCreated(id, 1)
      calls = []
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ method: String(init?.method), path: new URL(String(input)).pathname,
          body: JSON.parse(String(init?.body)) })
        if (prior !== undefined && calls.length === 1) return Response.json({ code: prior, msg: 'rejected' },
          { headers: { 'retry-after': '61' } })
        return Response.json({ code: 300315, msg: 'Duplicate ID; code: 300301' })
      }) as typeof fetch
      try {
        const element = { tag: 'markdown', element_id: 'tool_0', content: 'ours' }
        if (prior !== undefined) expect((await cardkit.addElementResult(id, element)).landed).toBe(false)
        const result = await cardkit.addElementResult(id, element)
        expect(result.failure?.code).toBe(300315)
        expect(calls.every(call => call.method === 'POST')).toBe(true)
        expect(cardkit.getElementCount(id)).toBe(1)
        expect(cardkit.isDeadElement(id, 'tool_0')).toBe(true)
      } finally { await cardkit.dispose(id) }
    }
  })

  test('reconciliation does not double-count a previously confirmed ID', async () => {
    const id = 'card_confirmed_add_count'
    cardkit.recordCardCreated(id, 1)
    let attempt = 0
    globalThis.fetch = (async () => {
      attempt++
      if (attempt === 2) return new Response('truncated success acknowledgement')
      if (attempt === 3) return Response.json({ code: 300315, msg: 'Duplicate ID; code: 300301' })
      return Response.json({ code: 0 })
    }) as unknown as typeof fetch
    try {
      const element = { tag: 'markdown', element_id: 'tool_0', content: 'first' }
      expect(await cardkit.addElementChecked(id, element)).toBe(true)
      expect(await cardkit.addElementChecked(id, { ...element, content: 'second' })).toBe(false)
      expect(await cardkit.replaceElementChecked(id, 'tool_0', { ...element, content: 'final' })).toBe(true)
      expect(attempt).toBe(4)
      expect(cardkit.getElementCount(id)).toBe(2)
      expect(await cardkit.deleteElementChecked(id, 'tool_0')).toBe(true)
      expect(cardkit.getElementCount(id)).toBe(1)
    } finally { await cardkit.dispose(id) }
  })

  test('queued body writes bypass missing live anchors while rejected PUTs keep a valid anchor', async () => {
    const id = 'card_missing_anchor'
    cardkit.recordCardCreated(id, 1)
    const element = (element_id: string) => ({ tag: 'markdown', element_id, content: 'text' })
    const before = (targetElementId: string) => ({ type: 'insert_before' as const, targetElementId })
    const send = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await send(input, init)
      return [1, 2, 4, 8].includes(calls.length) ? Response.json({ code: 300121, msg: 'rejected' }) : response
    }) as typeof fetch
    try {
      const writes = [
        cardkit.addElementChecked(id, element('task_board_live'), before('footer')),
        cardkit.addElementChecked(id, element('plan_live'), before('task_board_live')),
        cardkit.addElementChecked(id, element('body_1'), before('plan_live')),
        cardkit.replaceElementChecked(id, 'plan_live', element('plan_live')),
        cardkit.replaceElementChecked(id, 'task_board_live', element('task_board_live')),
        cardkit.addElementChecked(id, element('body_2'), before('plan_live')),
        cardkit.replaceElementChecked(id, 'plan_live', element('plan_live')),
        cardkit.replaceElementChecked(id, 'plan_live', element('plan_live')),
        cardkit.addElementChecked(id, element('body_3'), before('plan_live')),
      ]
      expect(await Promise.all(writes)).toEqual([false, false, true, false, true, true, true, false, true])
      expect(calls.map(c => c.body.target_element_id)).toEqual([
        'footer', 'footer', 'footer', 'footer', 'footer', 'task_board_live', 'task_board_live', undefined, 'plan_live',
      ])
      expect(cardkit.getElementCount(id)).toBe(6)
    } finally { await cardkit.dispose(id) }
  })

  test('a queued tool result recreates a failed placeholder with its latest content and original placement', async () => {
    const id = 'card_retry_missing_add'
    cardkit.recordCardCreated(id, 1)
    let attempt = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
      calls.push({ method: String(init?.method), path, body: JSON.parse(String(init?.body)) })
      return new Response(JSON.stringify(++attempt === 1
        ? { code: 300308, msg: 'temporary service error' }
        : { code: 0, data: {} }), { headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch
    try {
      const added = cardkit.addElementChecked(id, {
        tag: 'markdown', element_id: 'tool_0', content: 'working',
      }, { type: 'insert_before', targetElementId: 'footer' })
      const completed = cardkit.replaceElementChecked(id, 'tool_0', {
        tag: 'markdown', element_id: 'tool_0', content: 'complete result',
      })
      expect(await added).toBe(false)
      expect(await completed).toBe(true)
      expect(calls.map(call => call.method)).toEqual(['POST', 'POST'])
      expect(calls[1]!.body.target_element_id).toBe('footer')
      expect(calls[1]!.body.elements).toContain('complete result')
      expect(cardkit.isDeadElement(id, 'tool_0')).toBe(false)
      expect(cardkit.getElementCount(id)).toBe(2)
    } finally {
      await cardkit.dispose(id)
    }
  })

  test('a rejected update can recover while explicitly deleted elements stay deleted', async () => {
    const id = 'card_retry_failed_update'
    cardkit.recordCardCreated(id, 1)
    await cardkit.addElementChecked(id, { tag: 'markdown', element_id: 'tool_0', content: 'working' })
    const succeed = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({ code: 200860, msg: 'card over max size' }), {
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch
    try {
      expect(await cardkit.replaceElementChecked(id, 'tool_0', {
        tag: 'markdown', element_id: 'tool_0', content: 'oversized result',
      })).toBe(false)
      globalThis.fetch = succeed
      expect(await cardkit.replaceElementChecked(id, 'tool_0', {
        tag: 'markdown', element_id: 'tool_0', content: 'updated result',
      })).toBe(true)
      expect(await cardkit.deleteElementChecked(id, 'tool_0')).toBe(true)
      const before = calls.length
      expect(await cardkit.replaceElementChecked(id, 'tool_0', {
        tag: 'markdown', element_id: 'tool_0', content: 'late result',
      })).toBe(false)
      expect(calls).toHaveLength(before)
    } finally {
      await cardkit.dispose(id)
    }
  })

  test('deleting after a failed update actually removes the remote element', async () => {
    const id = 'card_delete_after_failed_update'
    cardkit.recordCardCreated(id, 1)
    await cardkit.addElementChecked(id, { tag: 'markdown', element_id: 'tool_0', content: 'old content' })
    const succeed = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({ code: 300308, msg: 'temporary error' }), {
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch
    try {
      expect(await cardkit.replaceElementChecked(id, 'tool_0', {
        tag: 'markdown', element_id: 'tool_0', content: 'new content',
      })).toBe(false)
      globalThis.fetch = succeed
      expect(await cardkit.deleteElementChecked(id, 'tool_0')).toBe(true)
      expect(calls.at(-1)?.method).toBe('DELETE')
      expect(cardkit.getElementCount(id)).toBe(1)
    } finally {
      await cardkit.dispose(id)
    }
  })

  test('deleting an element whose add was rejected stays local and later updates cannot recreate it', async () => {
    const id = 'card_delete_never_added'
    cardkit.recordCardCreated(id, 1)
    let addRejected = true
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(init?.method)
      calls.push({ method, path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)) })
      if (method === 'POST' && addRejected) return Response.json({ code: 300121, msg: 'invalid element' })
      // 远端没有这个元素：真的发出 DELETE 只会失败。
      if (method === 'DELETE') return Response.json({ code: 300313, msg: 'element not found' })
      return Response.json({ code: 0, data: {} })
    }) as typeof fetch
    try {
      expect(await cardkit.addElementChecked(id, { tag: 'markdown', element_id: 'row_0', content: 'never landed' })).toBe(false)
      addRejected = false
      const before = calls.length
      expect(await cardkit.deleteElementChecked(id, 'row_0')).toBe(true)
      expect(calls).toHaveLength(before)
      // 已删除的元素不会被迟到的更新重新插入。
      expect(await cardkit.replaceElementChecked(id, 'row_0', { tag: 'markdown', element_id: 'row_0', content: 'late' })).toBe(false)
      expect(calls).toHaveLength(before)
      expect(cardkit.getElementCount(id)).toBe(1)
    } finally { await cardkit.dispose(id) }
  })

  test('deleting an uncertain insertion does not subtract from the initial count', async () => {
    const id = 'card_delete_unknown_insert'
    const element = { tag: 'markdown', element_id: 'row', content: 'text' }
    cardkit.recordCardCreated(id, 2)
    const send = globalThis.fetch
    globalThis.fetch = (async () => new Response('truncated response')) as unknown as typeof fetch
    try {
      expect(await cardkit.addElementChecked(id, element)).toBe(false)
      globalThis.fetch = send
      expect(await cardkit.deleteElementChecked(id, 'row')).toBe(true)
      expect(cardkit.getElementCount(id)).toBe(2)
      // A re-add and delete in the same burst must respect queue order.
      expect(await Promise.all([
        cardkit.addElementChecked(id, element), cardkit.deleteElementChecked(id, 'row'),
      ])).toEqual([true, true])
      expect(calls.map(c => c.method)).toEqual(['DELETE', 'POST', 'DELETE'])
      expect(cardkit.getElementCount(id)).toBe(2)
    } finally { await cardkit.dispose(id) }
  })

  test('delete errors preserve upstream details without marking the element deleted', async () => {
    const cardId = 'delete_error_details'
    cardkit.recordCardCreated(cardId, 1)
    globalThis.fetch = (async () => Response.json({ code: 99992402, msg: 'field validation failed' },
      { status: 400, headers: { 'x-tt-logid': 'delete-error-request-id' } })) as unknown as typeof fetch
    const failures: import('./cardkit').CardWriteFailure[] = []
    try {
      expect(await cardkit.deleteElementChecked(cardId, 'task_row', failure => { failures.push(failure) })).toBe(false)
      expect(failures).toHaveLength(1)
      expect(failures[0]).toMatchObject({ cardId, elementId: 'task_row', operation: 'deleteElement task_row',
        code: 99992402, httpStatus: 400, logId: 'delete-error-request-id' })
      expect(failures[0]!.message).toContain('field validation failed')
      expect(cardkit.isDeadElement(cardId, 'task_row')).toBe(false)
      expect(cardkit.getElementCount(cardId)).toBe(1)
    } finally { await cardkit.dispose(cardId) }
  })

  test('patchSettingsChecked reports whether the terminal PATCH landed', async () => {
    const cardId = 'card_checked_settings'
    cardkit.recordCardCreated(cardId, 1)
    expect(await cardkit.patchSettingsChecked(cardId, { config: { streaming_mode: false } })).toBe(true)

    globalThis.fetch = (async () => new Response(JSON.stringify({ code: 300308, msg: 'settings rejected' }), {
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch
    expect(await cardkit.patchSettingsChecked(cardId, { config: { streaming_mode: false } })).toBe(false)
    await cardkit.dispose(cardId)
  })

  test('patchSettingsChecked reopens an expired stream and retries once', async () => {
    const cardId = 'card_checked_settings_reopen'
    cardkit.recordCardCreated(cardId, 1)
    let attempt = 0
    globalThis.fetch = (async () => {
      attempt++
      return new Response(JSON.stringify(attempt === 1
        ? { code: 300309, msg: 'streaming mode is closed' }
        : { code: 0, data: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    expect(await cardkit.patchSettingsChecked(cardId, { config: { streaming_mode: false } })).toBe(true)
    expect(attempt).toBe(3) // failed PATCH → reopen PATCH → terminal PATCH retry
    await cardkit.dispose(cardId)
  })

  test('replaceElementChecked reports a Feishu PUT rejection', async () => {
    const cardId = 'card_checked_replace'
    cardkit.recordCardCreated(cardId, 1)
    globalThis.fetch = (async () => new Response(JSON.stringify({ code: 300308, msg: 'element rejected' }), {
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    expect(await cardkit.replaceElementChecked(cardId, 'assistant_0', {
      tag: 'markdown', element_id: 'assistant_0', content: 'x',
    })).toBe(false)
    await cardkit.dispose(cardId)
  })

  test('a size rejection in an isolated replacement leaves the original element writable', async () => {
    const cardId = 'card_local_size_failure'
    let notifications = 0
    let attempts = 0
    cardkit.recordCardCreated(cardId, 1, () => { notifications++ })
    globalThis.fetch = (async () => new Response(JSON.stringify(++attempts === 1
      ? { code: 200860, msg: 'ErrMsg: card over max size;' }
      : { code: 0, data: {} }), {
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch

    try {
      expect(await cardkit.replaceElementChecked(cardId, 'assistant_0', {
        tag: 'column_set', element_id: 'assistant_0',
        columns: [{ tag: 'column', elements: [{ tag: 'img', img_key: 'uploaded_formula' }] }],
      }, { notifyCardFailure: false })).toBe(false)
      expect(notifications).toBe(0)
      expect(cardkit.isDeadElement(cardId, 'assistant_0')).toBe(false)
      expect(await cardkit.replaceElementChecked(cardId, 'assistant_0', {
        tag: 'markdown', element_id: 'assistant_0', content: '原始公式 $$x^2$$',
      })).toBe(true)
      expect(attempts).toBe(2)
    } finally {
      await cardkit.dispose(cardId)
    }
  })

  test('add/delete checked variants return false on rejected mutations', async () => {
    const addCard = 'card_checked_add'
    cardkit.recordCardCreated(addCard, 1)
    globalThis.fetch = (async () => new Response(JSON.stringify({ code: 300315, msg: 'add rejected' }), {
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch
    expect(await cardkit.addElementChecked(addCard, {
      tag: 'markdown', element_id: 'math_1', content: 'x',
    })).toBe(false)
    await cardkit.dispose(addCard)

    const deleteCard = 'card_checked_delete'
    cardkit.recordCardCreated(deleteCard, 2)
    globalThis.fetch = (async () => new Response(JSON.stringify({ code: 300313, msg: 'delete rejected' }), {
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch
    expect(await cardkit.deleteElementChecked(deleteCard, 'math_1')).toBe(false)
    await cardkit.dispose(deleteCard)
  })

  test('HTTP errors and malformed success bodies never count as landed writes', async () => {
    for (const [cardId, response] of [
      ['card_http_502', new Response(JSON.stringify({ msg: 'gateway error' }), {
        status: 502, headers: { 'Content-Type': 'application/json' },
      })],
      ['card_missing_code', new Response(JSON.stringify({ data: {} }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })],
    ] as const) {
      cardkit.recordCardCreated(cardId, 1)
      globalThis.fetch = (async () => response.clone()) as unknown as typeof fetch
      expect(await cardkit.replaceElementChecked(cardId, 'assistant_0', {
        tag: 'markdown', element_id: 'assistant_0', content: 'x',
      }, { notifyCardFailure: false })).toBe(false)
      await cardkit.dispose(cardId)
    }
  })

  test('a throwing card failure callback cannot poison the write queue', async () => {
    const cardId = 'card_throwing_failure_callback'
    cardkit.recordCardCreated(cardId, 1, () => { throw new Error('callback boom') })
    let attempt = 0
    globalThis.fetch = (async () => {
      attempt++
      return new Response(JSON.stringify(attempt === 1
        ? { code: 300308, msg: 'first rejected' }
        : { code: 0, data: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    expect(await cardkit.replaceElementChecked(cardId, 'assistant_0', {
      tag: 'markdown', element_id: 'assistant_0', content: 'first',
    })).toBe(false)
    expect(await cardkit.addElementChecked(cardId, {
      tag: 'markdown', element_id: 'second', content: 'second',
    })).toBe(true)
    await cardkit.dispose(cardId)
  })
})

describe('summary write coalescing', () => {
  const signal = () => {
    let resolve!: () => void
    const promise = new Promise<void>(done => { resolve = done })
    return { promise, resolve }
  }

  test('slow settings writes retain only the latest preview and cancellation prevents a late successor', async () => {
    const id = 'card_summary_inflight'
    const timers: Array<() => void> = []
    const responses: Array<(response: Response) => void> = []
    const requestsStarted = [signal(), signal()]
    const successorScheduled = signal()
    let cleaningUp = false
    const setTimeoutOriginal = globalThis.setTimeout
    globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
      if (delay !== 1500) return setTimeoutOriginal(callback, delay, ...args)
      timers.push(() => callback(...args))
      if (timers.length === 2) successorScheduled.resolve()
      return setTimeoutOriginal(() => {}, 0)
    }) as typeof setTimeout
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: String(init?.method), path: new URL(String(input)).pathname,
        body: JSON.parse(String(init?.body)) })
      // Proxy discovery may finish after an assertion has entered finally.
      // Such a late request must not strand dispose behind an unresolved mock.
      if (cleaningUp) return Response.json({ code: 0 })
      return new Promise<Response>(resolve => {
        responses.push(resolve)
        requestsStarted[responses.length - 1]?.resolve()
      })
    }) as typeof fetch
    const drainCallbacks = () => new Promise<void>(resolve => setTimeoutOriginal(resolve, 0))
    cardkit.recordCardCreated(id, 1)
    try {
      cardkit.patchSummaryThrottled(id, 'first')
      timers[0]!()
      await requestsStarted[0]!.promise
      expect(calls).toHaveLength(1)
      cardkit.patchSummaryThrottled(id, 'second')
      cardkit.patchSummaryThrottled(id, 'latest')
      expect(timers).toHaveLength(1)
      expect(calls).toHaveLength(1)
      responses[0]!(Response.json({ code: 0 }))
      await cardkit.flush(id)
      await successorScheduled.promise
      expect(timers).toHaveLength(2)
      timers[1]!()
      await requestsStarted[1]!.promise
      expect(JSON.parse(calls[1]!.body.settings).config.summary.content).toBe('latest')
      cardkit.patchSummaryThrottled(id, 'cancelled successor')
      cardkit.cancelSummary(id)
      responses[1]!(Response.json({ code: 0 }))
      await cardkit.flush(id)
      // The request has settled; now allow its cancellation callback to run.
      await drainCallbacks()
      expect(timers).toHaveLength(2)
      expect(calls).toHaveLength(2)
    } finally {
      cleaningUp = true
      globalThis.setTimeout = setTimeoutOriginal
      for (const resolve of responses) resolve(Response.json({ code: 0 }))
      await cardkit.dispose(id)
    }
  })

  test('an unchanged failed preview does not retry itself, and disposed previews cannot resume', async () => {
    const id = 'card_summary_failed'
    const timers: Array<() => void> = []
    const requestStarted = signal()
    const setTimeoutOriginal = globalThis.setTimeout
    globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
      if (delay !== 1500) return setTimeoutOriginal(callback, delay, ...args)
      timers.push(() => callback(...args))
      return setTimeoutOriginal(() => {}, 0)
    }) as typeof setTimeout
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: String(init?.method), path: new URL(String(input)).pathname,
        body: JSON.parse(String(init?.body)) })
      requestStarted.resolve()
      return Response.json({ code: 300121, msg: 'summary rejected' })
    }) as typeof fetch
    const drainCallbacks = () => new Promise<void>(resolve => setTimeoutOriginal(resolve, 0))
    cardkit.recordCardCreated(id, 1)
    try {
      cardkit.patchSummaryThrottled(id, 'same preview')
      timers[0]!()
      await requestStarted.promise
      await cardkit.flush(id)
      await drainCallbacks()
      cardkit.patchSummaryThrottled(id, 'same preview')
      expect(timers).toHaveLength(1)
      expect(calls).toHaveLength(1)
      cardkit.patchSummaryThrottled(id, 'new preview')
      expect(timers).toHaveLength(2)
      await cardkit.dispose(id)
      timers[1]!()
      await drainCallbacks()
      expect(calls).toHaveLength(1)
    } finally {
      globalThis.setTimeout = setTimeoutOriginal
      await cardkit.dispose(id)
    }
  })
})

describe('disposed card write guard (review #3)', () => {
  test('closed cards stay unwritable after thousands of newer cards, and unknown cards are never created by a write', async () => {
    const id = 'card_closed_long_ago'
    cardkit.recordCardCreated(id, 1)
    await cardkit.dispose(id)
    for (let i = 0; i < 5001; i++) {
      const newer = `card_disposal_${i}`
      cardkit.recordCardCreated(newer, 1)
      await cardkit.dispose(newer)
    }
    for (const target of [id, 'never_registered']) {
      expect(cardkit.isDisposed(target)).toBe(true)
      expect(await cardkit.addElementChecked(target, {
        tag: 'markdown', element_id: 'late', content: 'late output',
      })).toBe(false)
      expect(await cardkit.patchSettingsChecked(target, { config: { streaming_mode: true } })).toBe(false)
    }
    expect(calls).toEqual([])
  })

  test('dispose 后 addElement/replaceElement 不产生 HTTP 调用', async () => {
    const cardId = 'card_disposed_guard'
    cardkit.recordCardCreated(cardId, 1)
    await cardkit.dispose(cardId)
    const before = calls.length
    await cardkit.addElement(cardId, { tag: 'markdown', element_id: 'x1', content: 'hi' })
    await cardkit.replaceElement(cardId, 'footer', { tag: 'markdown', element_id: 'footer', content: 'f' })
    expect(calls.length).toBe(before) // 无新 HTTP
    expect(await cardkit.addElementChecked(cardId, { tag: 'markdown', element_id: 'x2', content: 'hi' })).toBe(false)
  })

  test('recordCardCreated 复活同 id 卡(新 turn 复用 card id 场景)', async () => {
    const cardId = 'card_revive'
    cardkit.recordCardCreated(cardId, 1)
    await cardkit.dispose(cardId)
    cardkit.recordCardCreated(cardId, 1)
    await cardkit.addElement(cardId, { tag: 'markdown', element_id: 'rv1', content: 'ok' })
    await cardkit.flush(cardId)
    expect(calls.some(c => c.method === 'POST' && c.path === `/cards/${cardId}/elements` && JSON.parse(c.body.elements)[0]?.element_id === 'rv1')).toBe(true)
    await cardkit.dispose(cardId)
  })

  test('a card kept after a failed terminal write is released after its TTL, never a re-registered one', async () => {
    const cardId = 'card_retained_ttl'
    cardkit.recordCardCreated(cardId, 1)
    cardkit.disposeLater(cardId, 5)
    expect(cardkit.isDisposed(cardId)).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(cardkit.isDisposed(cardId)).toBe(true)
    // 到期前同 id 重新登记的卡不受旧计时影响。
    cardkit.recordCardCreated(cardId, 1)
    cardkit.disposeLater(cardId, 5)
    cardkit.recordCardCreated(cardId, 1)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(cardkit.isDisposed(cardId)).toBe(false)
    await cardkit.dispose(cardId)
  })

  test('re-registration while disposing preserves the new owner, write order and sequence', async () => {
    const id = 'card_reopened_before_drain'
    const failures: string[] = []
    cardkit.recordCardCreated(id, 1, () => failures.push('previous'))
    const send = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await send(input, init)
      return calls.length === 1 ? Response.json({ code: 300305, msg: 'too many components' }) : response
    }) as typeof fetch
    const first = cardkit.addElementChecked(id, { tag: 'markdown', element_id: 'old', content: 'old' })
    const closing = cardkit.dispose(id)
    cardkit.recordCardCreated(id, 1, () => failures.push('new'))
    try {
      const next = cardkit.addElementChecked(id, { tag: 'markdown', element_id: 'new', content: 'new' })
      await closing
      expect(await first).toBe(false)
      expect(await next).toBe(true)
      expect(failures).toEqual(['previous'])
      expect(cardkit.isDisposed(id)).toBe(false)
      expect(calls.map(c => c.body.sequence)).toEqual([1, 2])
      expect(cardkit.getWrittenContentElementIds(id)).toEqual(['new'])
    } finally { await cardkit.dispose(id) }
  })

  test('dispose synchronously closes the enqueue gate before draining', async () => {
    const cardId = 'card_dispose_race'
    cardkit.recordCardCreated(cardId, 1)
    let releaseFetch: () => void = () => {}
    const fetchStarted = new Promise<void>(resolve => {
      globalThis.fetch = (async () => {
        resolve()
        await new Promise<void>(release => { releaseFetch = release })
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }) as unknown as typeof fetch
    })

    const first = cardkit.addElementChecked(cardId, {
      tag: 'markdown', element_id: 'first', content: 'first',
    })
    await fetchStarted
    const disposing = cardkit.dispose(cardId)
    const second = await cardkit.addElementChecked(cardId, {
      tag: 'markdown', element_id: 'second', content: 'second',
    })
    expect(second).toBe(false)
    releaseFetch()
    expect(await first).toBe(true)
    await disposing
    expect(cardkit.isDisposed(cardId)).toBe(true)
  })
})

describe('cardkit 300121 capacity classification and inline replace recovery', () => {
  test('classifies 300121 wrapping 200860 or 300305 as capacity without misclassifying 300301', () => {
    expect(cardkit.isCardCapacityFailure(300121, { message: 'Failed to replace element: inner code: 200860, card over max size' })).toBe(true)
    expect(cardkit.isCardCapacityFailure(300121, { message: 'Failed to replace element: card over max size' })).toBe(true)
    expect(cardkit.isCardCapacityFailure(300121, { message: 'Failed to replace element: inner code: 300305' })).toBe(true)
    expect(cardkit.isCardCapacityFailure(300121, { message: 'number of card components exceeds limit' })).toBe(true)
    expect(cardkit.isCardCapacityFailure(300121, { message: 'markdown element content exceeds maximum length; code: 300301' })).toBe(false)
    expect(cardkit.isCardCapacityFailure(300121, { message: 'element does not exist' })).toBe(false)
    expect(cardkit.isMissingElementFailure(300313, { message: 'delete rejected' })).toBe(true)
    expect(cardkit.isMissingElementFailure(300121, { message: 'element does not exist' })).toBe(true)
    expect(cardkit.isMissingElementFailure(300121, { message: 'invalid payload; code: 300301' })).toBe(false)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: 'Failed to replace element', apiMessage: 'Failed to replace element' })).toBe(true)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: 'Failed to replace component.', apiMessage: 'Failed to replace component.' })).toBe(true)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: '替换元素失败', apiMessage: '替换元素失败' })).toBe(true)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: '替换组件失败!', apiMessage: '替换组件失败!' })).toBe(true)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: 'replaceElement tool_24 HTTP 200: code=300121 message=Failed to replace element log_id=abc' })).toBe(true)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: 'MISS' })).toBe(true)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: '' })).toBe(true)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: 'Failed to replace element: inner code: 200860, card over max size', apiMessage: 'Failed to replace element: inner code: 200860, card over max size' })).toBe(false)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: 'Failed to replace element: inner code: 300305', apiMessage: 'Failed to replace element: inner code: 300305' })).toBe(false)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: 'Failed to replace element: ErrCode: 11310; ErrMsg: card table number over limit;', apiMessage: 'Failed to replace element: ErrCode: 11310; ErrMsg: card table number over limit;' })).toBe(false)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: 'element does not exist', apiMessage: 'element does not exist' })).toBe(false)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: 'markdown element content exceeds maximum length; code: 300301', apiMessage: 'markdown element content exceeds maximum length; code: 300301' })).toBe(false)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: 'snapshot rejected', apiMessage: 'snapshot rejected' })).toBe(false)
    expect(cardkit.isOpaqueReplaceFailure(300121, { message: 'component state corrupted', apiMessage: 'component state corrupted' })).toBe(false)
    expect(cardkit.isOpaqueReplaceFailure(300315, { message: 'Failed to replace element', apiMessage: 'Failed to replace element' })).toBe(false)
  })

  test('replaceElement retries full PUT once on opaque 300121 without degrading to compactElement', async () => {
    const cardId = 'card_opaque_retry_ok'
    const cardFailures: Array<number | undefined> = []
    cardkit.recordCardCreated(cardId, 1, code => cardFailures.push(code))
    const el = (content: string) => ({ tag: 'markdown', element_id: 'tool_24', content })
    const goodFetch = globalThis.fetch
    let putAttempts = 0
    const putBodies: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      if (method === 'PUT' && path === `/cards/${cardId}/elements/tool_24`) {
        putAttempts++
        putBodies.push(String(init?.body ?? ''))
        if (putAttempts === 1) {
          return Response.json({ code: 300121, msg: 'Failed to replace element' })
        }
      }
      return Response.json({ code: 0, data: {} })
    }) as unknown as typeof fetch

    try {
      const landed = await cardkit.replaceElementChecked(cardId, 'tool_24', el('full content'), {
        compactElement: () => el('compact content'),
        reinsertPlacement: { type: 'insert_before', targetElementId: 'footer' },
      })
      expect(landed).toBe(true)
      expect(putAttempts).toBe(2)
      expect(putBodies[1]).toContain('full content')
      expect(putBodies[1]).not.toContain('compact content')
      expect(cardkit.isDeadElement(cardId, 'tool_24')).toBe(false)
      expect(cardFailures).toEqual([])
    } finally {
      globalThis.fetch = goodFetch
      await cardkit.dispose(cardId)
    }
  })

  test('replaceElement falls through to compact PUT and delete+reinsert on persistent opaque 300121', async () => {
    const cardId = 'card_opaque_del_reinsert'
    const cardFailures: Array<number | undefined> = []
    cardkit.recordCardCreated(cardId, 1, code => cardFailures.push(code))
    const el = (content: string) => ({ tag: 'markdown', element_id: 'tool_24', content })
    await cardkit.addElementChecked(cardId, el('pending'))
    calls = []
    const goodFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      const body = init?.body ? JSON.parse(String(init.body)) : null
      calls.push({ method, path, body })
      if (method === 'PUT') return Response.json({ code: 300121, msg: 'Failed to replace element' })
      return Response.json({ code: 0, data: {} })
    }) as unknown as typeof fetch

    try {
      const landed = await cardkit.replaceElementChecked(cardId, 'tool_24', el('full done'), {
        compactElement: () => el('compact done'),
        reinsertPlacement: { type: 'insert_before', targetElementId: 'footer' },
      })
      expect(landed).toBe(true)
      expect(calls.map(c => c.method)).toEqual(['PUT', 'PUT', 'PUT', 'DELETE', 'POST'])
      expect(calls[1]?.body.element).toContain('full done')
      expect(calls[2]?.body.element).toContain('compact done')
      expect(calls[4]?.body.elements).toContain('full done')
      expect(cardkit.getElementCount(cardId)).toBe(2)
      expect(cardkit.isDeadElement(cardId, 'tool_24')).toBe(false)
      expect(cardFailures).toEqual([])
    } finally {
      globalThis.fetch = goodFetch
      await cardkit.dispose(cardId)
    }
  })

  test('replaceElement recovers in place with compactElement and releases PageBudget excess', async () => {
    const cardId = 'card_compact_recovery'
    const cardFailures: Array<number | undefined> = []
    const el = (id: string, len: number) => ({ tag: 'markdown', element_id: id, content: 'x'.repeat(len) })
    const card = { body: { elements: [el('tool_0', 1_000), el('footer', 10)] } }
    cardkit.recordCardCreated(cardId, { card, deferOverflow: () => true }, code => cardFailures.push(code))
    const goodFetch = globalThis.fetch
    let putAttempts = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      const body = init?.body ? JSON.parse(String(init.body)) : null
      calls.push({ method, path, body })
      if (method === 'PUT' && path === `/cards/${cardId}/elements/tool_0` && ++putAttempts === 1) {
        return Response.json({ code: 300121, msg: 'markdown element content exceeds maximum length; code: 300301' })
      }
      return Response.json({ code: 0, data: {} })
    }) as unknown as typeof fetch

    try {
      const landed = await cardkit.replaceElementChecked(cardId, 'tool_0', el('tool_0', 22_000), {
        compactElement: () => el('tool_0', 200),
      })
      expect(landed).toBe(true)
      expect(putAttempts).toBe(2)
      expect(cardkit.isDeadElement(cardId, 'tool_0')).toBe(false)
      expect(cardFailures).toEqual([])
      globalThis.fetch = goodFetch
      // 精简版仅 ~200B，预算按精简真实字节释放，后续 20KB 元素可直接入卡。
      expect(await cardkit.addElementChecked(cardId, el('tool_1', 20_000))).toBe(true)
    } finally {
      globalThis.fetch = goodFetch
      await cardkit.dispose(cardId)
    }
  })

  test('replaceElement reinserts missing element (300121/300313) without double-counting elementCount', async () => {
    for (const errBody of [
      { code: 300121, msg: 'element does not exist' },
      { code: 300313, msg: 'element not found' },
    ]) {
      const cardId = `card_missing_reinsert_${errBody.code}`
      const cardFailures: Array<number | undefined> = []
      cardkit.recordCardCreated(cardId, 1, code => cardFailures.push(code))
      const el = (content: string) => ({ tag: 'markdown', element_id: 'tool_5', content })
      await cardkit.addElementChecked(cardId, el('pending'))
      expect(cardkit.getElementCount(cardId)).toBe(2)
      expect(cardkit.wasConfirmedAdded(cardId, 'tool_5')).toBe(true)
      calls = []
      const goodFetch = globalThis.fetch
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
        const method = String(init?.method ?? 'GET')
        const body = init?.body ? JSON.parse(String(init.body)) : null
        calls.push({ method, path, body })
        if (method === 'PUT' && path === `/cards/${cardId}/elements/tool_5`) {
          return Response.json(errBody)
        }
        return Response.json({ code: 0, data: {} })
      }) as unknown as typeof fetch

      try {
        const landed = await cardkit.replaceElementChecked(cardId, 'tool_5', el('done'), {
          reinsertPlacement: { type: 'insert_before', targetElementId: 'footer' },
        })
        expect(landed).toBe(true)
        expect(calls.map(c => c.method)).toEqual(['PUT', 'POST'])
        expect(calls[1]?.body.target_element_id).toBe('footer')
        expect(cardkit.getElementCount(cardId)).toBe(2)
        expect(cardkit.isDeadElement(cardId, 'tool_5')).toBe(false)
        expect(cardFailures).toEqual([])
      } finally {
        globalThis.fetch = goodFetch
        await cardkit.dispose(cardId)
      }
    }
  })

  test('replaceElement deletes before reinserting when PUTs fail, and aborts reinsert if DELETE fails', async () => {
    const okCardId = 'card_del_reinsert_ok'
    cardkit.recordCardCreated(okCardId, 1)
    const el = (content: string) => ({ tag: 'markdown', element_id: 'tool_2', content })
    await cardkit.addElementChecked(okCardId, el('pending'))
    calls = []
    const goodFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      const body = init?.body ? JSON.parse(String(init.body)) : null
      calls.push({ method, path, body })
      if (method === 'PUT') return Response.json({ code: 300121, msg: 'component state corrupted' })
      return Response.json({ code: 0, data: {} })
    }) as unknown as typeof fetch

    try {
      const landed = await cardkit.replaceElementChecked(okCardId, 'tool_2', el('full done'), {
        compactElement: el('compact done'),
        reinsertPlacement: { type: 'insert_before', targetElementId: 'footer' },
        allowDeleteReinsert: true,
      })
      expect(landed).toBe(true)
      expect(calls.map(c => c.method)).toEqual(['PUT', 'PUT', 'DELETE', 'POST'])
      expect(cardkit.getElementCount(okCardId)).toBe(2)
    } finally {
      globalThis.fetch = goodFetch
      await cardkit.dispose(okCardId)
    }

    const abortCardId = 'card_del_reinsert_abort'
    cardkit.recordCardCreated(abortCardId, 1)
    await cardkit.addElementChecked(abortCardId, el('pending'))
    calls = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      const body = init?.body ? JSON.parse(String(init.body)) : null
      calls.push({ method, path, body })
      if (method === 'PUT') return Response.json({ code: 300121, msg: 'component state corrupted' })
      if (method === 'DELETE') return Response.json({ code: 300121, msg: 'cannot delete component' })
      return Response.json({ code: 0, data: {} })
    }) as unknown as typeof fetch

    try {
      const landed = await cardkit.replaceElementChecked(abortCardId, 'tool_2', el('full done'), {
        compactElement: el('compact done'),
        reinsertPlacement: { type: 'insert_before', targetElementId: 'footer' },
        allowDeleteReinsert: true,
      })
      expect(landed).toBe(false)
      expect(calls.map(c => c.method)).toEqual(['PUT', 'PUT', 'DELETE'])
    } finally {
      globalThis.fetch = goodFetch
      await cardkit.dispose(abortCardId)
    }
  })
})
