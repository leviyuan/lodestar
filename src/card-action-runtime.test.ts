import { describe, expect, test } from 'bun:test'
import * as lark from '@larksuiteoapi/node-sdk'
import {
  ActionDeduper,
  ActorWaitTimeoutError,
  PerKeyActor,
  createCardActionAdmission,
  createPerChatAdmission,
  afterCardActionAck,
  cardActionDedupeKey,
  cardActionDedupeKeys,
  validateCardActionAdmission,
  type ActionCompletion,
  type CardActionAnswer,
} from './card-action-runtime'
import { drainDynamicWork, trackWork } from './inflight-work'
import { agentRunElement } from './cards/agents'
import { p2pConsoleCard } from './cards/p2p'
import type { AgentRunSnapshot } from './agent-run-types'
import { modelActionCompletion, type ModelActionResult } from './session-util'

describe('PerKeyActor', () => {
  test('serializes one chat while allowing another chat to progress', async () => {
    const actor = new PerKeyActor()
    const events: string[] = []
    let releaseA: () => void = () => {}
    const gateA = new Promise<void>(resolve => { releaseA = resolve })
    const first = actor.enqueue('chat-a', async () => { events.push('a1-start'); await gateA; events.push('a1-end') })
    const second = actor.enqueue('chat-a', async () => { events.push('a2') })
    const other = actor.enqueue('chat-b', async () => { events.push('b1') })

    await other
    expect(events).toEqual(['a1-start', 'b1'])
    releaseA()
    await Promise.all([first, second])
    expect(events).toEqual(['a1-start', 'b1', 'a1-end', 'a2'])
    expect([...actor.pending()]).toHaveLength(0)
  })

  test('continues the FIFO after a rejected task', async () => {
    const actor = new PerKeyActor()
    const events: string[] = []
    await expect(actor.enqueue('chat', async () => { throw new Error('boom') })).rejects.toThrow('boom')
    await actor.enqueue('chat', async () => { events.push('next') })
    expect(events).toEqual(['next'])
  })

  test('a bounded entry from another chat waits its FIFO turn, and gives up its slot for good past the bound', async () => {
    const actor = new PerKeyActor()
    const events: string[] = []
    let release!: () => void
    const busy = actor.enqueue('chat-t', () => new Promise<void>(resolve => { release = resolve }))
    const inTime = actor.enqueueWithin('chat-t', async () => { events.push('ran'); return 'done' }, 1_000)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(events).toEqual([])
    release()
    await busy
    expect(await inTime).toBe('done')

    let hold!: () => void
    const blocking = actor.enqueue('chat-t', () => new Promise<void>(resolve => { hold = resolve }))
    const late = await actor.enqueueWithin('chat-t', async () => { events.push('late') }, 30).then(() => undefined, error => error)
    expect(late).toBeInstanceOf(ActorWaitTimeoutError)
    expect(late.message).toContain('目标群还有正在处理的消息或操作')
    hold()
    await blocking
    // The slot passes without running; the FIFO goes on behind it.
    await actor.enqueue('chat-t', async () => { events.push('next') })
    expect(events).toEqual(['ran', 'next'])
    const closed = new PerKeyActor()
    closed.close()
    expect(String(await closed.enqueueWithin('chat-t', async () => {}, 1_000).then(() => undefined, error => error))).toContain('per-key actor closed')
  })

  test('two chats entering each other cannot hang both: the bounded wait breaks the cycle', async () => {
    const actor = new PerKeyActor()
    const aInsideB = actor.enqueue('chat-a', () => actor.enqueueWithin('chat-b', async () => 'a-in-b', 50))
    const bInsideA = actor.enqueue('chat-b', () => actor.enqueueWithin('chat-a', async () => 'b-in-a', 50))
    const outcomes = await Promise.all([aInsideB, bInsideA].map(work => work.then(value => value, error => error)))
    expect(outcomes.some(outcome => outcome instanceof ActorWaitTimeoutError)).toBe(true)
    // Both chats keep serving.
    expect(await actor.enqueue('chat-a', async () => 'a-free')).toBe('a-free')
    expect(await actor.enqueue('chat-b', async () => 'b-free')).toBe('b-free')
  })
})

describe('ActionDeduper', () => {
  test('suppresses in-flight and recently completed duplicates, then expires', () => {
    let now = 1_000
    const deduper = new ActionDeduper(100, () => now)
    expect(deduper.claim('x')).toBe('started')
    expect(deduper.claim('x')).toBe('inflight')
    deduper.complete('x')
    expect(deduper.claim('x')).toBe('completed')
    now += 101
    expect(deduper.claim('x')).toBe('started')
  })

  test('allows retry after handler failure', () => {
    const deduper = new ActionDeduper()
    expect(deduper.claim('x')).toBe('started')
    deduper.fail('x')
    expect(deduper.claim('x')).toBe('started')
  })

  test('bounds completed tombstones and evicts the oldest claim', () => {
    const deduper = new ActionDeduper(1_000, () => 0, 2)
    for (const key of ['a', 'b', 'c']) {
      expect(deduper.claim(key)).toBe('started')
      deduper.complete(key)
    }
    expect(deduper.claim('a')).toBe('started')
    expect(deduper.claim('b')).toBe('completed')
    expect(deduper.claim('c')).toBe('completed')
  })

  test('atomically suppresses either event-id retries or semantic double-clicks', () => {
    const deduper = new ActionDeduper()
    expect(deduper.claimAll(['event:e1', 'semantic:x'])).toBe('started')
    expect(deduper.claimAll(['event:e1', 'semantic:y'])).toBe('inflight')
    expect(deduper.claimAll(['event:e2', 'semantic:x'])).toBe('inflight')
    deduper.completeAll(['event:e1', 'semantic:x'])
    expect(deduper.claimAll(['event:e3', 'semantic:x'])).toBe('completed')
  })

})

describe('card action identity', () => {
  const data = (value: object) => ({
    context: { open_chat_id: 'chat', open_message_id: 'message' },
    action: { value },
  })

  test('collapses different buttons in the same one-shot model stage', () => {
    expect(cardActionDedupeKey(data({ kind: 'model_effort_select', panel_id: 'p', effort: 'high' })))
      .toBe(cardActionDedupeKey(data({ kind: 'model_effort_select', panel_id: 'p', effort: 'xhigh' })))
  })

  test('keeps relay site choices distinct after opening the nested site card', () => {
    expect(cardActionDedupeKey(data({ kind: 'relay_site_select', panel_id: 'p', source_id: 'relay:a:codex' })))
      .not.toBe(cardActionDedupeKey(data({ kind: 'relay_site_select', panel_id: 'p', source_id: 'relay:b:codex' })))
    expect(validateCardActionAdmission(data({ kind: 'relay_site_select', panel_id: 'p', source_id: 'relay:a:codex' }))).toBeNull()
  })

  test('collapses every choice from one menu/temp source card into one stage', () => {
    expect(cardActionDedupeKey(data({ kind: 'menu', request_id: 'menu-1', choice: 0 })))
      .toBe(cardActionDedupeKey(data({ kind: 'menu', request_id: 'menu-1', choice: 2 })))
    expect(cardActionDedupeKey(data({ kind: 'temp_fork_select', panel_id: 'fork-panel', choice_id: 'a' })))
      .toBe(cardActionDedupeKey(data({ kind: 'temp_fork_select', panel_id: 'fork-panel', choice_id: 'b' })))
    expect(cardActionDedupeKey(data({ kind: 'temp_back_select', panel_id: 'back-panel', choice_id: 'a' })))
      .toBe(cardActionDedupeKey(data({ kind: 'temp_back_select', panel_id: 'back-panel', choice_id: 'b' })))
    expect(cardActionDedupeKey(data({ kind: 'temp_resume_select', panel_id: 'resume-panel', choice_id: 'a' })))
      .toBe(cardActionDedupeKey(data({ kind: 'temp_resume_select', panel_id: 'resume-panel', choice_id: 'b' })))
    expect(cardActionDedupeKey(data({ kind: 'temp_fork_select', panel_id: 'fork-panel-a', choice_id: 'x' })))
      .not.toBe(cardActionDedupeKey(data({ kind: 'temp_fork_select', panel_id: 'fork-panel-b', choice_id: 'x' })))
  })

  test('keeps independent ask questions distinct', () => {
    expect(cardActionDedupeKey(data({ kind: 'ask', tool_use_id: 't', question_idx: 0, option_idx: 0 })))
      .not.toBe(cardActionDedupeKey(data({ kind: 'ask', tool_use_id: 't', question_idx: 1, option_idx: 0 })))
  })

  test('admits global Agent identity pagination and keeps targets distinct', () => {
    expect(validateCardActionAdmission(data({ kind: 'agent_identity_page', panel_id: 'p', page: 1 }))).toBeNull()
    expect(cardActionDedupeKey(data({ kind: 'agent_identity_page', panel_id: 'p', page: 1 })))
      .not.toBe(cardActionDedupeKey(data({ kind: 'agent_identity_page', panel_id: 'p', page: 2 })))
  })

  test('admits the project task stop button exactly as its card emits it', () => {
    const card = agentRunElement({
      runId: 'run_project', chatId: 'chat', status: 'running', description: '审查', prompt: '请审查',
      owner: { kind: 'project', name: 'demo' }, workers: [], createdAt: new Date(0).toISOString(),
    } as unknown as AgentRunSnapshot)
    const values: Array<Record<string, unknown>> = []
    JSON.stringify(card, (_key, node) => {
      if (node && typeof node === 'object' && node.type === 'callback' && node.value) values.push(node.value)
      return node
    })
    expect(values).toEqual([{ kind: 'agent_project_cancel', run_id: 'run_project' }])
    // The daemon handles this kind; rejecting it at admission made the button a no-op.
    expect(validateCardActionAdmission(data(values[0]!))).toBeNull()
    expect(cardActionDedupeKey(data({ kind: 'agent_project_cancel', run_id: 'run_a' })))
      .not.toBe(cardActionDedupeKey(data({ kind: 'agent_project_cancel', run_id: 'run_b' })))
  })

  test('admits the 1:1 panel buttons and rejects unbound or forwarded statistics', () => {
    const values: Array<Record<string, unknown>> = []
    JSON.stringify(p2pConsoleCard({ peers: [], chatId: 'oc_p2p' }), (_key, node) => {
      if (node && typeof node === 'object' && node.type === 'callback' && node.value) values.push(node.value)
      return node
    })
    expect(values).toEqual([
      { kind: 'p2p_token_stats', chat_id: 'oc_p2p' }, { kind: 'p2p_panel_refresh', chat_id: 'oc_p2p' },
    ])
    const click = { ...data(values[0]!), context: { open_chat_id: 'oc_p2p', open_message_id: 'message' } }
    expect(validateCardActionAdmission(click)).toBeNull()
    expect(validateCardActionAdmission(data(values[1]!))).toBeNull()
    expect(validateCardActionAdmission(data(values[0]!))).toContain('原单聊')
    expect(validateCardActionAdmission(data({ kind: 'p2p_token_stats' }))).toContain('原单聊')
    expect(cardActionDedupeKey(click)).toBe(cardActionDedupeKey({
      ...click, context: { ...click.context, open_message_id: 'second-panel' },
    }))
    expect(cardActionDedupeKey(click)).not.toBe(cardActionDedupeKey(data(values[1]!)))
  })

  test('uses event_id and semantic keys together', () => {
    const event = { ...data({ kind: 'agent_identity_page', panel_id: 'p', page: 1 }), event_id: 'evt-1' }
    expect(cardActionDedupeKeys(event)).toHaveLength(2)
    expect(cardActionDedupeKeys(event)[0]).toContain('evt-1')
  })

  test('fallback semantic fingerprint is canonical across value key order', () => {
    expect(cardActionDedupeKey(data({ kind: 'menu', choice: 1, extra: { b: 2, a: 1 } })))
      .toBe(cardActionDedupeKey(data({ extra: { a: 1, b: 2 }, choice: 1, kind: 'menu' })))
  })

  test('rejects malformed permissions and missing ordinary card identity', () => {
    const malformed = data({ kind: 'permission', request_id: 'r', decision: 'surprise' })
    expect(validateCardActionAdmission(malformed)).toContain('无效的权限决定')
    expect(validateCardActionAdmission({
      context: { open_chat_id: 'chat' },
      action: { value: { kind: 'menu' } },
    })).toContain('message_id')
    expect(validateCardActionAdmission(data({
      kind: 'permission', request_id: 'r', decision: 'deny',
    }))).toBeNull()
  })

  test('refuses malformed action and notification identifiers without coercion', () => {
    expect(validateCardActionAdmission(data({ kind: ['menu'] }))).toContain('无效')
    expect(validateCardActionAdmission(data({ kind: 'permission', decision: ['allow'] }))).toContain('权限决定')
    expect(validateCardActionAdmission({ ...data({ kind: 'menu' }),
      context: { open_chat_id: 'chat', open_message_id: '   ' },
    })).toContain('message_id')
    expect(validateCardActionAdmission(data({ kind: 'notify_reply_cancel', notify_id: 'nf' }))).toContain('通知按钮')
    expect(validateCardActionAdmission(data({ kind: 'notify_callback', notify_id: 'nf', button_id: {} }))).toContain('通知按钮')
    expect(validateCardActionAdmission({ action: { value: { kind: 'notify_reply', notify_id: 'nf' } } })).toBeNull()
  })

  test('defers work beyond the current microtask checkpoint', async () => {
    let ran = false
    const deferred = afterCardActionAck().then(() => { ran = true })
    await Promise.resolve()
    expect(ran).toBe(false)
    await deferred
    expect(ran).toBe(true)
  })
})

interface TestAck {
  state: 'accepted' | 'inflight' | 'completed' | 'closed' | 'invalid' | 'answered'
  message?: string
}

interface TestResult {
  __businessOk?: boolean
  __cardActionCompletion?: Promise<ActionCompletion>
  modelCompletion?: Promise<ModelActionResult>
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function actionEvent(
  eventId: string,
  chatId = 'chat-a',
  value: Record<string, unknown> = { kind: 'menu', choice: 0 },
): any {
  return {
    event_id: eventId,
    context: { open_chat_id: chatId, open_message_id: `message-${chatId}` },
    operator: { open_id: 'user-1' },
    action: { value },
  }
}

function admissionHarness(overrides: Partial<{
  afterAck: () => Promise<void>
  answerWithinMs: (data: any) => number | null
  execute: (data: any, answer: CardActionAnswer<TestAck>) => Promise<TestResult>
  present: (data: any, result: TestResult) => Promise<void>
  presentExecutionFailure: (data: any, error: unknown) => Promise<void>
  presentPresentationFailure: (data: any, error: unknown) => Promise<void>
  completion: (data: any, result: TestResult) => Promise<ActionCompletion> | null
}> = {}) {
  const actor = new PerKeyActor()
  const deduper = new ActionDeduper(30_000)
  const work = new Set<Promise<unknown>>()
  const effects: string[] = []
  const errors: unknown[] = []
  let executeCalls = 0
  const messages = createPerChatAdmission<{
    chatId: string
    run(acceptedAt: number): Promise<void>
  }>({
    actor,
    key: message => message.chatId,
    execute: (message, acceptedAt) => message.run(acceptedAt),
  })
  const admission = createCardActionAdmission<TestResult, TestAck>({
    actor,
    deduper,
    scope: data => String(data?.context?.open_chat_id ?? '') || '__notify__',
    afterAck: overrides.afterAck ?? (() => Promise.resolve()),
    ...(overrides.answerWithinMs ? { answerWithinMs: overrides.answerWithinMs } : {}),
    execute: overrides.execute ?? (async data => {
      executeCalls++
      effects.push(`execute:${data.event_id}`)
      return { __businessOk: true }
    }),
    present: overrides.present ?? (async data => { effects.push(`present:${data.event_id}`) }),
    presentExecutionFailure: overrides.presentExecutionFailure
      ?? (async (_data, error) => { effects.push(`execution-failure:${String(error)}`) }),
    presentPresentationFailure: overrides.presentPresentationFailure
      ?? (async (_data, error) => { effects.push(`presentation-failure:${String(error)}`) }),
    businessSucceeded: (_data, result) => result.__businessOk !== false,
    completion: overrides.completion ?? ((_data, result) => result.__cardActionCompletion ?? null),
    track: promise => { trackWork(work, promise) },
    onBackgroundError: error => { errors.push(error) },
    responses: {
      accepted: () => ({ state: 'accepted' }),
      inflight: () => ({ state: 'inflight' }),
      completed: () => ({ state: 'completed' }),
      closed: () => ({ state: 'closed' }),
      invalid: (_data, message) => ({ state: 'invalid', message }),
    },
  })
  const drain = () => drainDynamicWork(() => [...actor.pending(), ...work])
  return {
    actor, messages, admission, drain, effects, errors, work,
    executeCalls: () => executeCalls,
  }
}

describe('CardActionAdmission integration', () => {
  test('Lark EventDispatcher returns the ACK while the admitted side effect is still gated', async () => {
    const ackGate = deferred<void>()
    const h = admissionHarness({ afterAck: () => ackGate.promise })
    const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error })
    let flattenedEventId = ''
    dispatcher.register({
      'card.action.trigger': async (data: any) => {
        flattenedEventId = String(data.event_id ?? '')
        return h.admission.accept(data)
      },
    })

    const eventPayload = actionEvent('payload-has-no-event-id')
    delete eventPayload.event_id
    const response = await dispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: 'evt-sdk-adapter',
        event_type: 'card.action.trigger',
        create_time: String(Date.now()),
      },
      event: eventPayload,
    }, { needCheck: false })

    expect(response).toEqual({ state: 'accepted' })
    expect(flattenedEventId).toBe('evt-sdk-adapter')
    expect(h.executeCalls()).toBe(0)
    expect(h.effects).toEqual([])

    ackGate.resolve()
    await h.drain()
    expect(h.executeCalls()).toBe(1)
  })

  test('task-list buttons left on old cards are refused at admission and never reach a handler', async () => {
    // The task-list feature was removed (2546a99); its kinds stay out of the supported set.
    const h = admissionHarness()
    for (const kind of ['tasklist_enable', 'tasklist_delete_prompt', 'tasklist_delete_confirm']) {
      const event = actionEvent(`event-${kind}`, 'chat-a', { kind, guid: 'task-guid', project: 'feishu', panel_id: 'p' })
      expect(validateCardActionAdmission(event)).toBe(`不支持的操作: ${kind}`)
      expect(h.admission.accept(event)).toEqual({ state: 'invalid', message: `不支持的操作: ${kind}` })
    }
    expect(h.work.size).toBe(0)
    await h.drain()
    expect(h.executeCalls()).toBe(0)
    expect(h.effects).toEqual([])
  })

  test('returns ACK before business or presentation side effects', async () => {
    const barrier = deferred<void>()
    const h = admissionHarness({ afterAck: () => barrier.promise })

    expect(h.admission.accept(actionEvent('event-ack'))).toEqual({ state: 'accepted' })
    expect(h.effects).toEqual([])
    expect(h.executeCalls()).toBe(0)
    expect(h.work.size).toBe(1)

    barrier.resolve()
    await h.drain()
    expect(h.effects).toEqual(['execute:event-ack', 'present:event-ack'])
    expect(h.errors).toEqual([])
  })

  test('shares one actor for message → action → message FIFO', async () => {
    const h = admissionHarness()
    const firstGate = deferred<void>()
    const first = h.messages.accept({
      chatId: 'chat-a',
      run: async () => {
        h.effects.push('message-1-start')
        await firstGate.promise
        h.effects.push('message-1-end')
      },
    })
    expect(first.accepted).toBe(true)

    expect(h.admission.accept(actionEvent('event-middle'))).toEqual({ state: 'accepted' })
    const last = h.messages.accept({
      chatId: 'chat-a',
      run: async () => { h.effects.push('message-2') },
    })
    expect(last.accepted).toBe(true)
    await Promise.resolve()
    expect(h.effects).toEqual(['message-1-start'])

    firstGate.resolve()
    await h.drain()
    expect(h.effects).toEqual([
      'message-1-start', 'message-1-end',
      'execute:event-middle', 'present:event-middle',
      'message-2',
    ])
  })

  test('runs action before a later message in the same chat', async () => {
    const actionGate = deferred<void>()
    const actionStarted = deferred<void>()
    const h = admissionHarness({
      execute: async data => {
        h.effects.push(`action-start:${data.event_id}`)
        actionStarted.resolve()
        await actionGate.promise
        h.effects.push(`action-end:${data.event_id}`)
        return { __businessOk: true }
      },
    })

    expect(h.admission.accept(actionEvent('event-first'))).toEqual({ state: 'accepted' })
    const message = h.messages.accept({
      chatId: 'chat-a',
      run: async () => { h.effects.push('message-after') },
    })
    expect(message.accepted).toBe(true)
    await actionStarted.promise
    expect(h.effects).toEqual(['action-start:event-first'])

    actionGate.resolve()
    await h.drain()
    expect(h.effects).toEqual([
      'action-start:event-first', 'action-end:event-first',
      'present:event-first', 'message-after',
    ])
  })

  test('allows unrelated chats to execute concurrently', async () => {
    const chatAGate = deferred<void>()
    const chatAStarted = deferred<void>()
    const chatBPresented = deferred<void>()
    const h = admissionHarness({
      execute: async data => {
        h.effects.push(`execute:${data.event_id}`)
        if (data.context.open_chat_id === 'chat-a') {
          chatAStarted.resolve()
          await chatAGate.promise
        }
        return { __businessOk: true }
      },
      present: async data => {
        h.effects.push(`present:${data.event_id}`)
        if (data.context.open_chat_id === 'chat-b') chatBPresented.resolve()
      },
    })

    expect(h.admission.accept(actionEvent('event-a', 'chat-a'))).toEqual({ state: 'accepted' })
    expect(h.admission.accept(actionEvent('event-b', 'chat-b'))).toEqual({ state: 'accepted' })
    await chatAStarted.promise
    await chatBPresented.promise
    expect(h.effects).toContain('present:event-b')
    expect(h.effects).not.toContain('present:event-a')

    chatAGate.resolve()
    await h.drain()
    expect(h.effects).toContain('present:event-a')
  })

  test('double-click registers one business execution', async () => {
    const barrier = deferred<void>()
    const h = admissionHarness({ afterAck: () => barrier.promise })
    const event = actionEvent('event-double')

    expect(h.admission.accept(event)).toEqual({ state: 'accepted' })
    expect(h.admission.accept(event)).toEqual({ state: 'inflight' })
    barrier.resolve()
    await h.drain()
    expect(h.executeCalls()).toBe(1)
    expect(h.admission.accept(event)).toEqual({ state: 'completed' })
  })

  test.each(['background_detail', 'background_detail_refresh'])('%s requires a valid token and merges simultaneous clicks only for the selected row', async kind => {
    const gate = deferred<void>()
    const h = admissionHarness({ afterAck: () => gate.promise })
    const click = (eventId: string, detail_id: unknown) =>
      actionEvent(eventId, 'chat-a', { kind, detail_id })
    for (const id of [undefined, null, 1, ['row-a'], '', ' row-a']) {
      expect(h.admission.accept(click('invalid', id))).toMatchObject({ state: 'invalid' })
    }
    const first = click('first', 'row-a')
    expect(h.admission.accept(first)).toEqual({ state: 'accepted' })
    expect(h.admission.accept(click('double', 'row-a'))).toEqual({ state: 'inflight' })
    expect(h.admission.accept(click('other', 'row-b'))).toEqual({ state: 'accepted' })
    expect(h.executeCalls()).toBe(0)
    gate.resolve()
    await h.drain()
    expect(h.executeCalls()).toBe(2)
    expect(h.admission.accept(first)).toEqual({ state: 'completed' })
    expect(h.admission.accept(click('again', 'row-a'))).toEqual({ state: 'accepted' })
    await h.drain()
    expect(h.executeCalls()).toBe(3)
  })

  test('paging back and refreshing again stay available while duplicate deliveries remain suppressed', async () => {
    const h = admissionHarness()
    for (const [index, page] of [1, 0, 1, 1].entries()) {
      const event = actionEvent(`page-click-${index}`, 'chat-a', {
        kind: 'agent_identity_page', panel_id: 'panel-1', page,
      })
      expect(h.admission.accept(event)).toEqual({ state: 'accepted' })
      await h.drain()
      expect(h.admission.accept(event)).toEqual({ state: 'completed' })
    }
    expect(h.executeCalls()).toBe(4)
  })

  test('model pagination can revisit pages without replaying a duplicate delivery', async () => {
    const h = admissionHarness()
    for (const [index, page] of [1, 0, 1].entries()) {
      const event = actionEvent(`model-page-${index}`, 'chat-a', {
        kind: 'model_page', source_id: 'openrouter', panel_id: 'panel-1', page,
      })
      expect(h.admission.accept(event)).toEqual({ state: 'accepted' })
      await h.drain()
      expect(h.admission.accept(event)).toEqual({ state: 'completed' })
    }
    expect(h.executeCalls()).toBe(3)
  })

  test('a source can be checked again from the same card while a duplicate delivery is not replayed', async () => {
    const h = admissionHarness()
    for (const click of [1, 2]) {
      const event = actionEvent(`source-check-${click}`, 'chat-a', { kind: 'token_source_enable', source_id: 'codex-sub' })
      expect(h.admission.accept(event)).toEqual({ state: 'accepted' })
      await h.drain()
      expect(h.admission.accept(event)).toEqual({ state: 'completed' })
    }
    expect(h.executeCalls()).toBe(2)
  })

  test('the 1:1 panel refresh runs again once done, while a double-click and a redelivery stay merged', async () => {
    const barrier = deferred<void>()
    const h = admissionHarness({ afterAck: () => barrier.promise })
    const value = { kind: 'p2p_panel_refresh' }
    const first = actionEvent('refresh-1', 'oc_p2p', value)

    expect(h.admission.accept(first)).toEqual({ state: 'accepted' })
    // A second click on the same card while it is still refreshing is merged into the first.
    expect(h.admission.accept(actionEvent('refresh-2', 'oc_p2p', value))).toEqual({ state: 'inflight' })
    barrier.resolve()
    await h.drain()
    // Feishu redelivering the same event does not refresh twice...
    expect(h.admission.accept(first)).toEqual({ state: 'completed' })
    // ...but clicking again right afterwards refreshes again, including after a failed refresh.
    expect(h.admission.accept(actionEvent('refresh-3', 'oc_p2p', value))).toEqual({ state: 'accepted' })
    await h.drain()
    expect(h.executeCalls()).toBe(2)

    const failing = admissionHarness({ execute: async () => ({ __businessOk: false }) })
    expect(failing.admission.accept(actionEvent('refresh-failed', 'oc_p2p', value))).toEqual({ state: 'accepted' })
    await failing.drain()
    expect(failing.admission.accept(actionEvent('refresh-retry', 'oc_p2p', value))).toEqual({ state: 'accepted' })
  })

  // The 1:1 panel refresh answers its own click: Feishu shows a card swap and toast only from the callback's reply.
  test('an action that waits for its answer gets it as the ACK in time, else the accepted response; others ACK at once', async () => {
    const value = { kind: 'p2p_panel_refresh' }
    const waitFor = (ms: number) => (data: any) => data.action.value.kind === 'p2p_panel_refresh' ? ms : null
    // Answered in time: the answer is the ACK, and the handler hears so only once the dispatcher may have sent it.
    const ackSent = deferred<void>()
    const taken: boolean[] = []
    const fast = admissionHarness({
      answerWithinMs: waitFor(60_000),
      afterAck: () => ackSent.promise,
      execute: async (_data, answer) => {
        taken.push(await answer({ state: 'answered', message: 'card' }))
        return { __businessOk: true }
      },
    })
    const fastAck = fast.admission.accept(actionEvent('answer-fast', 'oc_p2p', value))
    expect(fastAck).toBeInstanceOf(Promise)
    expect(await fastAck).toEqual({ state: 'answered', message: 'card' })
    expect(taken).toEqual([])
    ackSent.resolve()
    await fast.drain()
    expect(taken).toEqual([true])
    // Every other action still gets its ACK at once and runs only after it.
    expect(fast.admission.accept(actionEvent('plain'))).toEqual({ state: 'accepted' })
    await fast.drain()

    // Not answered in time: the accepted response goes out, a double click is merged, and the late handler presents itself.
    const gate = deferred<void>()
    const late: boolean[] = []
    const slow = admissionHarness({
      answerWithinMs: waitFor(10),
      execute: async (_data, answer) => {
        await gate.promise
        late.push(await answer({ state: 'answered' }))
        return { __businessOk: true }
      },
    })
    const slowAck = slow.admission.accept(actionEvent('answer-slow', 'oc_p2p', value))
    expect(slow.admission.accept(actionEvent('answer-double', 'oc_p2p', value))).toEqual({ state: 'inflight' })
    expect(await slowAck).toEqual({ state: 'accepted' })
    gate.resolve()
    await slow.drain()
    expect(late).toEqual([false])

    // A handler that finishes, or throws, without answering does not hold the ACK until the wait runs out.
    for (const execute of [async () => ({ __businessOk: true }), async (): Promise<TestResult> => { throw new Error('boom') }]) {
      const quiet = admissionHarness({ answerWithinMs: waitFor(60_000), execute })
      const started = Date.now()
      expect(await quiet.admission.accept(actionEvent('answer-none', 'oc_p2p', value))).toEqual({ state: 'accepted' })
      expect(Date.now() - started).toBeLessThan(5_000)
      await quiet.drain()
    }
  })

  test('model list edits can repeat after a reverse edit while duplicate events stay suppressed', async () => {
    const h = admissionHarness()
    for (const [index, kind] of ['model_add', 'model_remove', 'model_add'].entries()) {
      const event = actionEvent('edit-' + index, 'chat-a', { kind, panel_id: 'p', source_id: 'openrouter', model: 'qwen/test' })
      expect(h.admission.accept(event)).toEqual({ state: 'accepted' })
      await h.drain()
      expect(h.admission.accept(event)).toEqual({ state: 'completed' })
    }
    expect(h.executeCalls()).toBe(3)
  })

  test('presentation rejection cannot rerun successful business work', async () => {
    let executeCalls = 0
    let failureReceipts = 0
    const h = admissionHarness({
      execute: async () => { executeCalls++; return { __businessOk: true } },
      present: async () => { throw new Error('message.patch rejected') },
      presentPresentationFailure: async () => { failureReceipts++ },
    })

    expect(h.admission.accept(actionEvent('event-present-1'))).toEqual({ state: 'accepted' })
    await h.drain()
    expect(failureReceipts).toBe(1)
    expect(h.admission.accept(actionEvent('event-present-2'))).toEqual({ state: 'completed' })
    expect(executeCalls).toBe(1)
  })

  test('explicit business failure completes delivery but releases semantic retry', async () => {
    let executeCalls = 0
    const h = admissionHarness({
      execute: async () => { executeCalls++; return { __businessOk: false } },
    })
    const first = actionEvent('event-business-fail')

    expect(h.admission.accept(first)).toEqual({ state: 'accepted' })
    await h.drain()
    expect(h.admission.accept(first)).toEqual({ state: 'completed' })
    expect(h.admission.accept(actionEvent('event-business-retry'))).toEqual({ state: 'accepted' })
    await h.drain()
    expect(executeCalls).toBe(2)
  })

  test('unexpected execution rejection quarantines the semantic key to avoid unknown side-effect replay', async () => {
    let executeCalls = 0
    let failureReceipts = 0
    const h = admissionHarness({
      execute: async () => { executeCalls++; throw new Error('commit status unknown') },
      presentExecutionFailure: async () => { failureReceipts++ },
    })

    expect(h.admission.accept(actionEvent('event-unknown-1'))).toEqual({ state: 'accepted' })
    await h.drain()
    expect(failureReceipts).toBe(1)
    expect(h.admission.accept(actionEvent('event-unknown-2'))).toEqual({ state: 'completed' })
    expect(executeCalls).toBe(1)
  })

  test.each([false, true])('model completion releases the chat actor and follows pending presentation (early result: %s)', async early => {
    const backend = deferred<ModelActionResult>()
    const presenting = deferred<void>()
    const pendingCard = deferred<void>()
    const events: string[] = []
    const h = admissionHarness({
      execute: async () => ({ __businessOk: false, modelCompletion: backend.promise }),
      present: async () => {
        events.push('pending-start')
        presenting.resolve()
        await pendingCard.promise
        events.push('pending-end')
      },
      completion: (_data, result) => modelActionCompletion(result.modelCompletion, async final => {
        events.push(final.ok ? 'confirmed' : 'failed')
      }),
    })
    const value = { kind: 'model_effort_select', panel_id: 'model-panel', model: 'next', effort: 'high' }
    expect(h.admission.accept(actionEvent('model-1', 'chat-a', value))).toEqual({ state: 'accepted' })
    await presenting.promise
    if (early) backend.resolve({ ok: true, message: 'confirmed' })
    expect(h.admission.accept(actionEvent('model-duplicate', 'chat-a', value))).toEqual({ state: 'inflight' })
    const answer = h.messages.accept({ chatId: 'chat-a', run: async () => { events.push('question-answer') } })
    expect(answer.accepted).toBe(true)
    pendingCard.resolve()
    if (answer.accepted) await answer.completion
    if (!early) {
      expect(events).toEqual(['pending-start', 'pending-end', 'question-answer'])
      backend.resolve({ ok: true, message: 'confirmed' })
    }
    await h.drain()
    expect(events.indexOf('confirmed')).toBeGreaterThan(events.indexOf('pending-end'))
    expect(events.filter(event => event === 'confirmed')).toHaveLength(1)
    expect(h.admission.accept(actionEvent('model-done', 'chat-a', value))).toEqual({ state: 'completed' })
    expect(h.errors).toEqual([])
  })

  test('notify retry releases business key while completion retains it', async () => {
    const firstCompletion = deferred<ActionCompletion>()
    const secondCompletion = deferred<ActionCompletion>()
    const firstPresented = deferred<void>()
    const secondPresented = deferred<void>()
    let executeCalls = 0
    let presentCalls = 0
    const h = admissionHarness({
      execute: async () => {
        executeCalls++
        return {
          __businessOk: true,
          __cardActionCompletion: executeCalls === 1
            ? firstCompletion.promise
            : secondCompletion.promise,
        }
      },
      present: async () => {
        presentCalls++
        if (presentCalls === 1) firstPresented.resolve()
        else secondPresented.resolve()
      },
    })
    const value = { kind: 'notify_callback', notify_id: 'notify-1', button_id: 'go' }
    const first = actionEvent('notify-event-1', '', value)
    const retry = actionEvent('notify-event-2', '', value)

    expect(h.admission.accept(first)).toEqual({ state: 'accepted' })
    await firstPresented.promise
    expect(h.admission.accept(retry)).toEqual({ state: 'inflight' })
    firstCompletion.resolve('retry')
    await h.drain()
    expect(h.admission.accept(first)).toEqual({ state: 'completed' })

    expect(h.admission.accept(retry)).toEqual({ state: 'accepted' })
    await secondPresented.promise
    secondCompletion.resolve('complete')
    await h.drain()
    expect(h.admission.accept(actionEvent('notify-event-3', '', value))).toEqual({ state: 'completed' })
    expect(executeCalls).toBe(2)
  })

  test('notification reply prompts can reopen immediately while replayed deliveries remain deduplicated', async () => {
    let count = 0
    const h = admissionHarness({ execute: async () => { count++; return { __businessOk: true } } })
    const value = { kind: 'notify_reply', notify_id: 'nf_reply' }
    const first = actionEvent('reply-event-1', '', value)
    expect(validateCardActionAdmission(first)).toBeNull()
    expect(h.admission.accept(first)).toEqual({ state: 'accepted' })
    await h.drain()
    expect(h.admission.accept(first)).toEqual({ state: 'completed' })
    expect(h.admission.accept(actionEvent('reply-event-2', '', value))).toEqual({ state: 'accepted' })
    await h.drain()
    expect(count).toBe(2)
    expect(cardActionDedupeKey(actionEvent('cancel-1', '', { kind: 'notify_reply_cancel', notify_id: 'nf_reply', reply_id: 'one' })))
      .not.toBe(cardActionDedupeKey(actionEvent('cancel-2', '', { kind: 'notify_reply_cancel', notify_id: 'nf_reply', reply_id: 'two' })))
  })

  test('close rejects new work while accepted tails remain drainable', async () => {
    const h = admissionHarness()
    const oldGate = deferred<void>()
    const old = h.messages.accept({
      chatId: 'chat-a',
      run: async () => {
        h.effects.push('old-start')
        await oldGate.promise
        h.effects.push('old-end')
      },
    })
    expect(old.accepted).toBe(true)
    await Promise.resolve()

    h.actor.close()
    expect(h.admission.accept(actionEvent('event-closed'))).toEqual({ state: 'closed' })
    expect(h.messages.accept({ chatId: 'chat-a', run: async () => {} })).toEqual({
      accepted: false,
      reason: 'closed',
    })

    oldGate.resolve()
    await h.drain()
    expect(h.effects).toEqual(['old-start', 'old-end'])
    expect([...h.actor.pending()]).toHaveLength(0)
  })

  test('message admission rejects missing chat without running or tracking work', () => {
    const h = admissionHarness()
    let ran = false

    expect(h.messages.accept({
      chatId: '',
      run: async () => { ran = true },
    })).toEqual({ accepted: false, reason: 'invalid-key' })
    expect(ran).toBe(false)
    expect([...h.actor.pending()]).toHaveLength(0)
  })
})
