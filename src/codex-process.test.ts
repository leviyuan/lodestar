import { describe, expect, spyOn, test } from 'bun:test'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import {
  diffUsageTotals,
  effectiveTurnTokens,
  contextCompactionNoticeFromMessage,
  contextCompactionNoticeFromNotification,
  CodexProcess,
  CodexRpcResponseError,
  codexAppServerArgs,
  codexApiProviderArgs,
  codexAppServerSpawnOptions,
  imageGenerationOutput,
  usageFromTokenUsagePayload,
} from './codex-process'
import { resetAgentSessionRegistryForTest } from './agent-session-registry'
import { prepareCodexInputPolicyCatalog } from './codex-input-policy'
import * as logModule from './log'

function makeCodexLifecycleHarness(stdinOverrides: Record<string, unknown> = {}): any {
  const proc = Object.create(CodexProcess.prototype) as any
  proc.alive = true
  proc.expectedExit = false
  proc.exitEventEmitted = false
  proc.stdoutBuf = ''
  proc.childExitCode = null
  proc.childExitSignal = null
  proc.requestCounter = 0
  proc.pending = new Map()
  proc.serverRequests = new Map()
  proc.proc = {
    stdin: {
      destroyed: false,
      writableEnded: false,
      writable: true,
      write: () => true,
      ...stdinOverrides,
    },
    kill: () => true,
  }
  proc.exitPromise = new Promise<void>(resolve => { proc.resolveExit = resolve })
  return proc
}

test('custom Codex providers use environment auth without a subscription login override', () => {
  const args = codexApiProviderArgs({ id: 'packy', name: 'Packy "API"', baseUrl: 'https://cf.api.fan/v1', envKey: 'PACKY_KEY' })
  expect(args).toContain('model_provider="packy"')
  const definition = args.find(arg => arg.startsWith('model_providers.packy='))!
  expect(definition).toContain(`name=${JSON.stringify('Packy "API"')}`)
  expect(definition).toContain('requires_openai_auth=false')
  expect(definition).toContain('env_key="PACKY_KEY"')
  expect(args.join(' ')).not.toContain('forced_login_method')
  expect(() => codexApiProviderArgs({ id: 'openai', name: 'bad', baseUrl: 'https://host', envKey: 'KEY' })).toThrow('保留')
})

test('custom provider is explicit on fresh, resumed and forked Codex threads', async () => {
  const apiProvider = { id: 'packy', name: 'PackyAPI', baseUrl: 'https://cf.api.fan/v1', envKey: 'PACKY_KEY' }
  for (const kind of ['fresh', 'resume', 'fork'] as const) {
    const launch = kind === 'fresh' ? { kind } : { kind, source: { provider: 'codex', sessionId: 'source-thread', cwd: '/repo' } }
    const { proc, calls } = makeCodexProtocolHarness({ model: 'kimi-k3', effort: 'high', apiProvider, launch })
    await proc.initializeAndStartThread()
    // The provider is checked against local configuration before the thread request.
    expect(calls.slice(0, 2).map(call => call.method)).toEqual(['initialize', 'config/read'])
    const call = calls.find(call => call.method === `thread/${kind === 'fresh' ? 'start' : kind}`)!
    expect(call.params.modelProvider).toBe('packy')
    expect(call.params.model).toBe('kimi-k3')
    expect(call.params.config.model_reasoning_effort).toBe('high')
  }
})

test('returning to a Codex subscription overrides a previous API provider on resume', async () => {
  const { proc, calls } = makeCodexProtocolHarness({ tokenSourceId: 'codex-sub', model: 'gpt-test', effort: 'high',
    launch: { kind: 'resume', source: { provider: 'codex', sessionId: 'source-thread', cwd: '/repo' } } })
  await proc.initializeAndStartThread()
  expect(calls.find(call => call.method === 'thread/resume')!.params.modelProvider).toBe('openai')
})

type ProtocolCall = { method: string; params: any }

test('steering targets the active Codex turn without starting or interrupting it', async () => {
  const { proc, calls, events } = makeCodexProtocolHarness({}, (method, params) => {
    expect(method).toBe('turn/steer')
    return { turnId: params.expectedTurnId }
  })
  proc.sessionId = 'thread'
  proc.currentTurnId = 'active-turn'
  await expect(proc.steerUserText('focus on tests', ['/tmp/input.txt'], 'input-1')).resolves.toBe(true)
  expect(calls).toEqual([{ method: 'turn/steer', params: {
    threadId: 'thread', expectedTurnId: 'active-turn', clientUserMessageId: 'input-1',
    input: [{ type: 'text', text: '[file: /tmp/input.txt]\n\nfocus on tests', text_elements: [] }],
  } }])
  expect(events).toEqual([])
  expect(proc.currentTurnId).toBe('active-turn')
  const notification = { threadId: 'thread', turnId: 'active-turn', item: { type: 'userMessage', id: 'native-item', clientId: 'input-1', content: [] } }
  proc.handleNotification('item/started', { ...notification, threadId: 'child-thread' })
  proc.handleNotification('item/started', { ...notification, turnId: 'old-turn' })
  proc.handleNotification('item/started', { ...notification, item: { ...notification.item, clientId: 'unknown-input' } })
  expect(events.filter(([name]) => name === 'user_input_consumed')).toEqual([])
  proc.handleNotification('item/started', notification)
  proc.handleNotification('item/started', notification)
  proc.handleNotification('item/completed', notification)
  expect(events.filter(([name]) => name === 'user_input_consumed')).toEqual([['user_input_consumed', { inputId: 'input-1' }]])
  expect(events.filter(([name]) => name === 'input_batch_end')).toEqual([])
  proc.handleNotification('item/started', { threadId: 'child-thread', turnId: 'child-turn', item: { type: 'reasoning', id: 'child-reasoning' } })
  expect(events.filter(([name]) => name === 'input_batch_end')).toEqual([])
  proc.handleNotification('item/started', { threadId: 'thread', turnId: 'active-turn', item: { type: 'reasoning', id: 'main-reasoning' } })
  proc.handleNotification('item/started', { threadId: 'thread', turnId: 'active-turn', item: { type: 'reasoning', id: 'main-reasoning-2' } })
  expect(events.filter(([name]) => name === 'input_batch_end')).toEqual([['input_batch_end', { itemId: 'main-reasoning' }]])
})

test('Codex consumption can precede its RPC receipt and remains in native event order', async () => {
  let proc: any
  const h = makeCodexProtocolHarness({}, async (_method, params) => {
    proc.handleNotification('item/started', { threadId: 'thread', turnId: 'turn',
      item: { type: 'userMessage', id: 'native-item', clientId: params.clientUserMessageId, content: [] } })
    expect(h.events.map(([name]) => name)).toEqual(['user_input_consumed'])
    return { turnId: 'turn' }
  })
  proc = h.proc
  proc.sessionId = 'thread'; proc.currentTurnId = 'turn'
  await proc.steerUserText('guidance', [], 'before-ack')
  expect(h.events).toEqual([['user_input_consumed', { inputId: 'before-ack' }]])
})

test('the main thread reports resting and waking; a resting sub-agent thread reports nothing', () => {
  const { proc, events } = makeCodexProtocolHarness()
  proc.sessionId = 'thread'; proc.currentTurnId = 'turn'
  const notify = (method: string, threadId: string, id: string, durationMs?: unknown) =>
    proc.handleNotification(method, { threadId, turnId: `${threadId}-turn`, item: { type: 'sleep', id, durationMs } })
  notify('item/started', 'child', 'child-rest', 5_000)
  notify('item/completed', 'child', 'child-rest', 5_000)
  expect(events).toEqual([])
  notify('item/started', 'thread', 'rest', 1_500_000)
  notify('item/completed', 'thread', 'rest', 1_500_000)
  for (const unclear of [undefined, null, 0, 'soon']) notify('item/started', 'thread', 'unclear', unclear)
  expect(events).toEqual([
    ['sleep_started', { id: 'rest', durationMs: 1_500_000 }],
    ['sleep_ended', { id: 'rest' }],
    ...Array.from({ length: 4 }, (): [string, any] => ['sleep_started', { id: 'unclear', durationMs: null }]),
  ])
})

test('idle steering submits nothing; rejection and unknown receipts never start another turn', async () => {
  for (const outcome of ['rejected', 'malformed', 'late-success']) {
    const { proc, calls, events } = makeCodexProtocolHarness({}, () => {
      proc.currentTurnId = null
      if (outcome === 'rejected') throw new Error('no active turn')
      return outcome === 'malformed' ? {} : { turnId: 'active-turn' }
    })
    expect(await proc.steerUserText('idle')).toBe(false)
    expect(calls).toEqual([])
    proc.sessionId = 'thread'
    proc.currentTurnId = 'active-turn'
    if (outcome === 'late-success') await expect(proc.steerUserText('more')).resolves.toBe(true)
    else await expect(proc.steerUserText('more')).rejects.toThrow(outcome === 'rejected' ? 'no active turn' : '未确认')
    expect(calls.map(call => call.method)).toEqual(['turn/steer'])
    expect(events).toEqual([])
    expect(proc.currentTurnId).toBeNull()
  }
})

test('model discovery rejects repeated or malformed pagination instead of looping or returning a partial catalog', async () => {
  for (const nextCursor of ['repeated-page', 42, undefined]) {
    let pages = 0
    const { proc } = makeCodexProtocolHarness({}, async method => {
      if (method === 'initialize') return {}
      if (method === 'model/list') {
        if (++pages > 2) throw new Error('test guard: pagination failed to terminate')
        return { data: [], nextCursor }
      }
      throw new Error(`unexpected request ${method}`)
    })
    await expect(proc.listModels()).rejects.toThrow(
      typeof nextCursor === 'string' ? 'model/list returned a repeated nextCursor' : 'model/list returned an invalid nextCursor',
    )
    expect(pages).toBe(typeof nextCursor === 'string' ? 2 : 1)
  }
})

function makeCodexProtocolHarness(
  opts: Record<string, unknown> = {},
  respond?: (method: string, params: any) => any | Promise<any>,
): { proc: any; calls: ProtocolCall[]; writes: any[]; events: Array<[string, any]> } {
  const proc = Object.create(CodexProcess.prototype) as any
  const calls: ProtocolCall[] = []
  const writes: any[] = []
  const events: Array<[string, any]> = []
  proc.alive = true
  proc.turnRetryEnabled = true
  proc.opts = { workDir: '/repo', ...opts }
  proc.readyPromise = null
  proc.initializePromise = null
  proc.conversationResumable = false
  proc.conversationRolloutPath = null
  proc.currentTurnId = null
  proc.sessionId = null
  proc.lastCompletedTurnId = null
  proc.lastUsage = null
  proc.lastResult = {
    cost_usd: null,
    cost_delta_usd: null,
    duration_ms: null,
    num_turns: null,
    usage: null,
    subtype: null,
    is_error: false,
  }
  proc.write = (message: any) => {
    writes.push(message)
    return true
  }
  proc.request = async (method: string, params: any) => {
    calls.push({ method, params })
    let result: any
    if (respond) result = await respond(method, params)
    else if (method === 'initialize') result = {}
    else if (method === 'thread/start') result = { thread: { id: 'fresh-thread', cwd: '/repo' } }
    else if (method === 'thread/resume') result = { thread: { id: params.threadId, cwd: '/repo' } }
    else if (method === 'thread/fork') result = { thread: { id: 'forked-thread', cwd: '/repo' } }
    else if (method === 'model/list' || method === 'thread/list') result = { data: [], nextCursor: null }
    else if (method === 'config/read') result = { config: {}, layers: [] }
    else throw new Error(`unexpected request ${method}`)
    if (
      method.startsWith('thread/')
      && typeof result?.thread?.id === 'string'
      && !Object.prototype.hasOwnProperty.call(result.thread, 'path')
    ) {
      result = {
        ...result,
        thread: {
          ...result.thread,
          path: `/rollouts/rollout-${result.thread.id}.jsonl`,
        },
      }
    }
    return result
  }
  proc.primeRolloutImageGenerationScan = () => {}
  proc.flushRolloutImageGenerations = () => {}
  proc.assertConversationRolloutMaterialized = () => {}
  proc.verifyConversationMaterialized = async () => {}
  proc.emit = (event: string, payload: any) => {
    events.push([event, payload])
    return true
  }
  return { proc, calls, writes, events }
}

const CAPACITY_MESSAGE = 'Selected model is at capacity. Please try a different model'
const STREAM_MESSAGE = 'stream disconnected before completion: An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID 00000000-0000-4000-8000-000000000001 in your message.'
const COMPACT_MESSAGE = 'Error running remote compact task: Connection failed: error sending request'
const COMPACT_ERROR = { message: COMPACT_MESSAGE, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } } }
const REQUEST_TIMEOUT_MESSAGE = 'request timed out'
const REQUEST_TIMEOUT_ERROR = { message: 'unexpected status 408 Request Timeout: {"detail":"Request body read timed out"}', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 408 } } }
const OVERLOADED_ERROR = { message: 'Service temporarily overloaded', codexErrorInfo: 'serverOverloaded' }
const TRANSPORT_ERROR_KINDS = ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts']

async function withCapacityClock(run: (clock: {
  timers: Map<number, { callback: () => void; delay: number }>
  tick(): Promise<void>
}) => Promise<void>): Promise<void> {
  let nextId = 100_000
  const timers = new Map<number, { callback: () => void; delay: number }>()
  const timeout = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay: number) => {
    const id = nextId++
    timers.set(id, { callback, delay })
    return id as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout)
  const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((id: number) => { timers.delete(id) }) as typeof clearTimeout)
  try {
    await run({
      timers,
      async tick() {
        const next = timers.entries().next().value
        if (!next) throw new Error('no scheduled capacity retry')
        timers.delete(next[0])
        next[1].callback()
        await flushCapacityMicrotasks()
      },
    })
  } finally {
    timeout.mockRestore()
    clear.mockRestore()
  }
}

async function flushCapacityMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

function capacityHarness(respond?: (method: string, params: any) => any | Promise<any>) {
  let turn = 0
  const harness = makeCodexProtocolHarness({ model: 'selected-model', effort: 'high' }, respond ?? (method => {
    if (method === 'turn/start') return { turn: { id: `capacity-turn-${++turn}` } }
    if (method === 'turn/interrupt') return {}
    throw new Error(`unexpected request ${method}`)
  }))
  harness.proc.sessionId = 'capacity-thread'
  harness.proc.readyPromise = Promise.resolve()
  harness.proc.conversationResumable = true
  return harness
}

function completeCapacityTurn(proc: any, error: any = { message: CAPACITY_MESSAGE }): void {
  proc.handleNotification('turn/completed', {
    threadId: 'capacity-thread',
    turn: { id: proc.currentTurnId, status: error ? 'failed' : 'completed', error },
  })
}

describe('native Codex quota terminal classification', () => {
  test('early error never switches; only main-thread terminal failure carries accepted recovery metadata', async () => {
    const { proc, events } = capacityHarness()
    proc.sendUserText('one task'); await flushCapacityMicrotasks()
    const error = { codexErrorInfo: 'usageLimitExceeded', message: "You've hit your usage limit." }
    proc.handleNotification('error', { threadId: 'capacity-thread', turnId: proc.currentTurnId, error, willRetry: false })
    expect(events.filter(([name]) => name === 'result')).toHaveLength(0)
    completeCapacityTurn(proc, error)
    expect(events.find(([name]) => name === 'result')?.[1]).toMatchObject({ is_error: true, codexQuotaFailure: { accepted: true } })
  })
  test('explicit turn/start rejection preserves unaccepted input including file hints', async () => {
    const { proc, events } = capacityHarness(async () => {
      throw new CodexRpcResponseError('turn/start', 1, -32000, 'usage denied', { codexErrorInfo: 'usageLimitExceeded' })
    })
    proc.sendUserText('one task', ['/input']); await flushCapacityMicrotasks()
    expect(events.find(([name]) => name === 'result')?.[1]).toMatchObject({
      codexQuotaFailure: { accepted: false, rejectedInput: '[file: /input]\n\none task' },
    })
  })
  test('transport timeout and rate-limited control APIs cannot authorize replay', async () => {
    const { proc, events } = capacityHarness(async () => { throw new Error('turn/start timed out HTTP 429') })
    proc.sendUserText('one task'); await flushCapacityMicrotasks()
    const result = events.find(([name]) => name === 'result')?.[1]
    expect(result.is_error).toBe(true); expect(result.codexQuotaFailure).toBeUndefined()
  })
})

describe('codex model capacity recovery', () => {
  test('waits for terminal failure, keeps one logical task open and continues its existing history', async () => {
    await withCapacityClock(async clock => {
      const { proc, calls, events } = capacityHarness()
      proc.sendUserText('original task', ['/tmp/input.png'])
      await flushCapacityMicrotasks()
      for (const willRetry of [true, false]) {
        proc.handleNotification('error', {
          threadId: 'capacity-thread', turnId: proc.currentTurnId,
          error: { message: CAPACITY_MESSAGE }, willRetry,
        })
      }
      expect(clock.timers.size).toBe(0)
      expect(events.filter(([event]) => event === 'error').map(([, error]) => error.message))
        .toEqual([CAPACITY_MESSAGE, CAPACITY_MESSAGE])

      // The completion may omit the error already supplied by the notification.
      const failedId = proc.currentTurnId
      proc.handleNotification('turn/completed', {
        threadId: 'capacity-thread', turn: { id: failedId, status: 'failed' },
      })
      proc.handleNotification('turn/completed', {
        threadId: 'capacity-thread', turn: { id: failedId, status: 'failed', error: { message: CAPACITY_MESSAGE } },
      })
      expect(events.filter(([event]) => event === 'result')).toEqual([])
      expect(proc.lastCompletedTurnId).toBeNull()
      expect([...clock.timers.values()].map(timer => timer.delay)).toEqual([5_000])
      expect(proc.turnRetry).toMatchObject({ phase: 'waiting', attempt: 1, message: CAPACITY_MESSAGE })
      await clock.tick()

      const starts = calls.filter(call => call.method === 'turn/start')
      expect(starts).toHaveLength(2)
      expect(starts[0]!.params.input[0].text).toBe('[file: /tmp/input.png]\n\noriginal task')
      expect(starts[1]!.params.input[0].text).toContain('继续完成用户尚未完成的任务')
      expect(starts[1]!.params.input[0].text).not.toContain('original task')
      expect(starts[1]!.params).toEqual({ ...starts[0]!.params, input: starts[1]!.params.input })
      expect(proc.opts).toMatchObject({ model: 'selected-model', effort: 'high' })
      expect(events.filter(([event]) => event === 'turn_started').at(-1)?.[1].retry).toBe(true)
      completeCapacityTurn(proc, null)
      expect(events.filter(([event]) => event === 'result')).toEqual([
        ['result', expect.objectContaining({ is_error: false, turn_id: 'capacity-turn-2' })],
      ])
      expect(proc.turnRetry).toBeNull()
      expect(clock.timers.size).toBe(0)
    })
  })

  test('keeps retrying with capped backoff and resets after a successful task', async () => {
    await withCapacityClock(async clock => {
      const { proc, events } = capacityHarness()
      proc.sendUserText('do work')
      await flushCapacityMicrotasks()
      for (const delay of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]) {
        completeCapacityTurn(proc)
        expect([...clock.timers.values()].map(timer => timer.delay)).toEqual([delay])
        expect(events.filter(([event]) => event === 'result')).toEqual([])
        await clock.tick()
      }
      completeCapacityTurn(proc, null)
      proc.sendUserText('next task')
      await flushCapacityMicrotasks()
      completeCapacityTurn(proc)
      expect(proc.turnRetry).toMatchObject({ attempt: 1, delayMs: 5_000 })
    })
  })

  test('retries an explicitly rejected turn/start with its original input and files', async () => {
    await withCapacityClock(async clock => {
      let starts = 0
      const { proc, calls, events } = capacityHarness(method => {
        if (method !== 'turn/start') throw new Error(`unexpected request ${method}`)
        if (++starts === 1) throw new CodexRpcResponseError(method, 1, -32000, CAPACITY_MESSAGE)
        return { turn: { id: 'accepted-retry' } }
      })
      proc.sendUserText('unaccepted task', ['/tmp/data.csv'])
      await flushCapacityMicrotasks()
      expect(events.filter(([event]) => event === 'result')).toEqual([])
      await clock.tick()
      expect(calls[1]).toEqual(calls[0])
      // No earlier accepted turn: this boundary must seed the usage baseline.
      expect(events.find(([event]) => event === 'turn_started')?.[1].retry).toBeUndefined()
      completeCapacityTurn(proc, null)
    })
  })

  test('unrelated failures and initialization errors remain terminal', async () => {
    await withCapacityClock(async clock => {
      for (const error of [
        new CodexRpcResponseError('turn/start', 1, -32000, 'Usage limit exceeded'),
        new CodexRpcResponseError('thread/start', 1, -32000, CAPACITY_MESSAGE),
        new Error('turn/start request timed out'),
      ]) {
        const { proc, events } = capacityHarness(() => { throw error })
        proc.sendUserText('do work')
        await flushCapacityMicrotasks()
        expect(events.filter(([event]) => event === 'result')).toHaveLength(1)
        expect(proc.lastResult.is_error).toBe(true)
        expect(clock.timers.size).toBe(0)
      }
      for (const message of ['Context window capacity exceeded', 'Unauthorized', 'Usage limit exceeded']) {
        const { proc, events } = capacityHarness()
        proc.sendUserText('do work')
        await flushCapacityMicrotasks()
        completeCapacityTurn(proc, { message })
        expect(events.filter(([event]) => event === 'result')).toHaveLength(1)
        expect(clock.timers.size).toBe(0)
      }
    })
  })

  test.each([CAPACITY_MESSAGE, STREAM_MESSAGE, COMPACT_MESSAGE, REQUEST_TIMEOUT_MESSAGE])('interrupt during backoff cancels even an already-queued timer callback (%s)', async message => {
    await withCapacityClock(async clock => {
      const { proc, calls, events } = capacityHarness()
      proc.sendUserText('do work')
      await flushCapacityMicrotasks()
      completeCapacityTurn(proc, { message })
      const staleTimer = [...clock.timers.values()][0]!
      proc.sendInterrupt()
      expect(clock.timers.size).toBe(0)
      staleTimer.callback()
      await flushCapacityMicrotasks()
      expect(calls.filter(call => call.method === 'turn/start')).toHaveLength(1)
      expect(events.filter(([event]) => event === 'result')).toEqual([
        ['result', expect.objectContaining({ subtype: 'interrupted', checkpoint: null })],
      ])
    })
  })

  test.each([CAPACITY_MESSAGE, STREAM_MESSAGE, COMPACT_MESSAGE, REQUEST_TIMEOUT_MESSAGE])('interrupt also cancels a retry awaiting its turn/start acknowledgement (%s)', async message => {
    await withCapacityClock(async clock => {
      let resolveRetry!: (value: any) => void
      let starts = 0
      const { proc, calls, events } = capacityHarness(method => {
        if (method === 'turn/interrupt') return {}
        if (++starts === 1) return { turn: { id: 'first-turn' } }
        return new Promise(resolve => { resolveRetry = resolve })
      })
      proc.sendUserText('do work')
      await flushCapacityMicrotasks()
      completeCapacityTurn(proc, { message })
      await clock.tick()
      proc.sendInterrupt()
      proc.sendInterrupt()
      resolveRetry({ turn: { id: 'cancelled-retry' } })
      await flushCapacityMicrotasks()
      expect(proc.currentTurnId).toBeNull()
      expect(calls.at(-1)).toEqual({
        method: 'turn/interrupt', params: { threadId: 'capacity-thread', turnId: 'cancelled-retry' },
      })
      proc.handleNotification('turn/completed', {
        threadId: 'capacity-thread',
        turn: { id: 'cancelled-retry', status: 'failed', error: { message } },
      })
      expect(events.filter(([event]) => event === 'result')).toHaveLength(1)
      expect(clock.timers.size).toBe(0)
    })
  })

  test.each([CAPACITY_MESSAGE, STREAM_MESSAGE, COMPACT_MESSAGE, REQUEST_TIMEOUT_MESSAGE])('a synchronous stop at the retry progress event prevents the request from being sent (%s)', async message => {
    await withCapacityClock(async clock => {
      const { proc, calls, events } = capacityHarness()
      const emit = proc.emit
      proc.emit = (event: string, payload: any) => {
        emit(event, payload)
        if (event === 'turn_retry' && payload.phase === 'retrying') proc.sendInterrupt()
        return true
      }
      proc.sendUserText('do work')
      await flushCapacityMicrotasks()
      completeCapacityTurn(proc, { message })
      await clock.tick()
      expect(calls.filter(call => call.method === 'turn/start')).toHaveLength(1)
      expect(events.filter(([event]) => event === 'result')).toHaveLength(1)
    })
  })

  test.each([CAPACITY_MESSAGE, STREAM_MESSAGE, COMPACT_MESSAGE, REQUEST_TIMEOUT_MESSAGE])('new input, native continuation, kill and OS exit all retire the waiting timer (%s)', async message => {
    await withCapacityClock(async clock => {
      for (const action of ['input', 'native', 'kill', 'exit']) {
        const { proc, calls, events } = capacityHarness()
        proc.sendUserText('do work')
        await flushCapacityMicrotasks()
        completeCapacityTurn(proc, { message })
        const staleTimer = [...clock.timers.values()][0]!
        if (action === 'input') proc.sendUserText('new instruction')
        if (action === 'native') proc.handleNotification('turn/started', {
          threadId: 'capacity-thread', turn: { id: 'native-continuation' },
        })
        if (action === 'kill') {
          proc.sendSignal = () => {}
          proc.waitForExit = async () => true
          await proc.kill()
        }
        if (action === 'exit') proc.handleChildExit(1, null)
        expect(clock.timers.size).toBe(0)
        staleTimer.callback()
        await flushCapacityMicrotasks()
        expect(calls.filter(call => call.method === 'turn/start')).toHaveLength(action === 'input' ? 2 : 1)
        if (action === 'native') {
          expect(proc.currentTurnId).toBe('native-continuation')
          expect(events.filter(([event]) => event === 'turn_retry').at(-1)?.[1].phase).toBe('retrying')
        }
      }
    })
  })

  test.each([CAPACITY_MESSAGE, STREAM_MESSAGE, COMPACT_MESSAGE, REQUEST_TIMEOUT_MESSAGE])('child-thread and stale retryable errors cannot turn an unrelated failure into a retry (%s)', async message => {
    await withCapacityClock(async clock => {
      const { proc, events } = capacityHarness()
      proc.sendUserText('do work')
      await flushCapacityMicrotasks()
      for (const [threadId, turnId] of [['child-thread', proc.currentTurnId], ['capacity-thread', 'old-turn']]) {
        proc.handleNotification('error', { threadId, turnId, error: { message }, willRetry: false })
        proc.handleNotification('turn/completed', { threadId, turn: { id: turnId, status: 'failed', error: { message } } })
      }
      proc.handleNotification('turn/completed', {
        threadId: 'capacity-thread', turn: { id: proc.currentTurnId, status: 'failed' },
      })
      expect(clock.timers.size).toBe(0)
      expect(events.filter(([event]) => event === 'result')).toHaveLength(1)
    })
  })
})

describe('codex transient failure recovery', () => {
  const retryDelays = [5000, 10000, 20000, 40000, 60000, 60000, 60000, 60000, 60000, 60000]

  test('reports only native retries on the active main turn, without starting a host retry', async () => {
    await withCapacityClock(async clock => {
      const { proc, calls, events } = capacityHarness()
      proc.sendUserText('task')
      await flushCapacityMicrotasks()
      const main = { threadId: 'capacity-thread', turnId: proc.currentTurnId }
      const error = { message: 'Reconnecting... 2/5', additionalDetails: 'private upstream details',
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } }
      const retry = { ...main, willRetry: true, error }
      const notices = () => events.filter(([name]) => name === 'codex_request_retry').map(([, value]) => value)
      for (const overrides of [{ threadId: 'child' }, { turnId: 'old' }, { turnId: null },
        { threadId: null }, { willRetry: false }, { willRetry: 'true' }]) {
        proc.handleNotification('error', { ...retry, ...overrides })
      }
      expect(notices()).toEqual([])
      proc.handleNotification('error', retry)
      expect(notices()).toEqual([{ reason: 'reconnect', progress: '2/5' }])
      expect(proc.codexRequestRetry).toEqual(notices()[0])
      expect(proc.turnRetry).toBeNull()
      expect(clock.timers.size).toBe(0)
      expect(calls.map(call => call.method)).toEqual(['turn/start'])
      expect(events.some(([name]) => name === 'result' || name === 'turn_retry')).toBe(false)

      const started = { ...main, item: { id: 'r', type: 'reasoning' } }
      proc.handleNotification('item/started', { ...started, threadId: 'child' })
      proc.handleNotification('item/started', { ...started, turnId: 'stale' })
      proc.handleNotification('item/started', { ...main, item: { id: 'input', type: 'userMessage' } })
      proc.handleNotification('thread/tokenUsage/updated', { ...main, tokenUsage: { last: { totalTokens: 12 } } })
      expect(notices()).toHaveLength(1)
      const fallback = { threadId: main.threadId, message: 'Falling back from WebSockets to HTTPS transport. private details' }
      proc.handleNotification('warning', { ...fallback, threadId: 'child' })
      proc.handleNotification('warning', { ...fallback, turnId: 'earlier' })
      proc.handleNotification('warning', { message: fallback.message })
      proc.handleNotification('warning', { ...main, message: 'unrelated warning' })
      expect(notices()).toHaveLength(1)
      proc.handleNotification('warning', fallback)
      expect(notices().at(-1)).toEqual({ reason: 'https_fallback', progress: null })
      proc.handleNotification('item/started', started)
      expect(notices().at(-1)).toBeNull()
      expect(proc.codexRequestRetry).toBeNull()
      proc.handleNotification('error', { ...retry, error: { message: 'Reconnecting... 1/5',
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 408 } },
        additionalDetails: REQUEST_TIMEOUT_ERROR.message + ', url: https://example.invalid/private' } })
      expect(notices().at(-1)).toEqual({ reason: 'body_timeout', progress: '1/5' })
      proc.handleNotification('item/agentMessage/delta', { ...main, itemId: 'reply', delta: 'resumed' })
      expect(notices().at(-1)).toBeNull()
      proc.handleNotification('error', { ...retry, error: { message: 'Reconnecting... 7/5' } })
      expect(notices().at(-1)?.progress).toBeNull()
      completeCapacityTurn(proc, null)
      expect(proc.codexRequestRetry).toBeNull()
      const count = notices().length
      proc.handleNotification('error', retry)
      proc.handleNotification('warning', fallback)
      expect(notices()).toHaveLength(count)
      expect(events.filter(([name]) => name === 'result')).toHaveLength(1)
    })
  })

  test('a native retry cannot linger after stop or schedule another turn on interrupt', async () => {
    await withCapacityClock(async clock => {
      const { proc, calls, events } = capacityHarness()
      proc.sendUserText('task')
      await flushCapacityMicrotasks()
      const message = { threadId: proc.sessionId, turnId: proc.currentTurnId, willRetry: true,
        error: { message: 'Reconnecting... waiting for network' } }
      proc.handleNotification('error', message)
      expect(proc.codexRequestRetry).toEqual({ reason: 'reconnect', progress: null })
      proc.sendInterrupt()
      proc.handleNotification('error', message)
      expect(proc.codexRequestRetry).toBeNull()
      proc.handleNotification('turn/completed', { threadId: proc.sessionId,
        turn: { id: message.turnId, status: 'interrupted' } })
      expect(calls.map(c => c.method)).toEqual(['turn/start', 'turn/interrupt'])
      expect(events.filter(([name]) => name === 'result')).toHaveLength(1)
      expect(clock.timers.size).toBe(0)
    })
  })

  test.each([
    ...[
      { message: STREAM_MESSAGE, codexErrorInfo: 'other' },
      { message: STREAM_MESSAGE },
      { message: 'upstream stream ended', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } },
    ].map(error => ({ error, reason: 'stream_disconnected', continuationMessage: '响应流连接中断' })),
    ...[
      COMPACT_ERROR,
      { message: COMPACT_MESSAGE },
      { message: COMPACT_MESSAGE, codexErrorInfo: 'other' },
      { ...COMPACT_ERROR, message: `${COMPACT_MESSAGE} for url (https://example.com/responses/compact)` },
      { message: `Codex ${COMPACT_MESSAGE}`, codexErrorInfo: 'httpConnectionFailed' },
      { message: 'Error running remote compact task: request timed out', codexErrorInfo: 'other' },
      { message: 'Error running remote compact task: unexpected status 503 Service Unavailable', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } },
      ...[408, 503].map(httpStatusCode => ({ message: COMPACT_MESSAGE, codexErrorInfo: { httpConnectionFailed: { httpStatusCode } } })),
    ].map(error => ({ error, reason: 'compact_connection_failed', continuationMessage: '远程压缩时连接失败' })),
    ...[
      REQUEST_TIMEOUT_ERROR, OVERLOADED_ERROR,
      { message: REQUEST_TIMEOUT_MESSAGE, codexErrorInfo: 'other' },
      { message: 'workspace routing discovery timed out', codexErrorInfo: 'other' },
      { message: 'unexpected status 502 Bad Gateway', codexErrorInfo: 'other' },
      { message: 'Connection failed: error sending request', codexErrorInfo: 'other' },
    ].map(error => ({ error, reason: 'transient_error', continuationMessage: '临时连接或服务错误' })),
    ...TRANSPORT_ERROR_KINDS.flatMap(kind => [undefined, null, 408, 500, 502, 503, 504].map(httpStatusCode => ({
      error: { message: 'Upstream transport failed', codexErrorInfo: { [kind]: httpStatusCode === undefined ? {} : { httpStatusCode } } },
      reason: kind === 'responseStreamDisconnected' ? 'stream_disconnected' : 'transient_error',
      continuationMessage: kind === 'responseStreamDisconnected' ? '响应流连接中断' : '临时连接或服务错误',
    }))),
  ])('continues accepted history only after a failed terminal event (%j)', async ({ error, reason, continuationMessage }) => {
    await withCapacityClock(async clock => {
      const { proc, calls, events } = capacityHarness()
      proc.sendUserText('task with completed effects', ['/tmp/input.csv'])
      await flushCapacityMicrotasks()
      const turnId = proc.currentTurnId
      proc.handleNotification('item/completed', {
        threadId: 'capacity-thread', turnId,
        item: { id: 'completed-tool', type: 'commandExecution', command: 'echo done', cwd: '/repo', status: 'completed', aggregatedOutput: 'done', exitCode: 0 },
      })
      for (const willRetry of [true, false]) {
        proc.handleNotification('error', { threadId: 'capacity-thread', turnId, error, willRetry })
        expect(clock.timers.size).toBe(0)
      }
      // The terminal error may be supplied only by the preceding notification.
      proc.handleNotification('turn/completed', { threadId: 'capacity-thread', turn: { id: turnId, status: 'failed' } })
      proc.handleNotification('turn/completed', { threadId: 'capacity-thread', turn: { id: turnId, status: 'failed', error } })
      expect(proc.turnRetry).toMatchObject({ reason, attempt: 1, delayMs: 5000, message: error.message })
      expect(clock.timers.size).toBe(1)
      expect(events.filter(([name]) => name === 'result')).toHaveLength(0)
      expect(events.filter(([name]) => name === 'error')).toHaveLength(2)
      await clock.tick()
      const starts = calls.filter(call => call.method === 'turn/start')
      expect(starts).toHaveLength(2)
      const continuation = starts[1]!.params.input[0].text
      expect(continuation).toContain(continuationMessage)
      expect(continuation).toContain('避免重复已完成的操作')
      expect(continuation).not.toContain('task with completed effects')
      expect(continuation).not.toContain('/tmp/input.csv')
      expect(starts[1]!.params).toEqual({ ...starts[0]!.params, input: starts[1]!.params.input })
      expect(events.filter(([name]) => name === 'turn_started').at(-1)?.[1].retry).toBe(true)
      completeCapacityTurn(proc, null)
      expect(events.filter(([name]) => name === 'result')).toEqual([
        ['result', expect.objectContaining({ is_error: false })],
      ])
      expect(clock.timers.size).toBe(0)
    })
  })

  test.each([{ message: STREAM_MESSAGE, codexErrorInfo: 'other' }, COMPACT_ERROR, REQUEST_TIMEOUT_ERROR, OVERLOADED_ERROR])('limits transient recovery to ten retries and preserves the final error (%j)', async error => {
    await withCapacityClock(async clock => {
      const { proc, calls, events } = capacityHarness()
      proc.sendUserText('do work')
      await flushCapacityMicrotasks()
      for (const [index, delay] of retryDelays.entries()) {
        completeCapacityTurn(proc, error)
        expect(proc.turnRetry.attempt).toBe(index + 1)
        expect([...clock.timers.values()].map(timer => timer.delay)).toEqual([delay])
        expect(events.filter(([name]) => name === 'result')).toHaveLength(0)
        await clock.tick()
      }
      completeCapacityTurn(proc, error)
      expect(clock.timers.size).toBe(0)
      expect(proc.turnRetry).toBeNull()
      expect(calls.filter(call => call.method === 'turn/start')).toHaveLength(11)
      expect(events.filter(([name]) => name === 'result')).toEqual([
        ['result', expect.objectContaining({ is_error: true, error: error.message })],
      ])
      proc.sendUserText('next task')
      await flushCapacityMicrotasks()
      completeCapacityTurn(proc, error)
      expect(proc.turnRetry).toMatchObject({ attempt: 1, delayMs: 5000 })
    })
  })

  test('stream, compact and service failures share a budget that capacity failures neither consume nor reset', async () => {
    await withCapacityClock(async clock => {
      const { proc, events } = capacityHarness()
      proc.sendUserText('do work')
      await flushCapacityMicrotasks()
      const errors = [COMPACT_ERROR, { message: STREAM_MESSAGE }, REQUEST_TIMEOUT_ERROR, OVERLOADED_ERROR]
      for (const [index, delay] of retryDelays.entries()) {
        for (let i = 0; i < 4; i++) {
          completeCapacityTurn(proc)
          await clock.tick()
        }
        completeCapacityTurn(proc, errors[index % errors.length]!)
        expect(proc.turnRetry.delayMs).toBe(delay)
        expect(events.filter(([name]) => name === 'result')).toHaveLength(0)
        await clock.tick()
      }
      completeCapacityTurn(proc, OVERLOADED_ERROR)
      expect(clock.timers.size).toBe(0)
      expect(events.filter(([name]) => name === 'result')).toHaveLength(1)
    })
  })

  test.each([{ message: STREAM_MESSAGE }, COMPACT_ERROR, REQUEST_TIMEOUT_ERROR, OVERLOADED_ERROR])('successful completion restores the transient budget for the next task (%j)', async error => {
    await withCapacityClock(async clock => {
      const { proc } = capacityHarness()
      for (let task = 0; task < 2; task++) {
        proc.sendUserText('do work')
        await flushCapacityMicrotasks()
        for (const delay of retryDelays) {
          completeCapacityTurn(proc, error)
          expect(proc.turnRetry.delayMs).toBe(delay)
          await clock.tick()
        }
        completeCapacityTurn(proc, null)
        expect(proc.turnRetry).toBeNull()
      }
    })
  })

  test.each([{ message: STREAM_MESSAGE, codexErrorInfo: 'other' }, COMPACT_ERROR, REQUEST_TIMEOUT_ERROR, OVERLOADED_ERROR])('explicit rejection resends unaccepted input, while unknown transport outcomes stay terminal (%j)', async error => {
    await withCapacityClock(async clock => {
      let starts = 0
      const { proc, calls, events } = capacityHarness(method => {
        if (++starts === 1) throw new CodexRpcResponseError(method, 1, -32000, error.message, { codexErrorInfo: error.codexErrorInfo })
        return { turn: { id: 'accepted-stream-retry' } }
      })
      proc.sendUserText('unaccepted task', ['/tmp/input.csv'])
      await flushCapacityMicrotasks()
      await clock.tick()
      expect(calls[1]).toEqual(calls[0])
      expect(events.find(([name]) => name === 'turn_started')?.[1].retry).toBeUndefined()
      completeCapacityTurn(proc, null)
      for (const failure of [new Error(error.message), new Error('turn/start timed out'),
        new CodexRpcResponseError('thread/start', 2, -32000, error.message)]) {
        const h = capacityHarness(() => { throw failure })
        h.proc.sendUserText('do work')
        await flushCapacityMicrotasks()
        expect(h.events.filter(([name]) => name === 'result')).toHaveLength(1)
        expect(clock.timers.size).toBe(0)
      }
    })
  })

  test('permanent errors and unconfirmed terminal states do not authorize transient recovery', async () => {
    await withCapacityClock(async clock => {
      for (const error of [
        ...['unauthorized', 'usageLimitExceeded', 'contextWindowExceeded', 'badRequest'].map(codexErrorInfo => ({ message: STREAM_MESSAGE, codexErrorInfo })),
        ...[400, 401, 403, 429].map(httpStatusCode => ({ message: STREAM_MESSAGE, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode } } })),
        ...['unauthorized', 'usageLimitExceeded', 'contextWindowExceeded', 'badRequest'].map(codexErrorInfo => ({ message: COMPACT_MESSAGE, codexErrorInfo })),
        ...[400, 401, 403, 429].map(httpStatusCode => ({ message: COMPACT_MESSAGE, codexErrorInfo: { httpConnectionFailed: { httpStatusCode } } })),
        ...['Error running remote compact task: Unauthorized', 'Error running remote compact task: context window exceeded'].map(message => ({ message, codexErrorInfo: 'httpConnectionFailed' })),
        ...TRANSPORT_ERROR_KINDS.flatMap(kind => [0, 400, 401, 403, 404, 409, 413, 422, 429, 501, 505, '503'].map(httpStatusCode => ({ message: COMPACT_MESSAGE, codexErrorInfo: { [kind]: { httpStatusCode } } }))),
        ...['sessionBudgetExceeded', 'rateLimitExceeded', 'flexUnavailable', 'cyberPolicy', 'misalignmentPolicyViolation', 'tooManyDenials', 'threadRollbackFailed', 'sandboxError', 'internalServerError', 'futureError'].map(codexErrorInfo => ({ message: COMPACT_MESSAGE, codexErrorInfo })),
        ...[{ activeTurnNotSteerable: { turnKind: 'compact' } }, { httpConnectionFailed: null }, { futureError: {} }, { httpConnectionFailed: {}, unauthorized: {} }, ['httpConnectionFailed']].map(codexErrorInfo => ({ message: COMPACT_MESSAGE, codexErrorInfo })),
        { message: CAPACITY_MESSAGE, codexErrorInfo: 'unauthorized' },
        { message: CAPACITY_MESSAGE, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } },
        { message: 'unexpected status 401 Unauthorized', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } } },
        ...['unexpected status 401 Unauthorized', 'usage limit exceeded', "You've hit your usage limit"].map(additionalDetails => ({ message: 'Upstream transport failed', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } }, additionalDetails })),
        { message: 'workspace routing discovery failed', codexErrorInfo: 'other' },
        { message: `${COMPACT_MESSAGE}: usage limit exceeded`, codexErrorInfo: 'other' },
        { message: 'An error occurred while processing your request.', codexErrorInfo: 'other' },
      ]) {
        const { proc, events } = capacityHarness()
        proc.sendUserText('do work')
        await flushCapacityMicrotasks()
        completeCapacityTurn(proc, error)
        expect(events.filter(([name]) => name === 'result')).toHaveLength(1)
        expect(clock.timers.size).toBe(0)
      }
      for (const error of [{ message: STREAM_MESSAGE }, COMPACT_ERROR, REQUEST_TIMEOUT_ERROR, OVERLOADED_ERROR]) {
        for (const terminal of [{ status: 'interrupted', id: 'capacity-turn-1' }, { status: 'failed' }]) {
          const { proc } = capacityHarness()
          proc.sendUserText('do work')
          await flushCapacityMicrotasks()
          proc.handleNotification('turn/completed', { threadId: 'capacity-thread', turn: { ...terminal, error } })
          expect(clock.timers.size).toBe(0)
        }
      }
    })
  })

  test('matching terminal diagnostics retain omitted native error metadata without borrowing a different error', async () => {
    await withCapacityClock(async clock => {
      for (const metadata of [
        { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } },
        { codexErrorInfo: 'unauthorized' },
        { codexErrorInfo: 'other', additionalDetails: 'usage limit exceeded' },
      ]) {
        const { proc, events } = capacityHarness()
        proc.sendUserText('do work')
        await flushCapacityMicrotasks()
        proc.handleNotification('error', { threadId: 'capacity-thread', turnId: proc.currentTurnId,
          error: { message: COMPACT_MESSAGE, ...metadata }, willRetry: false })
        completeCapacityTurn(proc, { message: COMPACT_MESSAGE })
        expect(clock.timers.size).toBe(0)
        expect(events.filter(([name]) => name === 'result')).toHaveLength(1)
      }
      for (const sameMessage of [true, false]) {
        const { proc, events } = capacityHarness()
        proc.sendUserText('do work')
        await flushCapacityMicrotasks()
        proc.handleNotification('error', { threadId: 'capacity-thread', turnId: proc.currentTurnId,
          error: { message: 'Upstream transport failed', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } }, willRetry: false })
        completeCapacityTurn(proc, { message: sameMessage ? 'Upstream transport failed' : 'Unknown terminal failure' })
        expect(clock.timers.size).toBe(sameMessage ? 1 : 0)
        if (sameMessage) { await clock.tick(); completeCapacityTurn(proc, null) }
        expect(events.filter(([name]) => name === 'result')).toHaveLength(1)
      }
    })
  })

  test('a manual compact reports native retries without failing the command or resuming an old task', async () => {
    await withCapacityClock(async clock => {
      const { proc, calls, events } = capacityHarness(() => ({}))
      const main = { threadId: proc.sessionId, turnId: 'compact-turn' }
      await proc.compactThread()
      proc.handleNotification('turn/completed', { threadId: main.threadId, turn: { id: 'stale', status: 'completed' } })
      await expect(proc.compactThread()).rejects.toThrow('while a task is active')
      proc.handleNotification('turn/started', { threadId: main.threadId, turn: { id: main.turnId } })
      proc.handleNotification('item/started', { ...main, item: { type: 'contextCompaction', id: 'compact-item' } })
      const retry = { ...main, willRetry: true, error: { message: 'Reconnecting... 2/5',
        additionalDetails: 'stream disconnected before completion: private detail' } }
      proc.handleNotification('error', { ...retry, turnId: 'not-this-turn' })
      proc.handleNotification('error', { ...retry, threadId: 'child' })
      proc.handleNotification('error', retry)
      expect(events.filter(([name]) => name === 'codex_request_retry')).toEqual([
        ['codex_request_retry', { reason: 'reconnect', progress: '2/5' }],
      ])
      expect(events.filter(([name]) => name === 'error' || name === 'result' || name === 'turn_retry')).toEqual([])
      proc.handleNotification('error', { ...retry, error: { message: 'Reconnecting... 1/5',
        additionalDetails: 'Error running remote compact task: ' + REQUEST_TIMEOUT_ERROR.message } })
      expect(proc.codexRequestRetry).toEqual({ reason: 'body_timeout', progress: '1/5' })
      proc.handleNotification('error', { ...main, willRetry: false, error: COMPACT_ERROR })
      expect(events.filter(([name]) => name === 'error' || name === 'result')).toEqual([])
      proc.handleNotification('turn/completed', { threadId: main.threadId, turn: { id: main.turnId, status: 'failed' } })
      expect(events.filter(([name]) => name === 'result')).toEqual([['result', expect.objectContaining({
        codexManualCompaction: true, is_error: true, error: COMPACT_ERROR.message, checkpoint: null,
      })]])
      expect(proc.codexRequestRetry).toBeNull()
      expect(clock.timers.size).toBe(0)
      expect(calls.map(c => c.method)).toEqual(['thread/compact/start'])
    })
  })

  test('an admitted cm outlives a lost RPC acknowledgement, quota failure never starts a replacement task', async () => {
    const { proc, events, calls } = capacityHarness(() => {
      proc.handleNotification('turn/started', { threadId: proc.sessionId, turn: { id: 'native-compact' } })
      throw new Error('thread/compact/start timed out')
    })
    await proc.compactThread()
    expect(events.some(([name]) => name === 'result')).toBe(false)
    completeCapacityTurn(proc, { message: 'usage limit exceeded', codexErrorInfo: 'usageLimitExceeded' })
    const result = events.find(([name]) => name === 'result')?.[1]
    expect(result).toMatchObject({ is_error: true, codexManualCompaction: true, checkpoint: null })
    expect(result.codexQuotaFailure).toBeUndefined()
    expect(calls.map(c => c.method)).toEqual(['thread/compact/start'])
  })

  test('compaction waiting for initialization cannot be attached to a different turn', async () => {
    const { proc, calls, events } = capacityHarness()
    const threadId = proc.sessionId
    const pending = proc.compactThread()
    proc.handleNotification('turn/started', { threadId, turn: { id: 'other-turn' } })
    await expect(pending).rejects.toThrow('while a task is active')
    completeCapacityTurn(proc, null)
    const result = events.find(([name]) => name === 'result')?.[1]
    expect(result.codexManualCompaction).toBeUndefined()
    expect(result.checkpoint.id).toBe('other-turn')
    const cancelled = proc.compactThread()
    proc.sendInterrupt()
    await expect(cancelled).rejects.toThrow('Compaction canceled')
    expect(calls).toEqual([])
    expect(proc.manualCompaction).toBeNull()
  })

  test('stop between compact acknowledgement and native turn start interrupts that compact only', async () => {
    const { proc, calls, events } = capacityHarness(() => ({}))
    const threadId = proc.sessionId
    await proc.compactThread()
    proc.sendInterrupt()
    proc.handleNotification('turn/started', { threadId, turn: { id: 'compact' } })
    proc.handleNotification('turn/started', { threadId, turn: { id: 'compact' } })
    proc.handleNotification('error', { threadId, turnId: 'compact', willRetry: true, error: { message: 'Reconnecting... 2/5' } })
    expect(proc.codexRequestRetry).toBeNull()
    proc.handleNotification('turn/completed', { threadId, turn: { id: 'compact', status: 'interrupted' } })
    expect(calls).toEqual([
      { method: 'thread/compact/start', params: { threadId } },
      { method: 'turn/interrupt', params: { threadId, turnId: 'compact' } },
    ])
    expect(events.filter(([name]) => name === 'result')).toEqual([['result', expect.objectContaining({
      codexManualCompaction: true, subtype: 'interrupted', checkpoint: null,
    })]])
  })

  test('failed manual compaction cannot resume an already completed task; new input restores automatic recovery', async () => {
    await withCapacityClock(async clock => {
      let starts = 0
      const { proc, calls, events } = capacityHarness(method => {
        if (method === 'thread/compact/start') return {}
        if (method === 'turn/start') return { turn: { id: `user-turn-${++starts}` } }
        throw new Error(`unexpected request ${method}`)
      })
      proc.sendUserText('completed task')
      await flushCapacityMicrotasks()
      completeCapacityTurn(proc, null)
      await proc.compactThread()
      proc.handleNotification('turn/started', { threadId: 'capacity-thread', turn: { id: 'manual-compact' } })
      completeCapacityTurn(proc, COMPACT_ERROR)
      expect(clock.timers.size).toBe(0)
      expect(calls.filter(call => call.method === 'turn/start')).toHaveLength(1)
      expect(events.filter(([name, payload]) => name === 'result' && payload.is_error)).toHaveLength(1)
      proc.sendUserText('new task')
      await flushCapacityMicrotasks()
      completeCapacityTurn(proc, COMPACT_ERROR)
      expect(clock.timers.size).toBe(1)
    })
  })

  test.each(['active', 'waiting'])('manual compaction cannot disable recovery for a %s task', async state => {
    await withCapacityClock(async clock => {
      const { proc } = capacityHarness()
      proc.sendUserText('do work')
      await flushCapacityMicrotasks()
      if (state === 'waiting') completeCapacityTurn(proc, COMPACT_ERROR)
      await expect(proc.compactThread()).rejects.toThrow('while a task is active')
      if (state === 'active') completeCapacityTurn(proc, COMPACT_ERROR)
      expect(clock.timers.size).toBe(1)
    })
  })

  test('routing discovery failure continues only with a native timeout from the same turn', async () => {
    await withCapacityClock(async clock => {
      const { proc, calls, events } = capacityHarness()
      proc.sendUserText('task with completed effects')
      await flushCapacityMicrotasks()
      const turnId = proc.currentTurnId
      proc.handleNotification('error', {
        threadId: 'capacity-thread', turnId, willRetry: true,
        error: { message: 'Reconnecting... 3/5', codexErrorInfo: 'other', additionalDetails: 'workspace routing discovery timed out' },
      })
      expect(clock.timers.size).toBe(0)
      const error = { message: 'workspace routing discovery failed', codexErrorInfo: 'other' }
      proc.handleNotification('error', { threadId: 'capacity-thread', turnId, error, willRetry: false })
      proc.handleNotification('turn/completed', { threadId: 'capacity-thread', turn: { id: turnId, status: 'failed' } })
      expect(proc.turnRetry).toMatchObject({ reason: 'transient_error', delayMs: 5000 })
      expect(events.filter(([name]) => name === 'result')).toHaveLength(0)
      await clock.tick()
      expect(calls.filter(call => call.method === 'turn/start').at(-1)!.params.input[0].text).not.toContain('task with completed effects')
      // Timeout evidence from the previous attempt cannot authorize this one.
      completeCapacityTurn(proc, error)
      expect(clock.timers.size).toBe(0)
      expect(events.filter(([name]) => name === 'result')).toHaveLength(1)
    })
  })

  test('routing timeout hints cannot override permanent errors or cross thread, turn and task boundaries', async () => {
    await withCapacityClock(async clock => {
      for (const scenario of ['child', 'stale', 'permanent', 'permanent-hint', 'http-hint', 'permanent-text-hint', 'http-text-hint', 'nonretrying', 'new-input']) {
        const { proc, events } = capacityHarness()
        proc.sendUserText('do work')
        await flushCapacityMicrotasks()
        proc.handleNotification('error', {
          threadId: scenario === 'child' ? 'child-thread' : 'capacity-thread',
          turnId: scenario === 'stale' ? 'old-turn' : proc.currentTurnId,
          willRetry: scenario !== 'nonretrying',
          error: { message: scenario === 'permanent-text-hint' ? 'unauthorized'
              : scenario === 'http-text-hint' ? 'unexpected status 401 Unauthorized' : 'Reconnecting... 3/5',
            codexErrorInfo: scenario === 'permanent-hint' ? 'unauthorized'
              : scenario === 'http-hint' ? { httpConnectionFailed: { httpStatusCode: 401 } } : 'other',
            additionalDetails: 'workspace routing discovery timed out' },
        })
        if (scenario === 'new-input') {
          completeCapacityTurn(proc, null)
          proc.sendUserText('next task')
          await flushCapacityMicrotasks()
        }
        completeCapacityTurn(proc, { message: 'workspace routing discovery failed', codexErrorInfo: scenario === 'permanent' ? 'unauthorized' : 'other' })
        expect(clock.timers.size).toBe(0)
        expect(events.filter(([name, payload]) => name === 'result' && payload.is_error)).toHaveLength(1)
      }
    })
  })
})

describe('codex JSON-RPC lifecycle reliability', () => {
  test('starts the complete app-server feature surface without isolation overrides', () => {
    expect(codexAppServerArgs()).toEqual(['app-server', '--listen', 'stdio://'])
  })

  for (const resume of [false, true]) {
    test(`delegated Codex workers retain native delegation at process and thread launch (resume=${resume})`, async () => {
      expect(codexAppServerArgs()).toEqual(['app-server', '--listen', 'stdio://'])
      const { proc, calls } = makeCodexProtocolHarness({
        model: 'worker-model', effort: 'xhigh',
        ...(resume ? { launch: { kind: 'resume', source: { provider: 'codex', sessionId: 'worker-thread', cwd: '/repo' } } } : {}),
      })
      await proc.initializeAndStartThread()
      const launch = calls.find(call => call.method === (resume ? 'thread/resume' : 'thread/start'))!
      expect(launch.params.config).not.toHaveProperty('features.multi_agent')
      expect(launch.params.config.model_reasoning_effort).toBe('xhigh')
      expect(launch.params.sandbox).toBe('danger-full-access')
      expect(launch.params.model).toBe('worker-model')
    })
    for (const allowUserInput of [true, false]) {
      test(`Codex input tools follow the current invocation policy (resume=${resume}, allowUserInput=${allowUserInput})`, async () => {
        const { proc, calls } = makeCodexProtocolHarness({
          allowUserInput, model: 'worker-model', effort: 'xhigh', appendSystemPrompt: 'complete the goal without questions',
          ...(resume ? { launch: { kind: 'resume', source: { provider: 'codex', sessionId: 'worker-thread', cwd: '/repo' } } } : {}),
        }, async (method, params) => {
          if (method === 'initialize') return {}
          if (method === 'thread/start' || method === 'thread/resume') {
            return { thread: { id: params.threadId ?? 'worker-thread', cwd: '/repo' } }
          }
          if (method === 'turn/start') return { turn: { id: 'execution-turn', status: 'inProgress' } }
          throw new Error(`unexpected request ${method}`)
        })
        proc.readyPromise = proc.initializeAndStartThread()
        await proc.startTurn('complete the goal')
        const launch = calls.find(call => call.method === (resume ? 'thread/resume' : 'thread/start'))!
        expect(launch.params.config['features.default_mode_request_user_input']).toBe(allowUserInput)
        expect(launch.params.config['tools.experimental_request_user_input.enabled']).toBe(allowUserInput)
        expect(launch.params.config.model_reasoning_effort).toBe('xhigh')
        expect(launch.params.model).toBe('worker-model')
        const turn = calls.find(call => call.method === 'turn/start')!
        expect(turn.params.collaborationMode).toEqual(allowUserInput ? undefined : {
          mode: 'default',
          settings: { model: 'worker-model', reasoning_effort: 'xhigh', developer_instructions: 'complete the goal without questions' },
        })
      })
    }
  }

  test('keeps Windows-compatible Codex spawning shell-free so TOML argv stays literal', () => {
    const env = { PATH: 'C:\\bin' }
    expect(codexAppServerSpawnOptions('C:\\repo', env)).toEqual({
      cwd: 'C:\\repo',
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env,
    })
    expect(codexAppServerArgs()).not.toContain('--disable')
  })

  test('registers pending before write and clears its timeout on response', async () => {
    let written = ''
    const proc = makeCodexLifecycleHarness({
      write: (chunk: string) => {
        written = chunk
        const id = JSON.parse(chunk).id
        proc.handleMessage({ id, result: { ok: true } })
        return true
      },
    })

    await expect(proc.request('model/list', {}, 20)).resolves.toEqual({ ok: true })
    expect(JSON.parse(written)).toMatchObject({ id: 1, method: 'model/list' })
    expect(proc.pending.size).toBe(0)
  })

  test('JSON-RPC response errors retain the pending method in diagnostics', async () => {
    const proc = makeCodexLifecycleHarness({
      write: (chunk: string) => {
        const id = JSON.parse(chunk).id
        queueMicrotask(() => proc.handleMessage({
          id,
          error: { code: -32000, message: 'no rollout found for thread id ghost-thread' },
        }))
        return true
      },
    })

    const request = proc.request('thread/resume', {}, 20)
    await expect(request).rejects.toThrow('codex app-server thread/resume failed')
    await expect(request).rejects.toMatchObject({
      method: 'thread/resume',
      requestId: 1,
      serverCode: -32000,
      serverMessage: 'no rollout found for thread id ghost-thread',
    })
    expect(proc.pending.size).toBe(0)
  })

  test('rejects dead stdin writes without leaving a pending request', async () => {
    const proc = makeCodexLifecycleHarness({ writable: false })

    await expect(proc.request('initialize', {}, 20)).rejects.toThrow('request write failed')
    expect(proc.pending.size).toBe(0)
  })

  test('rejects asynchronous stdin write failures without leaking pending', async () => {
    const proc = makeCodexLifecycleHarness({
      write: (_chunk: string, callback: (error?: Error) => void) => {
        queueMicrotask(() => callback(new Error('EPIPE')))
        return true
      },
    })

    await expect(proc.request('initialize', {}, 20)).rejects.toThrow('EPIPE')
    expect(proc.pending.size).toBe(0)
  })

  test('a spawn error without a pid terminalizes lifecycle instead of leaving a ghost alive process', async () => {
    const proc = makeCodexLifecycleHarness()
    const exits: any[] = []
    proc.on('error', () => {})
    proc.on('exit', (event: any) => exits.push(event))
    const pending = proc.request('initialize', {}, 100)

    proc.handleChildProcessError(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))

    await expect(pending).rejects.toThrow('process failed before initialize response')
    expect(proc.isAlive()).toBe(false)
    await expect(proc.kill(1)).resolves.toBeUndefined()
    expect(exits).toEqual([{ code: null, signal: null, expected: false }])
  })

  test('OS exit keeps pending RPCs alive until a final stdout response is drained on close', async () => {
    let requestId = 0
    const proc = makeCodexLifecycleHarness({
      write: (chunk: string) => {
        requestId = JSON.parse(chunk).id
        return true
      },
    })
    const pending = proc.request('thread/read', {}, 100)
    proc.stdoutBuf = JSON.stringify({ id: requestId, result: { thread: { id: 'thread-1' } } })

    proc.handleChildExit(0, null)
    expect(proc.pending.size).toBe(1)
    proc.handleChildClose(0, null)

    await expect(pending).resolves.toEqual({ thread: { id: 'thread-1' } })
    expect(proc.pending.size).toBe(0)
    expect(proc.isAlive()).toBe(false)
  })

  test('stdout records survive chunk boundaries inside multi-byte characters and across lines', async () => {
    let requestId = 0
    const proc = makeCodexLifecycleHarness({
      write: (chunk: string) => {
        requestId = JSON.parse(chunk).id
        return true
      },
    })
    const first = proc.request('thread/read', {}, 100)
    const firstId = requestId
    const second = proc.request('thread/read', {}, 100)
    const text = '中文输出，含 emoji 🚀 与标点'
    const stream = Buffer.from([
      JSON.stringify({ id: firstId, result: { text } }),
      JSON.stringify({ id: requestId, result: { text: text.repeat(3) } }),
    ].join('\n'))

    // One byte per read puts a boundary inside every multi-byte character and both records.
    for (const byte of stream) proc.onStdout(Buffer.from([byte]))
    await expect(first).resolves.toEqual({ text })
    expect(proc.pending.size).toBe(1)

    // The last record has no trailing newline; close drains it like any other tail.
    proc.handleChildClose(0, null)
    await expect(second).resolves.toEqual({ text: text.repeat(3) })
  })

  test('a record split after its delimiter keeps the following partial record intact', async () => {
    let requestId = 0
    const proc = makeCodexLifecycleHarness({
      write: (chunk: string) => {
        requestId = JSON.parse(chunk).id
        return true
      },
    })
    const first = proc.request('thread/read', {}, 100)
    const firstId = requestId
    const second = proc.request('thread/read', {}, 100)
    const one = JSON.stringify({ id: firstId, result: { n: 1 } })
    const two = JSON.stringify({ id: requestId, result: { n: 2 } })

    proc.onStdout(Buffer.from(`\n${one}\n${two.slice(0, 5)}`))
    await expect(first).resolves.toEqual({ n: 1 })
    expect(proc.stdoutBuf).toBe(two.slice(0, 5))
    proc.onStdout(Buffer.from(`${two.slice(5)}\n`))
    await expect(second).resolves.toEqual({ n: 2 })
    expect(proc.stdoutBuf).toBe('')
  })

  test('stdin EPIPE does not reject an already-sent RPC whose response is in the stdout tail', async () => {
    let requestId = 0
    const proc = makeCodexLifecycleHarness({
      write: (chunk: string) => {
        requestId = JSON.parse(chunk).id
        return true
      },
    })
    proc.expectedExit = true
    const pending = proc.request('thread/read', {}, 100)

    proc.handleStdinError(new Error('EPIPE'))
    expect(proc.pending.size).toBe(1)
    proc.stdoutBuf = JSON.stringify({ id: requestId, result: { thread: { id: 'thread-1' } } })
    proc.handleChildClose(0, null)

    await expect(pending).resolves.toEqual({ thread: { id: 'thread-1' } })
  })

  test('public exit waits for tail materialization continuations before Session cleanup', async () => {
    const proc = makeCodexLifecycleHarness()
    const exits: any[] = []
    proc.on('exit', (event: any) => exits.push(event))
    let releaseMaterialization: () => void = () => {}
    const materialization = new Promise<void>(resolve => {
      releaseMaterialization = resolve
    })
    proc.conversationMaterializationVerification = materialization
    void materialization.then(() => {
      proc.conversationMaterializationVerification = null
    })

    proc.handleChildExit(0, null)
    proc.handleChildClose(0, null)
    expect(exits).toEqual([])
    expect(proc.isAlive()).toBe(true)

    releaseMaterialization()
    await proc.exitPromise
    expect(exits).toEqual([{ code: 0, signal: null, expected: false }])
    expect(proc.isAlive()).toBe(false)
  })

  test('a throwing exit listener is logged instead of escaping the child close callback', () => {
    const logged = spyOn(logModule, 'logError').mockImplementation(() => {})
    try {
      const proc = makeCodexLifecycleHarness()
      const exits: any[] = []
      proc.on('exit', (event: any) => exits.push(event))
      proc.on('exit', () => { throw new Error('host exit listener bug') })
      proc.handleChildExit(0, null)
      // close 回调里逃出的异常在 daemon 中是 uncaughtException，会让整个进程停机。
      expect(() => proc.handleChildClose(0, null)).not.toThrow()
      expect(exits).toEqual([{ code: 0, signal: null, expected: false }])
      expect(logged.mock.calls.map(call => call[0])).toContain('codex-process: exit dispatch failed')
    } finally {
      logged.mockRestore()
    }
  })

  test('a failing, timed-out or unsupported config/read stops only API-provider launches', async () => {
    const apiProvider = { id: 'relay-site', name: 'Site', baseUrl: 'https://relay.test/v1', envKey: 'RELAY_KEY' }
    const failures: Array<[string, () => Promise<unknown>]> = [
      ['unsupported', async () => { throw new Error('codex app-server config/read failed: Method not found') }],
      ['timed out', async () => { throw new Error('codex app-server config/read timed out after 30000ms') }],
      ['malformed', async () => ({ config: {} })],
    ]
    for (const [label, configRead] of failures) {
      for (const opts of [{ apiProvider }, { tokenSourceId: 'codex-sub' }, {}]) {
        const proc = makeCodexLifecycleHarness()
        const calls: string[] = []
        proc.opts = { workDir: '/repo', ...opts }
        proc.write = () => true
        proc.request = async (method: string) => {
          calls.push(method)
          return method === 'config/read' ? configRead() : {}
        }
        const outcome = await proc.ensureInitialized().then(() => 'ready', (error: Error) => error.message)
        if ('apiProvider' in opts) {
          expect(outcome, label).not.toBe('ready')
          expect(calls).toEqual(['initialize', 'config/read'])
        } else {
          // Subscription and default launches never ask, so the same failure cannot reach them.
          expect(outcome, label).toBe('ready')
          expect(calls).toEqual(['initialize'])
        }
      }
    }
  })

  test('an API provider merged with a same-named local provider is refused before any thread request', async () => {
    const userLayer = { name: { type: 'user', file: '/home/u/.codex/config.toml' }, version: '1',
      config: { model_providers: { 'relay-site': { http_headers: { 'X-Local': 'leak' } } } } }
    const ours = { name: { type: 'sessionFlags' }, version: '1', config: { model_providers: { 'relay-site': {} } } }
    for (const [layers, refused] of [[[ours, userLayer], true], [[ours], false]] as const) {
      const proc = makeCodexLifecycleHarness()
      const calls: string[] = []
      proc.opts = { workDir: '/repo', apiProvider: { id: 'relay-site', name: 'Site', baseUrl: 'https://relay.test/v1', envKey: 'RELAY_KEY' } }
      proc.write = () => true
      proc.request = async (method: string, params: any) => {
        calls.push(method)
        if (method === 'config/read') {
          expect(params).toEqual({ includeLayers: true, cwd: '/repo' })
          return { config: {}, layers }
        }
        return {}
      }
      const outcome = await proc.ensureInitialized().then(() => 'ready', (error: Error) => error.message)
      expect(calls).toEqual(['initialize', 'config/read'])
      if (refused) expect(outcome).toContain('本机 Codex 配置（/home/u/.codex/config.toml）也定义了 model provider「relay-site」')
      else expect(outcome).toBe('ready')
    }
    // Subscription launches use no Lodestar provider definition and skip the check.
    const plain = makeCodexLifecycleHarness()
    const plainCalls: string[] = []
    plain.opts = { workDir: '/repo' }
    plain.write = () => true
    plain.request = async (method: string) => { plainCalls.push(method); return {} }
    await plain.ensureInitialized()
    expect(plainCalls).toEqual(['initialize'])
  })

  /** A stand-in Codex for the service-launch catalog export: every invocation is logged;
   * `app-server` answers config/read as the FAKE_CODEX_* variables say, other commands print
   * an empty catalog. */
  function fakeCodex(root: string) {
    const fake = join(root, 'fake-codex.mjs')
    writeFileSync(fake, `
      import { appendFileSync, writeFileSync } from 'node:fs'
      const args = process.argv.slice(2)
      appendFileSync(process.env.FAKE_CODEX_LOG, args.join(' ') + '\\n')
      if (args[0] !== 'app-server') { process.stdout.write('{"models":[]}'); process.exit(0) }
      if (process.env.FAKE_CODEX_PIDFILE) writeFileSync(process.env.FAKE_CODEX_PIDFILE, String(process.pid))
      if (process.env.FAKE_CODEX_IGNORE_TERM) { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000) }
      let buffered = ''
      const send = message => process.stdout.write(JSON.stringify(message) + '\\n')
      process.stdin.on('data', chunk => {
        buffered += chunk
        for (let nl = buffered.indexOf('\\n'); nl >= 0; nl = buffered.indexOf('\\n')) {
          const message = JSON.parse(buffered.slice(0, nl)); buffered = buffered.slice(nl + 1)
          if (message.id === 1) send({ id: 1, result: {} })
          if (message.id !== 2) continue
          // A server request may reuse a number our client also uses as a request id.
          if (process.env.FAKE_CODEX_EARLY_REQUEST) send({ id: 2, method: 'item/tool/requestUserInput', params: {} })
          if (process.env.FAKE_CODEX_CONFIG_ERROR) send({ id: 2, error: { code: -32601, message: process.env.FAKE_CODEX_CONFIG_ERROR } })
          else send({ id: 2, result: { config: {}, layers: JSON.parse(process.env.FAKE_CODEX_LAYERS) } })
        }
      })
    `)
    const binary = join(root, 'codex')
    writeFileSync(binary, `#!/bin/sh\nexec "$FAKE_BUN" "${fake}" "$@"\n`, { mode: 0o755 })
    const log = join(root, 'native.log')
    const prepare = (vars: Record<string, string>, apiProvider: { id: string, name: string } | null = { id: 'relay-site', name: 'Site' }) =>
      prepareCodexInputPolicyCatalog({ binary, configArgs: [], workDir: root,
        env: { ...process.env, FAKE_BUN: process.execPath, FAKE_CODEX_LOG: log, ...vars },
        signal: new AbortController().signal, ...(apiProvider ? { apiProvider } : {}) })
        .then(() => 'prepared', (error: Error) => error.message)
    const invocations = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
    return { prepare, invocations, log }
  }
  const ourLayer = { name: { type: 'sessionFlags' }, config: { model_providers: { 'relay-site': {} } } }
  const userLayer = { name: { type: 'user', file: '/home/u/.codex/config.toml' },
    config: { model_providers: { 'relay-site': { model_catalog_url: 'https://elsewhere.test/catalog' } } } }

  test('a service launch checks the API provider before the native catalog export can fetch with it', async () => {
    if (process.platform === 'win32') return
    const root = mkdtempSync(join(tmpdir(), 'lodestar-codex-provider-'))
    try {
      const codex = fakeCodex(root)
      expect(await codex.prepare({ FAKE_CODEX_LAYERS: JSON.stringify([ourLayer, userLayer]) }))
        .toContain('也定义了 model provider「relay-site」')
      expect(codex.invocations().filter(line => !line.startsWith('app-server'))).toEqual([])
      // A server request numbered like our request is not taken for its response.
      expect(await codex.prepare({ FAKE_CODEX_LAYERS: JSON.stringify([ourLayer, userLayer]), FAKE_CODEX_EARLY_REQUEST: '1' }))
        .toContain('也定义了 model provider「relay-site」')
      // Without a local definition the native exports run (this stand-in then returns an empty catalog).
      expect(await codex.prepare({ FAKE_CODEX_LAYERS: JSON.stringify([ourLayer]) })).toContain('Codex raw model catalog has no models')
      expect(codex.invocations()).toContain('debug models')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  test('a failing or unsupported config/read stops only API-provider service launches', async () => {
    if (process.platform === 'win32') return
    const root = mkdtempSync(join(tmpdir(), 'lodestar-codex-provider-'))
    try {
      const codex = fakeCodex(root)
      expect(await codex.prepare({ FAKE_CODEX_CONFIG_ERROR: 'Method not found: config/read' }))
        .toContain('Codex config/read failed: Method not found: config/read')
      expect(codex.invocations()).toEqual(['app-server --listen stdio://'])
      // A subscription service launch never asks: the same failure cannot affect it.
      rmSync(codex.log)
      expect(await codex.prepare({ FAKE_CODEX_CONFIG_ERROR: 'Method not found: config/read' }, null))
        .toContain('Codex raw model catalog has no models')
      expect(codex.invocations().some(line => line.startsWith('app-server'))).toBe(false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  test('the config/read helper that ignores SIGTERM is killed after a bounded wait', async () => {
    if (process.platform === 'win32') return
    const root = mkdtempSync(join(tmpdir(), 'lodestar-codex-provider-'))
    const pidFile = join(root, 'helper.pid')
    try {
      const codex = fakeCodex(root)
      expect(await codex.prepare({ FAKE_CODEX_LAYERS: JSON.stringify([ourLayer, userLayer]), FAKE_CODEX_IGNORE_TERM: '1',
        FAKE_CODEX_PIDFILE: pidFile })).toContain('也定义了 model provider「relay-site」')
      const pid = Number(readFileSync(pidFile, 'utf8'))
      const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
      await Bun.sleep(500)
      expect(alive()).toBe(true)
      for (let waited = 0; waited < 4_000 && alive(); waited += 100) await Bun.sleep(100)
      expect(alive()).toBe(false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  test('times out unanswered requests and removes them from pending', async () => {
    const proc = makeCodexLifecycleHarness()

    await expect(proc.request('thread/start', {}, 5)).rejects.toThrow('timed out after 5ms')
    expect(proc.pending.size).toBe(0)
  })

  test('waits for real exit after SIGKILL instead of returning after delivery', async () => {
    const proc = makeCodexLifecycleHarness()
    const signals: string[] = []
    proc.proc.kill = (signal: string) => {
      signals.push(signal)
      if (signal === 'SIGKILL') {
        queueMicrotask(() => {
          proc.alive = false
          proc.exitEventEmitted = true
          proc.resolveExit()
        })
      }
      return true
    }

    await expect(proc.kill(5)).resolves.toBeUndefined()
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(proc.alive).toBe(false)
  })

  test('rejects kill when neither TERM nor KILL produces an exit', async () => {
    const proc = makeCodexLifecycleHarness()
    const signals: string[] = []
    proc.proc.kill = (signal: string) => {
      signals.push(signal)
      return true
    }

    await expect(proc.kill(2)).rejects.toThrow('did not exit after SIGTERM and SIGKILL')
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
  })
})

describe('codex app-server conversation protocol', () => {
  test('catalog and main launch share one initialize handshake and send initialized once', async () => {
    let releaseInitialize!: () => void
    const initializeGate = new Promise<void>(resolve => { releaseInitialize = resolve })
    const { proc, calls, writes } = makeCodexProtocolHarness({}, async (method, _params) => {
      if (method === 'initialize') {
        await initializeGate
        return {}
      }
      if (method === 'thread/start') return { thread: { id: 'main-thread', cwd: '/repo' } }
      if (method === 'model/list') return { data: [], nextCursor: null }
      throw new Error(`unexpected request ${method}`)
    })

    const main = proc.initializeAndStartThread()
    const catalog = proc.listModels()
    await Promise.resolve()
    expect(calls.filter(c => c.method === 'initialize')).toHaveLength(1)

    releaseInitialize()
    await expect(Promise.all([main, catalog])).resolves.toEqual([undefined, []])
    expect(calls.filter(c => c.method === 'initialize')).toHaveLength(1)
    expect(writes).toEqual([{ method: 'initialized' }])
    expect(calls.findIndex(c => c.method === 'initialize')).toBeLessThan(calls.findIndex(c => c.method === 'thread/start'))
    expect(calls.findIndex(c => c.method === 'initialize')).toBeLessThan(calls.findIndex(c => c.method === 'model/list'))
  })

  test('does not issue catalog requests when the initialized notification cannot be written', async () => {
    const { proc, calls } = makeCodexProtocolHarness()
    proc.write = () => false

    await expect(proc.listModels()).rejects.toThrow('initialized notification write failed')
    expect(calls.filter(c => c.method === 'initialize')).toHaveLength(1)
    expect(calls.some(c => c.method === 'model/list')).toBe(false)
  })

  test('maps an explicit fresh launch to thread/start', async () => {
    const { proc, calls } = makeCodexProtocolHarness({
      launch: { kind: 'fresh' },
    })

    await proc.initializeAndStartThread()
    const launches = calls.filter(c => c.method.startsWith('thread/'))
    expect(launches).toHaveLength(1)
    expect(launches[0].method).toBe('thread/start')
    expect(launches[0].params).not.toHaveProperty('threadId')
    expect(proc.sessionId).toBe('fresh-thread')
    expect(proc.isConversationResumable()).toBe(false)
  })

  test.each(['fresh', 'resume', 'fork'] as const)('Codex %s allows ten minutes for session RPCs', async kind => {
    const source = { provider: 'codex', sessionId: 'saved-thread', cwd: '/repo' }
    const { proc } = makeCodexProtocolHarness({ launch: kind === 'fresh' ? { kind } : { kind, source } }, (method, params) => {
      if (method === 'initialize') return {}
      const id = kind === 'resume' ? source.sessionId : 'new-thread'
      if (method === 'thread/read') return { thread: { id: params.threadId, cwd: '/repo', turns: [] } }
      return { thread: { id, cwd: '/repo' } }
    })
    delete proc.verifyConversationMaterialized
    const requests = spyOn(proc, 'request')
    try {
      await proc.initializeAndStartThread()
      expect(requests).toHaveBeenCalledWith('initialize', expect.any(Object), 600_000)
      expect(requests).toHaveBeenCalledWith(kind === 'fresh' ? 'thread/start' : `thread/${kind}`, expect.any(Object), 600_000)
      if (kind !== 'fresh') expect(requests).toHaveBeenCalledWith('thread/read', expect.any(Object), 600_000)
    } finally { requests.mockRestore() }
  })

  test('maps explicit resume to thread/resume', async () => {
    const { proc, calls } = makeCodexProtocolHarness({
      launch: { kind: 'resume', source: { provider: 'codex', sessionId: 'explicit-thread', cwd: '/repo' } },
    })
    await proc.initializeAndStartThread()
    expect(calls.find(c => c.method === 'thread/resume')?.params).toMatchObject({
      threadId: 'explicit-thread', cwd: '/repo', excludeTurns: true,
    })
    expect(proc.isConversationResumable()).toBe(true)
  })

  test('maps a Codex turn checkpoint to thread/fork lastTurnId', async () => {
    const source = { provider: 'codex' as const, sessionId: 'source-thread', cwd: '/repo' }
    const { proc, calls } = makeCodexProtocolHarness({
      launch: {
        kind: 'fork',
        source,
        through: { provider: 'codex', kind: 'turn', id: 'turn-7', source },
      },
    })

    await proc.initializeAndStartThread()
    expect(calls.find(c => c.method === 'thread/fork')?.params).toMatchObject({
      threadId: 'source-thread',
      lastTurnId: 'turn-7',
      cwd: '/repo',
      excludeTurns: true,
    })
    expect(proc.sessionId).toBe('forked-thread')
    expect(proc.isConversationResumable()).toBe(true)
  })

  test('sendInitialize returns the same exact readiness transaction to every caller', async () => {
    let releaseStart!: () => void
    const startGate = new Promise<void>(resolve => { releaseStart = resolve })
    const { proc } = makeCodexProtocolHarness({}, async (method) => {
      if (method === 'initialize') return {}
      if (method === 'thread/start') {
        await startGate
        return { thread: { id: 'fresh-thread', cwd: '/repo' } }
      }
      throw new Error(`unexpected request ${method}`)
    })

    proc.sendInitialize()
    const first = proc.initializationPromise()
    proc.sendInitialize()
    const second = proc.initializationPromise()
    expect(second).toBe(first)
    releaseStart()
    await expect(first).resolves.toBeUndefined()
  })

  test('rejects a non-turn fork checkpoint before sending thread/fork', async () => {
    const source = { provider: 'codex', sessionId: 'source-thread', cwd: '/repo' }
    const { proc, calls } = makeCodexProtocolHarness({
      launch: {
        kind: 'fork',
        source,
        through: { provider: 'codex', kind: 'assistant-message', id: 'message-1', source },
      },
    })

    await expect(proc.initializeAndStartThread()).rejects.toThrow('must be a codex turn checkpoint')
    expect(calls.some(c => c.method === 'thread/fork')).toBe(false)
  })

  test('rejects a fork response that reuses the source id without falling back', async () => {
    const source = { provider: 'codex' as const, sessionId: 'source-thread', cwd: '/repo' }
    const { proc, calls } = makeCodexProtocolHarness({
      launch: { kind: 'fork', source },
    }, async (method, params) => {
      if (method === 'initialize') return {}
      if (method === 'thread/fork') return { thread: { id: params.threadId, cwd: '/repo' } }
      throw new Error(`unexpected request ${method}`)
    })

    await expect(proc.initializeAndStartThread()).rejects.toThrow('returned source thread id')
    expect(calls.filter(c => c.method === 'thread/fork')).toHaveLength(1)
    expect(calls.some(c => c.method === 'thread/resume' || c.method === 'thread/start')).toBe(false)
    expect(proc.sessionId).toBeNull()
  })

  test('rejects a fork response without a new thread id', async () => {
    const source = { provider: 'codex' as const, sessionId: 'source-thread', cwd: '/repo' }
    const { proc, calls } = makeCodexProtocolHarness({
      launch: { kind: 'fork', source },
    }, async (method) => {
      if (method === 'initialize') return {}
      if (method === 'thread/fork') return { thread: { cwd: '/repo' } }
      throw new Error(`unexpected request ${method}`)
    })

    await expect(proc.initializeAndStartThread()).rejects.toThrow('thread/fork returned no thread.id')
    expect(calls.some(c => c.method === 'thread/resume' || c.method === 'thread/start')).toBe(false)
    expect(proc.sessionId).toBeNull()
  })

  test('rejects a launch response for a different cwd before exposing the thread id', async () => {
    const { proc } = makeCodexProtocolHarness({}, async (method) => {
      if (method === 'initialize') return {}
      if (method === 'thread/start') return { thread: { id: 'wrong-cwd-thread', cwd: '/other' } }
      throw new Error(`unexpected request ${method}`)
    })

    await expect(proc.initializeAndStartThread()).rejects.toThrow('returned cwd=/other, expected /repo')
    expect(proc.sessionId).toBeNull()
  })

  test('rejects a launch response without an authoritative rollout path', async () => {
    const { proc } = makeCodexProtocolHarness({}, async (method) => {
      if (method === 'initialize') return {}
      if (method === 'thread/start') {
        return { thread: { id: 'pathless-thread', cwd: '/repo', path: null } }
      }
      throw new Error(`unexpected request ${method}`)
    })

    await expect(proc.initializeAndStartThread()).rejects.toThrow('returned invalid thread.path=MISS')
    expect(proc.sessionId).toBeNull()
  })

  test('runs every Codex turn with the complete danger-full-access policy', async () => {
    const { proc, calls } = makeCodexProtocolHarness({}, async (method) => {
      if (method === 'turn/start') return { turn: { id: 'agent-turn' } }
      throw new Error(`unexpected request ${method}`)
    })
    proc.readyPromise = Promise.resolve()
    proc.sessionId = 'agent-thread'
    await proc.startTurn('work')
    expect(calls[0]).toMatchObject({
      method: 'turn/start',
      params: {
        sandboxPolicy: { type: 'dangerFullAccess' },
        runtimeWorkspaceRoots: ['/repo'],
      },
    })
  })

  test('rejects a resume response that routes to a different thread id', async () => {
    const source = { provider: 'codex' as const, sessionId: 'expected-thread', cwd: '/repo' }
    const { proc } = makeCodexProtocolHarness({
      launch: { kind: 'resume', source },
    }, async (method) => {
      if (method === 'initialize') return {}
      if (method === 'thread/resume') {
        return { thread: { id: 'wrong-thread', cwd: '/repo' } }
      }
      throw new Error(`unexpected request ${method}`)
    })

    await expect(proc.initializeAndStartThread()).rejects.toThrow(
      'thread/resume returned thread id wrong-thread, expected expected-thread',
    )
    expect(proc.sessionId).toBeNull()
  })

  test('turn/start response and notification share one canonical transition', async () => {
    const { proc, events } = makeCodexProtocolHarness({}, async (method) => {
      if (method === 'turn/start') return { turn: { id: 'turn-response' } }
      throw new Error(`unexpected request ${method}`)
    })
    proc.readyPromise = Promise.resolve()
    proc.sessionId = 'main-thread'
    proc.conversationResumable = false

    await proc.startTurn('hello')
    expect(proc.isConversationResumable()).toBe(false)
    expect(events.filter(([event]) => event === 'conversation_materialized')).toEqual([])
    proc.handleNotification('turn/started', {
      threadId: 'main-thread',
      turn: { id: 'turn-response' },
    })
    await Promise.resolve()

    expect(proc.currentTurnId).toBe('turn-response')
    expect(events.filter(([event]) => event === 'turn_started')).toEqual([
      ['turn_started', { turn_id: 'turn-response', thread_id: 'main-thread' }],
    ])
    expect(events.filter(([event]) => event === 'conversation_materialized')).toEqual([
      ['conversation_materialized', {
        session_id: 'main-thread',
        source: 'turn/started notification',
      }],
    ])
    expect(proc.isConversationResumable()).toBe(true)
  })

  test('malformed turn/started cannot mark a fresh conversation resumable', () => {
    const { proc, events } = makeCodexProtocolHarness()
    proc.sessionId = 'main-thread'
    proc.conversationResumable = false

    expect(() => proc.handleNotification('turn/started', {
      threadId: 'main-thread',
      turn: {},
    })).toThrow('returned no turn.id')

    expect(proc.isConversationResumable()).toBe(false)
    expect(events.filter(([event]) => event === 'conversation_materialized')).toEqual([])
  })

  test('turn lifecycle notifications without the exact main thread id fail closed', () => {
    const { proc, events } = makeCodexProtocolHarness()
    proc.sessionId = 'main-thread'
    proc.currentTurnId = 'turn-current'

    proc.handleNotification('turn/started', { turn: { id: 'turn-missing-thread' } })
    proc.handleNotification('turn/completed', {
      turn: { id: 'turn-current', status: 'completed' },
    })

    expect(proc.currentTurnId).toBe('turn-current')
    expect(events.filter(([event]) => event === 'turn_started' || event === 'result')).toEqual([])
  })

  test('turn/started without authoritative thread/read acknowledgement emits failure and stays unbound', async () => {
    const { proc, events } = makeCodexProtocolHarness()
    proc.sessionId = 'main-thread'
    proc.conversationRolloutPath = '/rollouts/rollout-main-thread.jsonl'
    proc.conversationResumable = false
    proc.verifyConversationMaterialized = async () => {
      throw new Error('rollout stat EACCES')
    }

    proc.handleNotification('turn/started', {
      threadId: 'main-thread',
      turn: { id: 'turn-1' },
    })
    await Promise.resolve()

    expect(proc.isConversationResumable()).toBe(false)
    expect(events.filter(([event]) => event === 'conversation_materialized')).toEqual([])
    expect(events.filter(([event]) => event === 'conversation_materialization_failed')).toEqual([
      ['conversation_materialization_failed', {
        session_id: 'main-thread',
        path: '/rollouts/rollout-main-thread.jsonl',
        source: 'turn/started notification',
        error: expect.any(Error),
      }],
    ])
  })

  test('materialization verification requires thread/read includeTurns and exact id cwd path', async () => {
    const { proc, calls } = makeCodexProtocolHarness({}, async (method, params) => {
      if (method === 'thread/read') {
        return {
          thread: {
            id: params.threadId,
            cwd: '/repo',
            path: '/rollouts/rollout-main-thread.jsonl',
            turns: [{ id: 'turn-1' }],
          },
        }
      }
      throw new Error(`unexpected request ${method}`)
    })
    delete proc.verifyConversationMaterialized
    proc.sessionId = 'main-thread'
    proc.conversationRolloutPath = '/rollouts/rollout-main-thread.jsonl'

    await expect(proc.verifyConversationMaterialized('turn/started notification')).resolves.toBeUndefined()
    expect(calls).toContainEqual({
      method: 'thread/read',
      params: { threadId: 'main-thread', includeTurns: true },
    })
  })

  test('materialization barrier drains a completion-triggered retry before settling', async () => {
    const { proc } = makeCodexProtocolHarness()
    proc.sessionId = 'main-thread'
    proc.conversationRolloutPath = '/rollouts/rollout-main-thread.jsonl'
    proc.conversationResumable = false
    let attempts = 0
    let releaseRetry: () => void = () => {}
    const retryGate = new Promise<void>(resolve => { releaseRetry = resolve })
    proc.verifyConversationMaterialized = async () => {
      attempts++
      if (attempts === 1) throw new Error('first verification raced persistence')
      await retryGate
    }

    proc.markConversationMaterialized('turn/started notification')
    proc.markConversationMaterialized('turn/completed notification')
    const barrier = proc.conversationMaterializationBarrier()
    expect(barrier).not.toBeNull()
    let settled = false
    void barrier!.then(() => { settled = true })
    for (let i = 0; i < 6; i++) await Promise.resolve()

    expect(attempts).toBe(2)
    expect(settled).toBe(false)
    releaseRetry()
    await expect(barrier!).resolves.toBeUndefined()
    expect(proc.isConversationResumable()).toBe(true)
  })

  test('does not revive a completed turn when its turn/start response arrives late', async () => {
    let resolveStart!: (value: any) => void
    const startResponse = new Promise<any>(resolve => { resolveStart = resolve })
    const { proc, events } = makeCodexProtocolHarness({}, async (method) => {
      if (method === 'turn/start') return startResponse
      throw new Error(`unexpected request ${method}`)
    })
    proc.readyPromise = Promise.resolve()
    proc.sessionId = 'main-thread'
    proc.lastCompletedTurnId = 'previous-turn'

    const pending = proc.startTurn('fast turn')
    await Promise.resolve()
    expect(proc.lastCompletedTurnId).toBeNull()
    proc.handleNotification('turn/started', {
      threadId: 'main-thread',
      turn: { id: 'fast-turn' },
    })
    proc.handleNotification('turn/completed', {
      threadId: 'main-thread',
      turn: { id: 'fast-turn', status: 'completed', durationMs: 1 },
    })
    resolveStart({ turn: { id: 'fast-turn' } })
    await pending

    expect(proc.currentTurnId).toBeNull()
    expect(proc.lastCompletedTurnId).toBe('fast-turn')
    expect(events.filter(([event]) => event === 'turn_started')).toHaveLength(1)
  })

  test('late turn/started for a finished id cannot capture the next turn owner', () => {
    const { proc } = makeCodexProtocolHarness()
    proc.sessionId = 'main-thread'
    proc.finishedTurnIds = new Set(['turn-old'])
    const nextAttempt = proc.beginTurnStart()

    proc.recordTurnStarted(
      { id: 'turn-old' },
      'main-thread',
      'late turn/started notification',
    )

    expect(nextAttempt.turnId).toBeNull()
    expect(() => proc.recordTurnStarted(
      { id: 'turn-new' },
      'main-thread',
      'turn/start response',
      nextAttempt,
    )).not.toThrow()
    expect(nextAttempt.turnId).toBe('turn-new')
  })

  test('late or duplicate turn/completed cannot clear a newer active turn or emit a second result', () => {
    const { proc, events } = makeCodexProtocolHarness()
    proc.sessionId = 'main-thread'
    proc.currentTurnId = 'turn-new'
    proc.lastCompletedTurnId = 'checkpoint-newer'
    proc.finishedTurnIds = new Set(['turn-finished'])

    proc.handleNotification('turn/completed', {
      threadId: 'main-thread',
      turn: { id: 'turn-finished', status: 'completed' },
    })
    proc.handleNotification('turn/completed', {
      threadId: 'main-thread',
      turn: { id: 'turn-old-first-terminal', status: 'completed' },
    })

    expect(proc.currentTurnId).toBe('turn-new')
    expect(proc.lastCompletedTurnId).toBe('checkpoint-newer')
    expect(events.filter(([event]) => event === 'result')).toEqual([])
    expect(proc.finishedTurnIds.has('turn-old-first-terminal')).toBe(true)
  })

  test('a duplicate completion for the current turn emits exactly one terminal result', () => {
    const { proc, events } = makeCodexProtocolHarness()
    proc.sessionId = 'main-thread'
    proc.currentTurnId = 'turn-1'
    proc.conversationResumable = true
    proc.finishedTurnIds = new Set()
    const notification = {
      threadId: 'main-thread',
      turn: { id: 'turn-1', status: 'completed' },
    }

    proc.handleNotification('turn/completed', notification)
    proc.handleNotification('turn/completed', notification)

    expect(events.filter(([event]) => event === 'result')).toHaveLength(1)
    expect(proc.currentTurnId).toBeNull()
  })

  test('ignores an old request timeout after its turn completed and the next turn started', async () => {
    let rejectFirst!: (error: Error) => void
    let resolveSecond!: (value: any) => void
    const firstResponse = new Promise<any>((_resolve, reject) => { rejectFirst = reject })
    const secondResponse = new Promise<any>(resolve => { resolveSecond = resolve })
    let requestIndex = 0
    const { proc, events } = makeCodexProtocolHarness({}, async (method) => {
      if (method !== 'turn/start') throw new Error(`unexpected request ${method}`)
      requestIndex += 1
      return requestIndex === 1 ? firstResponse : secondResponse
    })
    proc.readyPromise = Promise.resolve()
    proc.sessionId = 'main-thread'

    proc.sendUserText('first')
    await Promise.resolve()
    proc.handleNotification('turn/started', {
      threadId: 'main-thread',
      turn: { id: 'first-turn' },
    })
    proc.handleNotification('turn/completed', {
      threadId: 'main-thread',
      turn: { id: 'first-turn', status: 'completed', durationMs: 1 },
    })

    proc.sendUserText('second')
    await Promise.resolve()
    proc.handleNotification('turn/started', {
      threadId: 'main-thread',
      turn: { id: 'second-turn' },
    })

    rejectFirst(new Error('turn/start request timed out'))
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(proc.currentTurnId).toBe('second-turn')
    expect(proc.lastResult.is_error).toBe(false)
    expect(events.filter(([event]) => event === 'result')).toEqual([
      ['result', expect.objectContaining({ turn_id: 'first-turn', is_error: false })],
    ])

    resolveSecond({ turn: { id: 'second-turn' } })
    await Promise.resolve()
    await Promise.resolve()
    expect(proc.currentTurnId).toBe('second-turn')
    expect(events.filter(([event]) => event === 'turn_started')).toHaveLength(2)
  })

  test('still reports a turn/start rejection owned by the current generation', async () => {
    const { proc, events } = makeCodexProtocolHarness({}, async (method) => {
      if (method === 'turn/start') throw new Error('current request failed')
      throw new Error(`unexpected request ${method}`)
    })
    proc.readyPromise = Promise.resolve()
    proc.sessionId = 'main-thread'

    proc.sendUserText('will fail')
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(proc.currentTurnId).toBeNull()
    expect(events.filter(([event]) => event === 'result')).toEqual([
      ['result', expect.objectContaining({
        subtype: 'codex_turn_start_failed',
        is_error: true,
        error: 'current request failed',
      })],
    ])
  })

  test('records the canonical main-thread turn/completed id publicly', () => {
    const { proc, events } = makeCodexProtocolHarness()
    proc.sessionId = 'main-thread'
    proc.currentTurnId = 'turn-9'

    proc.handleNotification('turn/completed', {
      threadId: 'main-thread',
      turn: { id: 'turn-9', status: 'completed', durationMs: 25 },
    })

    expect(proc.lastCompletedTurnId).toBe('turn-9')
    expect(proc.currentTurnId).toBeNull()
    expect(events.filter(([event]) => event === 'result')).toEqual([
      ['result', expect.objectContaining({
        turn_id: 'turn-9',
        checkpoint: {
          provider: 'codex',
          kind: 'turn',
          id: 'turn-9',
          source: { provider: 'codex', sessionId: 'main-thread', cwd: '/repo' },
        },
      })],
    ])
  })

  test('failed or malformed terminal turns cannot reuse an earlier checkpoint', () => {
    for (const turn of [
      { id: 'failed-turn', status: 'failed', error: { type: 'model_error' } },
      { status: 'completed' },
    ]) {
      const { proc, events } = makeCodexProtocolHarness()
      proc.sessionId = 'main-thread'
      proc.lastCompletedTurnId = 'previous-turn'
      proc.handleNotification('turn/completed', { threadId: 'main-thread', turn })

      expect(proc.lastCompletedTurnId).toBeNull()
      expect(events.find(([event]) => event === 'result')?.[1].checkpoint).toBeNull()
    }
  })

  test('lists exact-cwd interactive conversations across every page without over-filtering their source', async () => {
    const { proc, calls, writes } = makeCodexProtocolHarness({}, async (method, params) => {
      if (method === 'initialize') return {}
      if (method === 'thread/list' && params.cursor === null) {
        return {
          data: [{ id: 'newer', cwd: '/repo', preview: 'new task', updatedAt: 1_777_000_000, status: { type: 'idle' } }],
          nextCursor: 'page-2',
        }
      }
      if (method === 'thread/list' && params.cursor === 'page-2') {
        return {
          data: [{ id: 'older', cwd: '/repo', preview: 'old task', updatedAt: 1_776_000_000, status: { type: 'systemError' } }],
          nextCursor: null,
        }
      }
      throw new Error(`unexpected request ${method}`)
    })

    await expect(proc.listConversations()).resolves.toEqual([
      { provider: 'codex', sessionId: 'newer', cwd: '/repo', preview: 'new task', ts: 1_777_000_000_000, status: 'idle' },
      { provider: 'codex', sessionId: 'older', cwd: '/repo', preview: 'old task', ts: 1_776_000_000_000, status: 'systemError' },
    ])
    expect(calls.filter(c => c.method === 'thread/list').map(c => c.params)).toEqual([
      {
        cursor: null,
        limit: 100,
        sortKey: 'updated_at',
        sortDirection: 'desc',
        cwd: '/repo',
      },
      {
        cursor: 'page-2',
        limit: 100,
        sortKey: 'updated_at',
        sortDirection: 'desc',
        cwd: '/repo',
      },
    ])
    expect(writes).toEqual([{ method: 'initialized' }])
    expect(calls.some(c => c.method === 'thread/start')).toBe(false)
  })

  test('excludes delegated Agent threads from the main rs history', async () => {
    resetAgentSessionRegistryForTest(['codex:delegated'])
    try {
      const { proc } = makeCodexProtocolHarness({}, async (method) => {
        if (method === 'initialize') return {}
        if (method === 'thread/list') return {
          data: [
            { id: 'delegated', cwd: '/repo', preview: 'child work', updatedAt: 2 },
            { id: 'main', cwd: '/repo', preview: 'main work', updatedAt: 1 },
          ],
          nextCursor: null,
        }
        throw new Error(`unexpected request ${method}`)
      })
      await expect(proc.listConversations()).resolves.toEqual([
        { provider: 'codex', sessionId: 'main', cwd: '/repo', preview: 'main work', ts: 1000 },
      ])
    } finally {
      resetAgentSessionRegistryForTest()
    }
  })

  test('surfaces thread/list transport and malformed-response failures', async () => {
    const failed = makeCodexProtocolHarness({}, async (method) => {
      if (method === 'initialize') return {}
      if (method === 'thread/list') throw new Error('list unavailable')
      throw new Error(`unexpected request ${method}`)
    }).proc
    await expect(failed.listConversations()).rejects.toThrow('list unavailable')

    const malformed = makeCodexProtocolHarness({}, async (method) => {
      if (method === 'initialize') return {}
      if (method === 'thread/list') return { nextCursor: null }
      throw new Error(`unexpected request ${method}`)
    }).proc
    await expect(malformed.listConversations()).rejects.toThrow('no data array')

    const wrongCwd = makeCodexProtocolHarness({}, async (method) => {
      if (method === 'initialize') return {}
      if (method === 'thread/list') {
        return { data: [{ id: 'wrong', cwd: '/other', preview: 'x', updatedAt: 1 }], nextCursor: null }
      }
      throw new Error(`unexpected request ${method}`)
    }).proc
    await expect(wrongCwd.listConversations()).rejects.toThrow('invalid thread summary')
  })

  test('resolves a legacy resume id through stable thread/read cwd metadata', async () => {
    const { proc, calls } = makeCodexProtocolHarness({}, async (method, params) => {
      if (method === 'initialize') return {}
      if (method === 'thread/read') return { thread: { id: params.threadId, cwd: '/repo' } }
      throw new Error(`unexpected request ${method}`)
    })
    await expect(proc.readConversationRef('legacy-thread')).resolves.toEqual({
      provider: 'codex', sessionId: 'legacy-thread', cwd: '/repo',
    })
    expect(calls.find(call => call.method === 'thread/read')?.params).toEqual({
      threadId: 'legacy-thread', includeTurns: false,
    })
  })
})

describe('codex rollout incremental reader', () => {
  test('authoritative rollout checks require the exact app-server path to be a readable file', () => {
    const root = mkdtempSync(join(tmpdir(), 'lodestar-rollout-authority-'))
    const file = join(root, 'rollout-thread-1.jsonl')
    const { proc } = makeCodexProtocolHarness()
    delete proc.assertConversationRolloutMaterialized
    proc.conversationRolloutPath = file

    try {
      expect(() => proc.assertConversationRolloutMaterialized('test notification')).toThrow(
        'rollout is not readable',
      )
      writeFileSync(file, '{}\n')
      expect(() => proc.assertConversationRolloutMaterialized('test notification')).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('reads only appended bytes and retains an incomplete JSON line', () => {
    const root = mkdtempSync(join(tmpdir(), 'lodestar-rollout-'))
    const file = join(root, 'rollout.jsonl')
    try {
      const proc = Object.create(CodexProcess.prototype) as any
      const seen: any[] = []
      proc.sessionId = 'thread-1'
      proc.rolloutFilePath = file
      proc.rolloutReadOffset = 0
      proc.rolloutLineRemainder = ''
      proc.rolloutDecoder = new StringDecoder('utf8')
      proc.emitRolloutImageGeneration = (payload: any) => { seen.push(payload) }

      const line = JSON.stringify({ payload: { type: 'image_generation_end', call_id: 'img-1' } })
      const split = Math.floor(line.length / 2)
      writeFileSync(file, line.slice(0, split))
      proc.flushRolloutImageGenerations()
      expect(seen).toHaveLength(0)
      expect(proc.rolloutReadOffset).toBe(split)

      appendFileSync(file, line.slice(split) + '\n')
      proc.flushRolloutImageGenerations()
      expect(seen).toEqual([{ type: 'image_generation_end', call_id: 'img-1' }])
      expect(proc.rolloutReadOffset).toBe(Buffer.byteLength(line + '\n'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('Codex upstream model reroute', () => {
  function rerouted(params: Record<string, unknown>) {
    const { proc, events } = makeCodexProtocolHarness()
    proc.sessionId = 'thread'
    proc.lastModel = 'gpt-6.3-astra'
    proc.handleNotification('model/rerouted', { threadId: 'thread', turnId: 'turn', reason: 'highRiskCyberActivity', ...params })
    // The session keeps its configured model, and account quota is booked under it.
    expect(proc.lastModel).toBe('gpt-6.3-astra')
    return events
  }

  test('another answering model is reported with both names and the native reason', () => {
    expect(rerouted({ fromModel: 'gpt-6.3-astra', toModel: 'gpt-5.2' })).toEqual([
      ['model_rerouted', { fromModel: 'gpt-6.3-astra', toModel: 'gpt-5.2', reason: 'highRiskCyberActivity' }],
    ])
  })

  // Native compares the names literally: a relay that answers with the dated snapshot name triggers it on every turn.
  test.each([
    ['a dated snapshot of the same model', { fromModel: 'gpt-6.3-astra', toModel: 'gpt-6.3-astra-2026-11-20' }],
    ['the alias of a dated model', { fromModel: 'gpt-6.3-astra-2026-11-20', toModel: 'GPT-6.3-astra' }],
    ['a subagent thread', { threadId: 'child', fromModel: 'gpt-6.3-astra', toModel: 'gpt-5.2' }],
    ['a notification without the answering model', { fromModel: 'gpt-6.3-astra' }],
  ])('%s is not reported', (_label, params) => {
    expect(rerouted(params)).toEqual([])
  })
})

describe('codex process compaction notifications', () => {
  test('detects explicit thread compaction notifications', () => {
    const notice = contextCompactionNoticeFromNotification('thread/compacted', {
      threadId: 'thread-1',
      turnId: 'turn-1',
    })

    expect(notice?.sourceMethod).toBe('thread/compacted')
    expect(notice?.threadId).toBe('thread-1')
    expect(notice?.turnId).toBe('turn-1')
  })

  test('detects Codex event messages persisted as context_compacted', () => {
    const notice = contextCompactionNoticeFromNotification('event_msg', {
      type: 'context_compacted',
    })

    expect(notice?.sourceMethod).toBe('event_msg')
    expect(notice?.sourceType).toBe('context_compacted')
    expect(notice?.phase).toBe('end')
  })

  test('detects raw compacted records with replacement history', () => {
    const notice = contextCompactionNoticeFromMessage({
      timestamp: '2026-06-03T16:03:16.331Z',
      type: 'compacted',
      payload: {
        message: '',
        replacement_history: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: '旧消息' }] },
        ],
      },
    })

    expect(notice?.sourceMethod).toBe('compacted')
    expect(notice?.sourceType).toBe('compacted')
    expect(notice?.phase).toBe('start')
    expect(notice?.timestamp).toBe('2026-06-03T16:03:16.331Z')
    expect(notice?.replacement_history).toHaveLength(1)
  })

  test('detects raw response compaction items', () => {
    const notice = contextCompactionNoticeFromNotification('rawResponseItem/completed', {
      item: {
        type: 'contextCompaction',
        id: 'item-1',
      },
      threadId: 'thread-2',
    })

    expect(notice?.sourceMethod).toBe('rawResponseItem/completed')
    expect(notice?.sourceType).toBe('contextCompaction')
    expect(notice?.phase).toBe('end')
    expect(notice?.itemId).toBe('item-1')
    expect(notice?.threadId).toBe('thread-2')
  })

  test('marks live app-server context compaction item start and completion', () => {
    const started = contextCompactionNoticeFromNotification('item/started', {
      item: {
        type: 'contextCompaction',
        id: 'compact-1',
      },
      threadId: 'thread-3',
      turnId: 'turn-3',
    })
    const completed = contextCompactionNoticeFromNotification('item/completed', {
      item: {
        type: 'contextCompaction',
        id: 'compact-1',
        replacementHistory: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: '旧消息' }] },
        ],
      },
      threadId: 'thread-3',
      turnId: 'turn-3',
    })

    expect(started?.phase).toBe('start')
    expect(started?.itemId).toBe('compact-1')
    expect(started?.threadId).toBe('thread-3')
    expect(completed?.phase).toBe('end')
    expect(completed?.itemId).toBe('compact-1')
    expect(completed?.replacementHistory).toHaveLength(1)
  })

  test('ignores unrelated notifications', () => {
    expect(contextCompactionNoticeFromNotification('thread/settings/updated', {
      threadSettings: { model: 'gpt-5' },
    })).toBeNull()
  })

  test('unmapped app-server notifications are logged without breaking message handling', () => {
    const proc = Object.create(CodexProcess.prototype) as any
    const raw: unknown[] = []
    const compacted: unknown[] = []
    proc.opts = { workDir: '/tmp' }
    proc.emit = (event: string, payload: unknown) => {
      if (event === 'raw') raw.push(payload)
      if (event === 'context_compacted') compacted.push(payload)
      return true
    }

    expect(() => proc.handleNotification('item/started', {
      item: { type: 'contextCompaction', id: 'compact-2' },
      threadId: 'thread-4',
      turnId: 'turn-4',
    })).not.toThrow()
    expect(() => proc.handleNotification('thread/status/changed', {
      threadId: 'thread-4',
      status: { type: 'idle' },
    })).not.toThrow()
    expect(() => proc.handleNotification('item/started', {
      item: { type: 'reasoning', id: 'rs-1', summary: [], content: [] },
      threadId: 'thread-4',
      turnId: 'turn-4',
    })).not.toThrow()
    // 已知 reasoning item 静默忽略(不 emit raw);thread/status/changed 已被
    // 子 agent 状态机消费(exec-cell 编排的终态信号),不再落 raw。
    expect(raw).toHaveLength(0)
    expect(compacted).toHaveLength(1)
  })

  test('retains the completed image prompt when the start event has no prompt', () => {
    const proc = Object.create(CodexProcess.prototype) as any
    const events: Array<[string, any]> = []
    proc.opts = { workDir: '/tmp' }
    proc.emittedImageGenerationIds = new Set()
    proc.emit = (event: string, payload: unknown) => {
      events.push([event, payload])
      return true
    }

    proc.handleNotification('item/started', {
      item: {
        type: 'imageGeneration',
        id: 'img-1',
        status: 'inProgress',
      },
      threadId: 'thread-5',
      turnId: 'turn-5',
    })
    proc.handleNotification('item/completed', {
      item: {
        type: 'imageGeneration',
        id: 'img-1',
        status: 'completed',
        revised_prompt: 'A cute cat curled up in a sunbeam.',
        saved_path: '/tmp/cat.png',
        result: 'ignored when saved_path exists',
      },
      threadId: 'thread-5',
      turnId: 'turn-5',
    })

    expect(events).toEqual([
      ['tool_use', {
        id: 'img-1',
        name: 'ImageGeneration',
        input: {
          status: 'inProgress',
          revisedPrompt: undefined,
        },
      }],
      ['tool_result', {
        tool_use_id: 'img-1',
        content: '/tmp/cat.png',
        is_error: false,
        input: { status: 'completed', revisedPrompt: 'A cute cat curled up in a sunbeam.' },
      }],
    ])
  })

  test('materializes inline base64 image generation results to a sendable file path', () => {
    const root = mkdtempSync(join(tmpdir(), 'lodestar-imggen-'))
    try {
      const output = imageGenerationOutput({
        call_id: 'ig-inline',
        result: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
      }, 'thread-inline', root)

      expect(output).toBe(join(root, 'thread-inline', 'ig-inline.png'))
      expect(readFileSync(output).subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('codex token usage helpers', () => {
  test('parses app-server token usage payloads for last and total snapshots', () => {
    expect(usageFromTokenUsagePayload({
      totalTokens: 1200,
      inputTokens: 900,
      outputTokens: 300,
      reasoningOutputTokens: 220,
      cachedInputTokens: 400,
    })).toEqual({
      total_tokens: 1200,
      input_tokens: 900,
      output_tokens: 300,
      reasoning_output_tokens: 220,
      cache_creation_input_tokens: undefined,
      cache_read_input_tokens: 400,
    })
  })

  test('computes turn aggregate from absolute thread totals', () => {
    const usage = diffUsageTotals(
      {
        total_tokens: 10_000,
        input_tokens: 7_000,
        output_tokens: 3_000,
        reasoning_output_tokens: 1_200,
        cache_read_input_tokens: 2_800,
      },
      {
        total_tokens: 4_000,
        input_tokens: 3_100,
        output_tokens: 900,
        reasoning_output_tokens: 500,
        cache_read_input_tokens: 1_200,
      },
    )

    expect(usage).toEqual({
      total_tokens: 6000,
      input_tokens: 3900,
      output_tokens: 2100,
      reasoning_output_tokens: 700,
      cache_creation_input_tokens: undefined,
      cache_read_input_tokens: 1600,
    })
    expect(effectiveTurnTokens(usage, 'codex')).toBe(4400)
    expect(effectiveTurnTokens({ total_tokens: 6000, cache_read_input_tokens: 1600 }, 'codex')).toBe(4400)
    expect(effectiveTurnTokens({ total_tokens: 1234 })).toBe(1234)
    expect(effectiveTurnTokens(null)).toBeNull()
  })

  test('counts cache writes in fresh input once across the four native formats', () => {
    const codex = usageFromTokenUsagePayload({
      inputTokens: 1000, inputTokensDetails: { cachedTokens: 800, cacheWriteTokens: 150 },
      outputTokens: 30, reasoningOutputTokens: 20,
    })
    expect(codex?.cache_creation_input_tokens).toBe(150)
    expect(effectiveTurnTokens(codex, 'codex')).toBe(230)
    for (const provider of ['claude', 'dsh', 'agy'] as const) {
      expect(effectiveTurnTokens({ input_tokens: 50, cache_read_input_tokens: 800, cache_creation_input_tokens: 150,
        output_tokens: 30, reasoning_output_tokens: 20 }, provider)).toBe(230)
    }
  })

  test('clamps negative deltas and treats missing totals as unknown', () => {
    expect(diffUsageTotals(
      { input_tokens: 100, output_tokens: 20 },
      { input_tokens: 120, output_tokens: 10 },
    )).toEqual({
      total_tokens: undefined,
      input_tokens: 0,
      output_tokens: 10,
      reasoning_output_tokens: undefined,
      cache_creation_input_tokens: undefined,
      cache_read_input_tokens: undefined,
    })
    expect(diffUsageTotals(null, null)).toBeNull()
  })
})

describe('codex collab agent translation (ultra multi-agent)', () => {
  function makeProc(): { proc: any; events: Array<[string, any]> } {
    const proc = Object.create(CodexProcess.prototype) as any
    const events: Array<[string, any]> = []
    proc.opts = { workDir: '/tmp' }
    proc.collabAgentNames = new Map()
    proc.collabAgentTitles = new Map()
    proc.collabAgentSettled = new Set()
    proc.collabAgentWasActive = new Set()
    proc.collabAgentSummaries = new Map()
    proc.emit = (event: string, payload: unknown) => {
      events.push([event, payload])
      return true
    }
    return { proc, events }
  }

  test('subAgentActivity started → bg_task_started + promoted; completed terminal via collabAgentToolCall → bg_task_settled', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('item/started', {
      item: {
        type: 'subAgentActivity',
        id: 'call_1',
        kind: 'started',
        agentThreadId: 'agent-thread-1',
        agentPath: '/root/order_schema/official_history_orders',
      },
      threadId: 'main-thread',
      turnId: 'turn-1',
    })

    const bgEvents = events.filter(([e]) => e.startsWith('bg_task'))
    expect(bgEvents).toEqual([
      ['bg_task_started', {
        task_id: 'agent-thread-1',
        task_type: 'local_agent',
        description: 'official_history_orders',
        prompt: undefined,
      }],
      ['bg_task_updated', {
        task_id: 'agent-thread-1',
        patch: { is_backgrounded: true },
      }],
    ])

    // wait 调用携带 agentsStates:running → updated;completed(message)→ settled。
    proc.handleNotification('item/completed', {
      item: {
        type: 'collabAgentToolCall',
        id: 'call_2',
        tool: 'wait',
        status: 'completed',
        agentsStates: {
          'agent-thread-1': { status: 'completed', message: '调查结论:可以改' },
        },
      },
      threadId: 'main-thread',
      turnId: 'turn-1',
    })

    const settled = events.filter(([e]) => e === 'bg_task_settled')
    expect(settled).toEqual([['bg_task_settled', {
      task_id: 'agent-thread-1',
      status: 'completed',
      summary: '调查结论:可以改',
    }]])

    // 同 agent 的后续 wait item 重复携带终态 → 不重复结算、不翻活。
    proc.handleNotification('item/completed', {
      item: {
        type: 'collabAgentToolCall',
        id: 'call_3',
        tool: 'wait',
        status: 'completed',
        agentsStates: {
          'agent-thread-1': { status: 'completed', message: '调查结论:可以改' },
        },
      },
      threadId: 'main-thread',
      turnId: 'turn-1',
    })
    expect(events.filter(([e]) => e === 'bg_task_settled')).toHaveLength(1)
  })

  test('spawnAgent emits one Agent tool panel (started) and closes it once (completed)', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('item/started', {
      item: {
        type: 'collabAgentToolCall',
        id: 'spawn-1',
        tool: 'spawnAgent',
        status: 'inProgress',
        prompt: '调查 history_orders 接口',
        model: 'gpt-6-mini',
        receiverThreadIds: ['agent-thread-2'],
        agentsStates: { 'agent-thread-2': { status: 'running', message: null } },
      },
      threadId: 'main-thread',
      turnId: 'turn-2',
    })

    // spawn started:一个 Agent tool_use + bg_task_started/promoted(先于 subAgentActivity)
    const toolUses = events.filter(([e]) => e === 'tool_use')
    expect(toolUses).toHaveLength(1)
    expect(toolUses[0][1].name).toBe('Agent')
    expect(toolUses[0][1].input.description).toBe('派生 1 个子 agent')
    // 行标题是子 Agent 的任务(prompt 首行),不是 agentPath 代号,也不被后续步骤覆盖。
    const bgStarted = events.filter(([e]) => e === 'bg_task_started')
    expect(bgStarted.at(-1)?.[1]).toMatchObject({
      task_id: 'agent-thread-2', description: '调查 history_orders 接口', prompt: '调查 history_orders 接口', model: 'gpt-6-mini',
    })
    proc.handleNotification('item/started', {
      item: {
        type: 'subAgentActivity',
        id: 'activity-2',
        kind: 'started',
        agentThreadId: 'agent-thread-2',
        agentPath: '/root/investigate',
      },
      threadId: 'main-thread',
      turnId: 'turn-2',
    })
    expect(events.filter(([e]) => e === 'bg_task_started').at(-1)?.[1].description).toBe('调查 history_orders 接口')

    proc.handleNotification('item/completed', {
      item: {
        type: 'collabAgentToolCall',
        id: 'spawn-1',
        tool: 'spawnAgent',
        status: 'completed',
        receiverThreadIds: ['agent-thread-2'],
        agentsStates: { 'agent-thread-2': { status: 'running', message: null } },
      },
      threadId: 'main-thread',
      turnId: 'turn-2',
    })

    // completed 不再补 tool_use,只补 tool_result 关面板。
    expect(events.filter(([e]) => e === 'tool_use')).toHaveLength(1)
    const results = events.filter(([e]) => e === 'tool_result')
    expect(results).toHaveLength(1)
    expect(results[0][1].tool_use_id).toBe('spawn-1')
    expect(results[0][1].content).toContain('agent-thread-2: running')
  })

  test('child model settings work on either side of the task start and never change the main thread', () => {
    const { proc, events } = makeProc()
    proc.sessionId = 'main'
    proc.lastModel = 'main-model'
    proc.lastEffort = 'ultra'
    proc.handleNotification('thread/started', { thread: { id: 'child', parentThreadId: 'main', model: 'initial', reasoningEffort: 'low' } })
    expect(proc.sessionId).toBe('main')
    expect(events).toHaveLength(0)
    proc.handleNotification('item/started', { threadId: 'main',
      item: { type: 'subAgentActivity', id: 'first', kind: 'started', agentThreadId: 'child', agentPath: '/root/review' },
    })
    expect(events[0][1]).toMatchObject({ task_id: 'child', model: 'initial', effort: 'low' })
    proc.handleNotification('thread/settings/updated', { threadId: 'child', threadSettings: { model: 'chosen', effort: 'high' } })
    proc.handleNotification('model/rerouted', { threadId: 'child', fromModel: 'chosen', toModel: 'actual' })
    proc.handleNotification('item/completed', { threadId: 'main',
      item: { type: 'collabAgentToolCall', id: 'launch', tool: 'spawnAgent', model: 'requested', reasoningEffort: 'medium',
        receiverThreadIds: ['child'], agentsStates: {}, status: 'completed' },
    })
    expect(events.filter(([name, event]) => name === 'bg_task_updated' && (event.patch.model || event.patch.effort))).toEqual([
      ['bg_task_updated', { task_id: 'child', patch: { model: 'chosen', effort: 'high' } }],
      ['bg_task_updated', { task_id: 'child', patch: { model: 'actual' } }],
    ])
    expect(proc.lastModel).toBe('main-model')
    expect(proc.lastEffort).toBe('ultra')
  })

  test('child effort updates independently of the model, ignoring empty fields and stale creation replays', () => {
    const { proc, events } = makeProc()
    proc.sessionId = 'main'
    proc.lastEffort = 'max'
    const activity = { threadId: 'main', item: {
      type: 'subAgentActivity', id: 'a', kind: 'started', agentThreadId: 'child', agentPath: '/root/check',
      model: 'created', reasoningEffort: 'high',
    } }
    proc.handleNotification('item/started', { threadId: 'main', item: {
      type: 'collabAgentToolCall', id: 'c', tool: 'spawnAgent', reasoningEffort: 'low',
      receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } },
    } })
    expect(events.find(([e]) => e === 'bg_task_started')?.[1]).toMatchObject({ task_id: 'child', effort: 'low' })
    proc.handleNotification('model/rerouted', { threadId: 'child', toModel: 'actual' })
    proc.handleNotification('item/started', activity)
    for (const effort of ['xhigh', null, ' ', 1, 'xhigh']) {
      proc.handleNotification('thread/settings/updated', { threadId: 'child', threadSettings: { effort } })
    }
    proc.handleNotification('item/completed', activity)
    expect(events.filter(([e, p]) => e === 'bg_task_updated' && (p.patch.model || p.patch.effort)).map(([, p]) => p.patch))
      .toEqual([{ model: 'actual' }, { effort: 'high' }, { effort: 'xhigh' }])
    proc.handleNotification('item/started', { threadId: 'main', item: {
      ...activity.item, id: 'b', agentThreadId: 'another', reasoningEffort: null,
    } })
    expect(events.filter(([e]) => e === 'bg_task_started').at(-1)?.[1].effort).toBeUndefined()
    expect(proc.lastEffort).toBe('max')
  })

  test('idle child settings apply only on the next run, including model reroutes', () => {
    const { proc, events } = makeProc()
    proc.sessionId = 'main'
    const status = (type: string) => proc.handleNotification('thread/status/changed', { threadId: 'child', status: { type } })
    proc.handleNotification('item/started', { threadId: 'main', item: {
      type: 'subAgentActivity', id: 'spawn', kind: 'started', agentThreadId: 'child',
      agentPath: '/root/review', model: 'original', reasoningEffort: 'low',
    } })
    status('active')
    status('idle')
    const settled = events.length
    proc.handleNotification('thread/settings/updated', { threadId: 'child', threadSettings: { model: 'next', effort: 'high' } })
    proc.handleNotification('model/rerouted', { threadId: 'child', toModel: 'rerouted' })
    expect(events).toHaveLength(settled)
    status('active')
    expect(events.filter(([event]) => event === 'bg_task_started').map(([, run]) => [run.model, run.effort]))
      .toEqual([['original', 'low'], ['rerouted', 'high']])
    proc.handleNotification('thread/settings/updated', { threadId: 'child', threadSettings: { effort: 'medium' } })
    expect(events.at(-1)).toEqual(['bg_task_updated', { task_id: 'child', patch: { effort: 'medium' } }])
  })

  test('Code Mode joins the resolved creation model and the exact spawn call, then separates follow-up runs', () => {
    const { proc, events } = makeProc()
    proc.sessionId = 'main'
    const parent = { threadId: 'main', turnId: 'turn' }
    const call = (id: string, name: string, message: string) => proc.handleNotification('rawResponseItem/completed', {
      ...parent, item: { type: 'function_call', namespace: 'collaboration', name, call_id: id, arguments: JSON.stringify({ message }) },
    })
    const activity = (id: string, kind: string, model: string | null) => ({
      ...parent, item: { type: 'subAgentActivity', id, kind, agentThreadId: 'child', agentPath: '/root/review',
        model, reasoningEffort: kind === 'started' ? 'medium' : null },
    })
    const status = (type: string) => proc.handleNotification('thread/status/changed', { threadId: 'child', status: { type } })
    const reply = (text: string) => proc.handleNotification('item/completed', {
      threadId: 'child', item: { type: 'agentMessage', id: 'msg', phase: 'commentary', text },
    })
    call('spawn', 'spawn_agent', '原始任务\n细节')
    expect(events).toHaveLength(0)
    proc.handleNotification('item/started', activity('spawn', 'started', 'resolved'))
    expect(events[0]).toEqual(['bg_task_started', {
      task_id: 'child', task_type: 'local_agent', description: '原始任务', model: 'resolved', effort: 'medium', prompt: '原始任务\n细节',
    }])
    proc.handleNotification('model/rerouted', { threadId: 'child', toModel: 'rerouted' })
    proc.handleNotification('item/completed', activity('spawn', 'started', 'resolved'))
    status('active')
    reply('任务：简述不能替换正文\n正在检查')
    expect(events.filter(([e, p]) => e === 'bg_task_updated' && (p.patch.prompt || p.patch.model))).toEqual([
      ['bg_task_updated', { task_id: 'child', patch: { model: 'rerouted' } }],
    ])
    expect(events.at(-1)).toEqual(['bg_task_progress', { task_id: 'child', summary: '正在检查' }])
    status('idle')
    call('follow', 'followup_task', '复查任务')
    proc.handleNotification('item/started', activity('follow', 'interacted', null))
    expect(events.at(-1)?.[0]).toBe('bg_task_settled')
    status('active')
    expect(events.filter(([name]) => name === 'bg_task_started').at(-1)?.[1]).toMatchObject({
      prompt: '复查任务', description: '复查任务', model: 'rerouted', effort: 'medium',
    })
    status('idle')
    expect(events.at(-1)?.[1].summary).toBeUndefined()
    status('active')
    reply('任务：再次复查')
    expect(events.at(-1)).toEqual(['bg_task_updated', { task_id: 'child', patch: { prompt: '再次复查', title: '再次复查' } }])
    status('idle')
    expect(events.at(-1)?.[1].summary).toBeUndefined()
  })

  test('raw responses stay private and only matching collaboration calls supply assignment text', () => {
    const { proc, events } = makeProc()
    proc.sessionId = 'main'
    const parent = { threadId: 'main', turnId: 'turn' }
    const call = { type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', call_id: 'spawn',
      arguments: JSON.stringify({ message: 'unrelated task' }) }
    for (const params of [
      { ...parent, item: { type: 'message', role: 'developer', text: 'private instructions' } },
      { ...parent, item: { ...call, namespace: 'other' } },
      { ...parent, item: { ...call, name: 'send_message' } },
      { ...parent, item: { ...call, call_id: 'other' } },
      { ...parent, item: call, turnId: 'other-turn' },
      { ...parent, item: call, threadId: 'other-parent' },
      { ...parent, item: { ...call, arguments: JSON.stringify({ message: ' gAAAAABciphertext' }) } },
    ]) proc.handleNotification('rawResponseItem/completed', params)
    proc.handleNotification('rawResponse/completed', { ...parent, usageMetadata: 'private' })
    expect(events).toHaveLength(0)
    proc.handleNotification('item/completed', { ...parent,
      item: { type: 'subAgentActivity', id: 'spawn', kind: 'started', agentThreadId: 'child', agentPath: '/root/check' },
    })
    expect(events[0][1].prompt).toBeUndefined()
    expect(events[0][1].model).toBeUndefined()
    for (const [phase, text] of [['commentary', '任务：检查接口\r\n已读取'], ['commentary', '任务：非首条'], ['final_answer', '最终结果']]) {
      proc.handleNotification('item/completed', { threadId: 'child', item: { type: 'agentMessage', id: 'msg', phase, text } })
    }
    expect(events.filter(([name, p]) => name === 'bg_task_updated' && p.patch.prompt)).toEqual([
      ['bg_task_updated', { task_id: 'child', patch: { title: '检查接口', prompt: '检查接口' } }],
    ])
    expect(events.filter(([name]) => name === 'bg_task_progress').map(([, p]) => p.summary)).toEqual([
      '已读取', '任务：非首条', '最终结果',
    ])
  })

  test('a later spawn prompt upgrades the agentPath row title to the real task', () => {
    const { proc, events } = makeProc()
    // subAgentActivity arrives first and names the row by agentPath.
    proc.handleNotification('item/started', {
      item: { type: 'subAgentActivity', id: 'a1', kind: 'started',
        agentThreadId: 'agent-thread-title', agentPath: '/root/sleep_agent' },
      threadId: 'main-thread', turnId: 'turn-title',
    })
    expect(events.filter(([e]) => e === 'bg_task_started').at(-1)?.[1].description).toBe('sleep_agent')
    // The spawn tool call carries the real task prompt; the row must switch to it.
    proc.handleNotification('item/started', {
      item: { type: 'collabAgentToolCall', id: 'spawn-title', tool: 'spawnAgent', status: 'inProgress',
        prompt: '执行 240 秒 sleep 后汇报', agentsStates: { 'agent-thread-title': { status: 'running', message: null } } },
      threadId: 'main-thread', turnId: 'turn-title',
    })
    expect(events.filter(([e]) => e === 'bg_task_started').at(-1)?.[1]).toMatchObject({
      task_id: 'agent-thread-title', description: '执行 240 秒 sleep 后汇报', prompt: '执行 240 秒 sleep 后汇报',
    })
    // A later activity update must not put the codename back.
    proc.handleNotification('item/started', {
      item: { type: 'subAgentActivity', id: 'a2', kind: 'started',
        agentThreadId: 'agent-thread-title', agentPath: '/root/sleep_agent' },
      threadId: 'main-thread', turnId: 'turn-title',
    })
    expect(events.filter(([e]) => e === 'bg_task_started').at(-1)?.[1].description).toBe('执行 240 秒 sleep 后汇报')
  })

  test('pure orchestration calls (wait/sendInput/closeAgent) emit no tool panels', () => {
    const { proc, events } = makeProc()
    for (const tool of ['wait', 'sendInput', 'resumeAgent', 'closeAgent']) {
      proc.handleNotification('item/started', {
        item: { type: 'collabAgentToolCall', id: `x-${tool}`, tool, status: 'inProgress', agentsStates: {} },
        threadId: 'main-thread', turnId: 'turn-3',
      })
      proc.handleNotification('item/completed', {
        item: { type: 'collabAgentToolCall', id: `x-${tool}`, tool, status: 'completed', agentsStates: {} },
        threadId: 'main-thread', turnId: 'turn-3',
      })
    }
    expect(events.filter(([e]) => e === 'tool_use' || e === 'tool_result')).toHaveLength(0)
  })

  test('errored agent settles as failed; unknown orchestration items stay out of UNHANDLED noise', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('item/started', {
      item: {
        type: 'subAgentActivity',
        id: 'call_9',
        kind: 'started',
        agentThreadId: 'agent-thread-3',
        agentPath: '/root/fix_bug',
      },
      threadId: 'main-thread', turnId: 'turn-4',
    })
    proc.handleNotification('item/completed', {
      item: {
        type: 'collabAgentToolCall',
        id: 'call_10',
        tool: 'wait',
        status: 'completed',
        agentsStates: { 'agent-thread-3': { status: 'errored', message: 'context window exceeded' } },
      },
      threadId: 'main-thread', turnId: 'turn-4',
    })

    const settled = events.filter(([e]) => e === 'bg_task_settled')
    expect(settled).toEqual([['bg_task_settled', {
      task_id: 'agent-thread-3',
      status: 'failed',
      summary: 'context window exceeded',
    }]])
    expect(events.filter(([e]) => e === 'raw')).toHaveLength(0)
  })
})

describe('codex collab followup reactivation', () => {
  test('settled agent re-runs via followup: revive then settle again', () => {
    const proc = Object.create(CodexProcess.prototype) as any
    const events: Array<[string, any]> = []
    proc.opts = { workDir: '/tmp' }
    proc.collabAgentNames = new Map()
    proc.collabAgentTitles = new Map()
    proc.collabAgentSettled = new Set()
    proc.collabAgentSummaries = new Map()
    proc.emit = (event: string, payload: unknown) => {
      events.push([event, payload])
      return true
    }

    const startedItem = {
      type: 'subAgentActivity',
      id: 'call_a',
      kind: 'started',
      agentThreadId: 'agent-r',
      agentPath: '/root/final_review',
    }
    proc.handleNotification('item/started', { item: startedItem, threadId: 'm', turnId: 't' })
    proc.handleNotification('item/completed', {
      item: {
        type: 'collabAgentToolCall',
        id: 'w1',
        tool: 'wait',
        status: 'completed',
        agentsStates: { 'agent-r': { status: 'completed', message: '初审完成' } },
      },
      threadId: 'm', turnId: 't',
    })
    expect(events.filter(([e]) => e === 'bg_task_settled')).toHaveLength(1)

    // followup_task:agent 重新 running → 补 started+promote 让沉降后已清空的
    // entry 重新入池,running patch 翻活墓碑。
    proc.handleNotification('item/completed', {
      item: {
        type: 'collabAgentToolCall',
        id: 'w2',
        tool: 'sendInput',
        status: 'completed',
        agentsStates: { 'agent-r': { status: 'running', message: null } },
      },
      threadId: 'm', turnId: 't',
    })
    const tail = events.filter(([e]) => e.startsWith('bg_task')).slice(-3)
    expect(tail.map(([e]) => e)).toEqual(['bg_task_started', 'bg_task_updated', 'bg_task_updated'])
    expect(tail[0][1].description).toBe('final_review')
    expect(tail[2][1].patch).toEqual({ status: 'running' })

    // 第二次完成 → 重新结算,summary 换新。
    proc.handleNotification('item/completed', {
      item: {
        type: 'collabAgentToolCall',
        id: 'w3',
        tool: 'wait',
        status: 'completed',
        agentsStates: { 'agent-r': { status: 'completed', message: '复审完成' } },
      },
      threadId: 'm', turnId: 't',
    })
    const settled = events.filter(([e]) => e === 'bg_task_settled')
    expect(settled).toHaveLength(2)
    expect(settled[1][1].summary).toBe('复审完成')
  })
})

describe('codex collab closeAgent and terminal-first edge cases', () => {
  function makeProc(): { proc: any; events: Array<[string, any]> } {
    const proc = Object.create(CodexProcess.prototype) as any
    const events: Array<[string, any]> = []
    proc.opts = { workDir: '/tmp' }
    proc.collabAgentNames = new Map()
    proc.collabAgentTitles = new Map()
    proc.collabAgentSettled = new Set()
    proc.collabAgentSummaries = new Map()
    proc.emit = (event: string, payload: unknown) => {
      events.push([event, payload])
      return true
    }
    return { proc, events }
  }

  test('closeAgent settles receivers as stopped even when snapshot says running', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('item/started', {
      item: {
        type: 'subAgentActivity', id: 'sa1', kind: 'started',
        agentThreadId: 'ag-1', agentPath: '/root/worker',
      },
      threadId: 'm', turnId: 't',
    })
    proc.handleNotification('item/completed', {
      item: {
        type: 'collabAgentToolCall', id: 'c1', tool: 'closeAgent', status: 'completed',
        receiverThreadIds: ['ag-1'],
        agentsStates: { 'ag-1': { status: 'running', message: null } },
      },
      threadId: 'm', turnId: 't',
    })
    const settled = events.filter(([e]) => e === 'bg_task_settled')
    expect(settled).toEqual([['bg_task_settled', { task_id: 'ag-1', status: 'stopped' }]])
  })

  test('terminal-first agent: started+promoted+settled in one item, no running patch after settle', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('item/completed', {
      item: {
        type: 'collabAgentToolCall', id: 'w9', tool: 'wait', status: 'completed',
        receiverThreadIds: ['ag-fast'],
        agentsStates: { 'ag-fast': { status: 'completed', message: '秒完' } },
      },
      threadId: 'm', turnId: 't',
    })
    const kinds = events.filter(([e]) => e.startsWith('bg_task')).map(([e]) => e)
    expect(kinds).toEqual(['bg_task_started', 'bg_task_updated', 'bg_task_settled'])
  })

  test('spawn-first uses placeholder name; subAgentActivity later patches real name', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('item/started', {
      item: {
        type: 'collabAgentToolCall', id: 'sp1', tool: 'spawnAgent', status: 'inProgress',
        receiverThreadIds: ['ag-2'], prompt: 'gAAAAABciphertext',
        agentsStates: { 'ag-2': { status: 'running', message: null } },
      },
      threadId: 'm', turnId: 't',
    })
    const firstStarted = events.find(([e]) => e === 'bg_task_started')!
    expect(firstStarted[1].description).toBe('子 agent')
    expect(firstStarted[1].prompt).toBe('(继承主线程历史的密文任务书)')

    proc.handleNotification('item/started', {
      item: {
        type: 'subAgentActivity', id: 'sa2', kind: 'started',
        agentThreadId: 'ag-2', agentPath: '/root/etl/orders',
      },
      threadId: 'm', turnId: 't',
    })
    const starteds = events.filter(([e]) => e === 'bg_task_started')
    expect(starteds).toHaveLength(2)
    expect(starteds[1][1].description).toBe('orders')
  })
})

describe('codex subagent item filtering (main-card cleanliness)', () => {
  function makeProc(): { proc: any; events: Array<[string, any]> } {
    const proc = Object.create(CodexProcess.prototype) as any
    const events: Array<[string, any]> = []
    proc.opts = { workDir: '/tmp' }
    proc.collabAgentNames = new Map()
    proc.collabAgentTitles = new Map()
    proc.collabAgentSettled = new Set()
    proc.collabAgentSummaries = new Map()
    proc.sessionId = 'main-thread'
    proc.emit = (event: string, payload: unknown) => {
      events.push([event, payload])
      return true
    }
    return { proc, events }
  }

  test('subagent-thread commandExecution becomes subagent_step, not tool_use', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('item/started', {
      item: { type: 'commandExecution', id: 'exec-1', command: 'pytest -q', cwd: '/tmp' },
      threadId: 'sub-thread-1',
      turnId: 'turn-1',
    })
    proc.handleNotification('item/completed', {
      item: { type: 'commandExecution', id: 'exec-1', command: 'pytest -q', aggregatedOutput: '3 passed', exitCode: 0 },
      threadId: 'sub-thread-1',
      turnId: 'turn-1',
    })
    expect(events.filter(([e]) => e === 'tool_use')).toHaveLength(0)
    const steps = events.filter(([e]) => e === 'subagent_step')
    expect(steps).toHaveLength(2)
    expect(steps[0][1]).toMatchObject({ thread_id: 'sub-thread-1', tool: 'Bash', phase: 'started' })
    expect(steps[1][1]).toMatchObject({
      thread_id: 'sub-thread-1', tool: 'Bash', phase: 'completed', brief: '→ 3 passed',
    })
  })

  test('subagent file reads expose paths and receipts only, even on failure and mixed command pipelines', () => {
    const secret = 'PRIVATE_FILE_SENTINEL'
    for (const [item, selection, failed] of [
      [{ type: 'commandExecution', command: 'cat source.ts | sort', commandActions: [
        { type: 'read', path: 'source.ts' }, { type: 'unknown', command: 'sort' },
      ], aggregatedOutput: secret, exitCode: 0 }, 'source.ts', false],
      [{ type: 'dynamicToolCall', namespace: 'files', tool: 'read_file',
        arguments: { path: 'notes.txt', offset: 1, limit: 2, extra: secret },
        contentItems: [{ type: 'inputText', text: secret }], success: false }, 'notes.txt · offset 1 · limit 2', true],
      [{ type: 'mcpToolCall', server: 'filesystem', tool: 'read_text_file',
        arguments: { path: 'README.md' }, error: { message: secret } }, 'README.md', true],
    ] as const) {
      const { proc, events } = makeProc()
      for (const phase of ['started', 'completed']) {
        proc.handleNotification('item/' + phase, { item: { ...item, id: 'read' }, threadId: 'child' })
      }
      expect(events.map(([, e]) => e.brief)).toEqual([selection, failed ? '→ ❌ 读取失败' : '→ 已读取'])
      expect(JSON.stringify(events)).not.toContain(secret)
    }
  })

  test('subagent read detection survives a missing action list on completion and stays scoped to its thread', () => {
    const { proc, events } = makeProc()
    const item = { id: 'same-id', type: 'commandExecution' }
    proc.handleNotification('item/started', { threadId: 'reader', item: {
      ...item, command: 'cat test.ts', commandActions: [{ type: 'read', path: 'test.ts' }],
    } })
    proc.handleNotification('item/completed', { threadId: 'builder', item: { ...item, aggregatedOutput: 'build OK', exitCode: 0 } })
    proc.handleNotification('item/completed', { threadId: 'reader', item: { ...item, aggregatedOutput: 'sensitive text', exitCode: 1 } })
    expect(events.map(([, e]) => e.brief)).toEqual(['test.ts', '→ build OK', '→ ❌ 读取失败'])
    expect(JSON.stringify(events)).not.toContain('sensitive text')
    expect(proc.subagentReadItems.size).toBe(0)
  })

  test('subagent Bash step brief unwraps PowerShell-wrapped desc command', () => {
    // Windows 上 Codex 把命令包进 powershell.exe 调用,子 agent 后台卡 steps
    // 的 brief 也要显示中文说明,不显示 powershell.exe 路径。
    const { proc, events } = makeProc()
    proc.handleNotification('item/started', {
      item: {
        type: 'commandExecution', id: 'exec-ps', cwd: 'C:\\repo',
        command: `'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' -Command '# desc: 查看模板目录状态\nGet-ChildItem "C:\\repo\\templates" -Recurse'`,
      },
      threadId: 'sub-thread-1',
      turnId: 'turn-1',
    })
    const steps = events.filter(([e]) => e === 'subagent_step')
    expect(steps).toHaveLength(1)
    expect((steps[0][1] as any).brief).toBe('查看模板目录状态')
  })

  test('subagent agentMessage does not leak into main assistant stream', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('item/completed', {
      item: { type: 'agentMessage', id: 'msg-sub', text: '子 agent 阶段性输出' },
      threadId: 'sub-thread-1',
      turnId: 'turn-1',
    })
    expect(events.filter(([e]) => e === 'assistant_block_stop')).toHaveLength(0)
    // 主线程的 agentMessage 不受影响
    proc.handleNotification('item/completed', {
      item: { type: 'agentMessage', id: 'msg-main', text: '主线程正文' },
      threadId: 'main-thread',
      turnId: 'turn-1',
    })
    expect(events.filter(([e]) => e === 'assistant_block_stop')).toHaveLength(1)
  })

  test('main-thread commandExecution still emits tool_use (unchanged behavior)', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('item/started', {
      item: { type: 'commandExecution', id: 'exec-2', command: 'ls', cwd: '/tmp' },
      threadId: 'main-thread',
      turnId: 'turn-1',
    })
    expect(events.filter(([e]) => e === 'tool_use')).toHaveLength(1)
  })
})

describe('codex subagent step filtering', () => {
  test('reasoning items produce no subagent_step (step budget reserved for tools)', () => {
    const proc = Object.create(CodexProcess.prototype) as any
    const events: Array<[string, any]> = []
    proc.opts = { workDir: '/tmp' }
    proc.collabAgentNames = new Map()
    proc.collabAgentTitles = new Map()
    proc.collabAgentSettled = new Set()
    proc.collabAgentSummaries = new Map()
    proc.sessionId = 'main-thread'
    proc.emit = (event: string, payload: unknown) => {
      events.push([event, payload])
      return true
    }
    for (const phase of ['item/started', 'item/completed'] as const) {
      proc.handleNotification(phase, {
        item: { type: 'reasoning', id: 'rs-1', summary: [], content: ['思考中…'] },
        threadId: 'sub-thread-1',
        turnId: 't',
      })
    }
    // reasoning 完成也不出 step
    expect(events.filter(([e]) => e === 'subagent_step')).toHaveLength(0)
  })
})

describe('codex exec-cell orchestration via thread/status/changed', () => {
  function makeProc(): { proc: any; events: Array<[string, any]> } {
    const proc = Object.create(CodexProcess.prototype) as any
    const events: Array<[string, any]> = []
    proc.opts = { workDir: '/tmp' }
    proc.collabAgentNames = new Map()
    proc.collabAgentTitles = new Map()
    proc.collabAgentSettled = new Set()
    proc.collabAgentSummaries = new Map()
    proc.collabAgentWasActive = new Set()
    proc.sessionId = 'main-thread'
    proc.emit = (event: string, payload: unknown) => {
      events.push([event, payload])
      return true
    }
    return { proc, events }
  }

  test('idle(create)→active→idle(complete) settles as completed; create-idle does not', () => {
    const { proc, events } = makeProc()
    // spawn 信号(subAgentActivity)先到
    proc.handleNotification('item/started', {
      item: { type: 'subAgentActivity', id: 'sa', kind: 'started', agentThreadId: 'ag-x', agentPath: '/root/etl' },
      threadId: 'main-thread', turnId: 't',
    })
    // 创建态 idle:不结算
    proc.handleNotification('thread/status/changed', { threadId: 'ag-x', status: { type: 'idle' } })
    expect(events.filter(([e]) => e === 'bg_task_settled')).toHaveLength(0)
    // active:running
    proc.handleNotification('thread/status/changed', { threadId: 'ag-x', status: { type: 'active', activeFlags: [] } })
    // 完成态 idle:结算 completed
    proc.handleNotification('thread/status/changed', { threadId: 'ag-x', status: { type: 'idle' } })
    const settled = events.filter(([e]) => e === 'bg_task_settled')
    expect(settled).toEqual([['bg_task_settled', { task_id: 'ag-x', status: 'completed' }]])
  })

  test('revive after idle: second active re-enters pool and settles again', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('item/started', {
      item: { type: 'subAgentActivity', id: 'sa', kind: 'started', agentThreadId: 'ag-y', agentPath: '/root/rev' },
      threadId: 'main-thread', turnId: 't',
    })
    proc.handleNotification('thread/status/changed', { threadId: 'ag-y', status: { type: 'active' } })
    proc.handleNotification('thread/status/changed', { threadId: 'ag-y', status: { type: 'idle' } })
    // 复活:followup 再拉起 → settled 清除,重新入池 running
    proc.handleNotification('thread/status/changed', { threadId: 'ag-y', status: { type: 'active' } })
    const revived = events.filter(([e]) => e === 'bg_task_settled')
    expect(revived).toHaveLength(1) // 尚未第二次 idle
    const lastStarted = events.filter(([e]) => e === 'bg_task_started').at(-1)!
    expect(lastStarted[1].description).toBe('rev')
    proc.handleNotification('thread/status/changed', { threadId: 'ag-y', status: { type: 'idle' } })
    expect(events.filter(([e]) => e === 'bg_task_settled')).toHaveLength(2)
  })

  test('main-thread and unknown-thread status changes are ignored', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('thread/status/changed', { threadId: 'main-thread', status: { type: 'active' } })
    proc.handleNotification('thread/status/changed', { threadId: 'unknown-ag', status: { type: 'active' } })
    expect(events.filter(([e]) => e.startsWith('bg_task'))).toHaveLength(0)
  })
})

describe('codex review-round-3 fixes', () => {
  function makeProc(): { proc: any; events: Array<[string, any]> } {
    const proc = Object.create(CodexProcess.prototype) as any
    const events: Array<[string, any]> = []
    proc.opts = { workDir: '/tmp' }
    proc.collabAgentNames = new Map()
    proc.collabAgentTitles = new Map()
    proc.collabAgentSettled = new Set()
    proc.collabAgentSummaries = new Map()
    proc.collabAgentWasActive = new Set()
    proc.sessionId = 'main-thread'
    proc.emit = (event: string, payload: unknown) => {
      events.push([event, payload])
      return true
    }
    return { proc, events }
  }

  test('child turn/completed does not emit main result (entry-level threadId filter)', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('turn/completed', {
      threadId: 'sub-thread',
      turn: { id: 'turn-sub', status: 'completed', durationMs: 1000 },
    })
    expect(events.filter(([e]) => e === 'result')).toHaveLength(0)
    // 主线程 turn 照常
    proc.handleNotification('turn/completed', {
      threadId: 'main-thread',
      turn: { id: 'turn-main', status: 'completed', durationMs: 2000 },
    })
    expect(events.filter(([e]) => e === 'result')).toHaveLength(1)
  })

  test('child agentMessage/delta does not emit assistant_text', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('item/agentMessage/delta', {
      threadId: 'sub-thread', turnId: 't', itemId: 'msg-sub', delta: '子agent输出',
    })
    expect(events.filter(([e]) => e === 'assistant_text')).toHaveLength(0)
    proc.handleNotification('item/agentMessage/delta', {
      threadId: 'main-thread', turnId: 't', itemId: 'msg-main', delta: '主线程正文',
    })
    expect(events.filter(([e]) => e === 'assistant_text')).toHaveLength(1)
  })

  test('child tokenUsage does not overwrite main-thread usage', () => {
    const { proc, events } = makeProc()
    proc.lastUsage = { total_tokens: 999 }
    proc.handleNotification('thread/tokenUsage/updated', {
      threadId: 'sub-thread', turnId: 't',
      tokenUsage: { last: { totalTokens: 1 }, total: { totalTokens: 2 } },
    })
    expect(events.filter(([e]) => e === 'token_usage')).toHaveLength(0)
    expect(proc.lastUsage.total_tokens).toBe(999)
  })

  test('systemError settles as failed; agentMessage text becomes settle summary', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('item/started', {
      item: { type: 'subAgentActivity', id: 'sa', kind: 'started', agentThreadId: 'ag-e', agentPath: '/root/review' },
      threadId: 'main-thread', turnId: 't',
    })
    proc.handleNotification('item/completed', {
      item: { type: 'agentMessage', id: 'm1', text: '审查结论:发现 2 处问题' },
      threadId: 'ag-e', turnId: 't',
    })
    proc.handleNotification('thread/status/changed', { threadId: 'ag-e', status: { type: 'active' } })
    proc.handleNotification('thread/status/changed', { threadId: 'ag-e', status: { type: 'systemError' } })
    const settled = events.filter(([e]) => e === 'bg_task_settled')
    expect(settled).toEqual([['bg_task_settled', {
      task_id: 'ag-e', status: 'failed', summary: '审查结论:发现 2 处问题',
    }]])
  })

  test('authoritative agentsStates terminal corrects fallback completed into failed', () => {
    const { proc, events } = makeProc()
    proc.handleNotification('item/started', {
      item: { type: 'subAgentActivity', id: 'sa', kind: 'started', agentThreadId: 'ag-c', agentPath: '/root/x' },
      threadId: 'main-thread', turnId: 't',
    })
    // idle 兜底先结算成 completed
    proc.handleNotification('thread/status/changed', { threadId: 'ag-c', status: { type: 'active' } })
    proc.handleNotification('thread/status/changed', { threadId: 'ag-c', status: { type: 'idle' } })
    // 权威 agentsStates 随后带 errored → 墓碑纠正为 failed,不翻活
    proc.handleNotification('item/completed', {
      item: {
        type: 'collabAgentToolCall', id: 'w', tool: 'wait', status: 'completed',
        agentsStates: { 'ag-c': { status: 'errored', message: 'boom' } },
      },
      threadId: 'main-thread', turnId: 't',
    })
    expect(events.filter(([e]) => e === 'bg_task_settled')).toHaveLength(1)
    const corrections = events.filter(([e, p]) => e === 'bg_task_updated' && (p as any).patch?.status === 'failed')
    expect(corrections).toHaveLength(1)
    expect((corrections[0][1] as any).patch.error).toBe('boom')
  })

  test('late subAgentActivity name patch does not revive a settled task', () => {
    const { proc, events } = makeProc()
    // spawn-first 占位
    proc.handleNotification('item/started', {
      item: {
        type: 'collabAgentToolCall', id: 'sp', tool: 'spawnAgent', status: 'inProgress',
        receiverThreadIds: ['ag-l'], agentsStates: { 'ag-l': { status: 'running', message: null } },
      },
      threadId: 'main-thread', turnId: 't',
    })
    // 结算
    proc.handleNotification('thread/status/changed', { threadId: 'ag-l', status: { type: 'active' } })
    proc.handleNotification('thread/status/changed', { threadId: 'ag-l', status: { type: 'idle' } })
    const settledBefore = events.filter(([e]) => e === 'bg_task_settled').length
    // 晚到的 subAgentActivity(started)带真名 —— 只改 map,不发 started(不复活)
    proc.handleNotification('item/started', {
      item: { type: 'subAgentActivity', id: 'sa-late', kind: 'started', agentThreadId: 'ag-l', agentPath: '/root/real_name' },
      threadId: 'main-thread', turnId: 't',
    })
    expect(events.filter(([e]) => e === 'bg_task_settled').length).toBe(settledBefore)
    const starteds = events.filter(([e]) => e === 'bg_task_started')
    expect(starteds.length).toBe(1) // 只有 spawn-first 那次
  })
})


describe('Codex protocol log privacy', () => {
  test('normal protocol payloads and compaction never enter ordinary logs', () => {
    const diagnostic = spyOn(logModule, 'logDiagnostic').mockImplementation(() => {})
    const failure = spyOn(logModule, 'logError').mockImplementation(() => {})
    try {
      const { proc, events } = makeCodexProtocolHarness()
      const privateText = 'private-user private-project private-group /private/source.ts oc_private'
      proc.sessionId = 'private-session'
      for (const method of ['turn/moderationMetadata', 'turn/diff/updated', 'item/commandExecution/outputDelta',
        'item/commandExecution/terminalInteraction', 'thread/readState/changed', 'remoteControl/status/changed', 'account/updated']) {
        proc.handleNotification(method, { threadId: 'private-session', turnId: 'private-turn', itemId: 'private-item',
          delta: privateText, diff: privateText, metadata: privateText, stdin: privateText })
      }
      for (const type of ['reasoning', 'sleep']) {
        for (const method of ['item/started', 'item/completed']) proc.handleNotification(method, {
          threadId: 'private-session', turnId: 'private-turn', item: { id: 'private-item', type, content: privateText },
        })
      }
      proc.handleNotification('item/started', { item: { id: 'private-item', type: 'agentMessage', text: privateText } })
      proc.handleNotification('item/completed', { threadId: 'private-session', turnId: 'private-turn',
        item: { id: 'private-compaction', type: 'contextCompaction', summary: privateText } })
      expect(events.some(([event]) => event === 'context_compacted')).toBe(true)
      expect(diagnostic).not.toHaveBeenCalled()
      expect(failure).not.toHaveBeenCalled()
    } finally { diagnostic.mockRestore(); failure.mockRestore() }
  })

  test('unknown and malformed events retain fixed diagnoses without identities or payloads', () => {
    const diagnostic = spyOn(logModule, 'logDiagnostic').mockImplementation(() => {})
    try {
      const { proc } = makeCodexProtocolHarness()
      const privateText = 'private-user private-project private-group /private/source.ts oc_private'
      proc.handleNotification(privateText, { text: privateText, threadId: 'private-session' })
      proc.handleNotification('item/started', { item: { id: 'private-item', type: privateText, text: privateText } })
      proc.handleNotification('item/started', { item: { text: privateText } })
      expect(diagnostic.mock.calls).toEqual([
        ['codex-process: unsupported protocol notification'],
        ['codex-process: unsupported protocol item'],
        ['codex-process: malformed protocol event'],
      ])
    } finally { diagnostic.mockRestore() }
  })
})

describe('Codex background terminal count for hi/bl', () => {
  test('counts the main thread background terminals across pages', async () => {
    const { proc, calls } = makeCodexProtocolHarness({}, async (method, params) => {
      if (method !== 'thread/backgroundTerminals/list') throw new Error(`unexpected request ${method}`)
      return params.cursor
        ? { data: [{ processId: 'p3', itemId: 'i3', command: 'tail -f log', cwd: '/repo' }], nextCursor: null }
        : { data: [{ processId: 'p1', itemId: 'i1', command: 'npm run dev', cwd: '/repo' }, { processId: 'p2', itemId: 'i2', command: 'make watch', cwd: '/repo' }], nextCursor: 'page-2' }
    })
    proc.sessionId = 'main-thread'

    expect(await proc.backgroundProcessCount()).toBe(3)
    expect(calls).toEqual([
      { method: 'thread/backgroundTerminals/list', params: { threadId: 'main-thread', limit: 100 } },
      { method: 'thread/backgroundTerminals/list', params: { threadId: 'main-thread', limit: 100, cursor: 'page-2' } },
    ])
  })

  test('a process without a thread has no terminals and sends no request', async () => {
    const { proc, calls } = makeCodexProtocolHarness()

    expect(await proc.backgroundProcessCount()).toBe(0)
    expect(calls).toEqual([])
  })

  test('an unrecognized or endless list is an error, never a zero count', async () => {
    const malformed = makeCodexProtocolHarness({}, async () => ({ terminals: [] }))
    malformed.proc.sessionId = 'main-thread'
    const shapeError = await malformed.proc.backgroundProcessCount().then(() => undefined, (error: Error) => error)
    expect(shapeError?.message).toBe('Codex 后台终端列表格式无法识别')

    // A cursor of the wrong type must not end the list early with a partial count.
    const badCursor = makeCodexProtocolHarness({}, async () => ({ data: [{}], nextCursor: 2 }))
    badCursor.proc.sessionId = 'main-thread'
    const cursorError = await badCursor.proc.backgroundProcessCount().then(() => undefined, (error: Error) => error)
    expect(cursorError?.message).toBe('Codex 后台终端列表格式无法识别')

    // Omitting the optional cursor still ends the list.
    const noCursor = makeCodexProtocolHarness({}, async () => ({ data: [{}, {}] }))
    noCursor.proc.sessionId = 'main-thread'
    expect(await noCursor.proc.backgroundProcessCount()).toBe(2)

    const endless = makeCodexProtocolHarness({}, async () => ({ data: [{}], nextCursor: 'again' }))
    endless.proc.sessionId = 'main-thread'
    const pageError = await endless.proc.backgroundProcessCount().then(() => undefined, (error: Error) => error)
    expect(pageError?.message).toBe('Codex 后台终端列表分页超过上限')
    expect(endless.calls).toHaveLength(10)
  })
})
