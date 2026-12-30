import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DshProcess } from './dsh-process'
import type { DshSpawnOptions } from './dsh-process'
import * as logModule from './log'
import type { ConversationLaunch } from './conversation'
import { queryDshRuntime } from './dsh-runtime'
import { sharedTokenSourceConfigs } from './token-source-accounts'
import { tokenSourceFactories } from './token-source'
import './token-source-dsh'
import { emptyBgStore, applyBgTaskStarted, applyBgTaskUpdated, applyBgTaskSettled, applyBgToolUse, applyBgToolResult, promotePendingOnAdvance } from './cards/background'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  const failures = []
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() } catch (error) { failures.push(error) }
  }
  if (failures.length) throw new AggregateError(failures, 'DSH test cleanup failed')
})

type ModelProtocol = 'chat-completions' | 'messages'
type FixtureResponse = Response | ((protocol: ModelProtocol) => Response)

function expectRequestEffort(body: any, protocol: ModelProtocol, effort: string): void {
  expect(body).toMatchObject(protocol === 'chat-completions'
    ? { reasoning_effort: effort } : { output_config: { effort } })
}

function requestToolNames(body: any, protocol: ModelProtocol): string[] {
  expect(Array.isArray(body.tools)).toBe(true)
  return body.tools.map((tool: any) => {
    const name = protocol === 'chat-completions' ? tool.function.name : tool.name
    expect(typeof name).toBe('string')
    return name
  })
}

/** Both protocols permit user text as a string or as text blocks alongside other content. */
function requestUserTexts(body: any): string[] {
  return body.messages.filter((message: any) => message.role === 'user').flatMap((message: any) => {
    if (typeof message.content === 'string') return [message.content]
    expect(Array.isArray(message.content)).toBe(true)
    return message.content.filter((block: any) => block.type === 'text').map((block: any) => {
      expect(typeof block.text).toBe('string')
      return block.text
    })
  })
}

function completion(delta: { content?: string; tool_calls?: any[] }, finish = 'stop', model = 'deepseek-v4-flash'): FixtureResponse {
  return protocol => {
    if (protocol === 'chat-completions') return new Response([
      `data: ${JSON.stringify({ id: 'test-completion', model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: {
        prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60,
      } })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''), { headers: { 'content-type': 'text/event-stream' } })
    const events: any[] = [{ type: 'message_start', message: {
      id: 'test-completion', type: 'message', role: 'assistant', model, content: [],
      stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 60, output_tokens: 0, cache_read_input_tokens: 40 },
    } }]
    let index = 0
    if (delta.content !== undefined) {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index, delta: { type: 'text_delta', text: delta.content } },
        { type: 'content_block_stop', index })
      index++
    }
    for (const call of delta.tool_calls ?? []) {
      events.push({ type: 'content_block_start', index, content_block: {
        type: 'tool_use', id: call.id, name: call.function.name, input: {},
      } }, { type: 'content_block_delta', index, delta: {
        type: 'input_json_delta', partial_json: call.function.arguments,
      } }, { type: 'content_block_stop', index })
      index++
    }
    const stopReason = { stop: 'end_turn', tool_calls: 'tool_use', length: 'max_tokens' }[finish]
    if (!stopReason) throw new Error(`Unsupported fixture finish reason: ${finish}`)
    events.push({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 10 } },
      { type: 'message_stop' })
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } })
  }
}

async function fixture(reply: (body: any, count: number, protocol: ModelProtocol) => FixtureResponse | Promise<FixtureResponse>) {
  const dir = await mkdtemp(join(tmpdir(), 'lodestar-dsh-test-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const requests: any[] = []
  const protocols: ModelProtocol[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const path = new URL(req.url).pathname
    const protocol = path.endsWith('/chat/completions') ? 'chat-completions' : path.endsWith('/messages') ? 'messages' : null
    if (!protocol) return new Response('unexpected endpoint', { status: 404 })
    const body = await req.json()
    requests.push(body)
    protocols.push(protocol)
    const response = await reply(body, requests.length, protocol)
    return typeof response === 'function' ? response(protocol) : response
  } })
  cleanups.push(async () => { await server.stop(true) })
  const opts: DshSpawnOptions = {
    workDir: dir, tokenSourceId: 'deepseek-harness', model: 'deepseek-v4-flash', effort: 'high',
    profile: { loadProjectMcp: false },
    runtimeOptions: { home: join(dir, 'home') },
    transformEnv: env => ({ ...env, DEEPSEEK_API_KEY: 'local-test-key', DEEPSEEK_BASE_URL: `http://127.0.0.1:${server.port}` }),
  }
  function processFor(launch?: ConversationLaunch, overrides: Partial<DshSpawnOptions> = {}) {
    const proc = new DshProcess({ ...opts, ...overrides, launch })
    proc.on('error', () => {})
    cleanups.push(() => proc.kill())
    return proc
  }
  return { dir, opts, requests, protocols, processFor, baseUrl: `http://127.0.0.1:${server.port}` }
}

function nextResult(proc: DshProcess): Promise<any> {
  const promise = new Promise((resolve, reject) => {
    const onExit = () => { cleanup(); reject(new Error('DSH exited before result')) }
    const onResult = (result: any) => { cleanup(); resolve(result) }
    const cleanup = () => { proc.off('exit', onExit); proc.off('result', onResult) }
    proc.on('exit', onExit); proc.on('result', onResult)
  })
  void promise.catch(() => {})
  return promise
}

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

describe('DSH native runtime through Lodestar bridge', () => {
  test('shared official DeepSeek accounts retain the native protocol endpoint', async () => {
    const f = await fixture(() => completion({ content: 'official route replied' }))
    const requestsPath = join(f.dir, 'official-requests.jsonl')
    const preloadPath = join(f.dir, 'official-fetch.mjs')
    await writeFile(requestsPath, '')
    // Observe the URL selected by the real adapter before redirecting transport
    // to our fixture. A permissive /messages mock hid the missing /anthropic.
    await writeFile(preloadPath, `import { appendFileSync } from 'node:fs';
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        appendFileSync(${JSON.stringify(requestsPath)}, JSON.stringify(url.href) + '\\n');
        if (url.origin !== 'https://api.deepseek.com' ||
            !['/chat/completions', '/anthropic/v1/messages'].includes(url.pathname) || url.search) {
          return new Response('Unexpected official DeepSeek endpoint: ' + url.href, { status: 404 });
        }
        const target = new URL(url.pathname, ${JSON.stringify(f.baseUrl)});
        return originalFetch(input instanceof Request ? new Request(target, input) : target, init);
      };`)
    const configs = sharedTokenSourceConfigs({ deepseek: {
      api_key: 'local-test-key', base_url: 'https://api.deepseek.com/anthropic',
    } })
    const source = tokenSourceFactories().find(entry => entry.kind === 'deepseek-harness')!
      .build(configs['deepseek-harness']!)
    const proc = f.processFor(undefined, { transformEnv: env => source.spawnEnv({ ...env,
      NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${pathToFileURL(preloadPath).href}`].filter(Boolean).join(' '),
    }) })
    await proc.initializationPromise()
    const done = nextResult(proc)
    proc.sendUserText('verify the shared official account endpoint')
    expect(await done).toMatchObject({ is_error: false })
    expect(f.requests).toHaveLength(1)
    // 0.3 also reads the official model catalog; only the protocol endpoint is asserted.
    const urls: string[] = (await readFile(requestsPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(urls.filter(url => url !== 'https://api.deepseek.com/models')).toEqual([
      f.protocols[0] === 'chat-completions'
        ? 'https://api.deepseek.com/chat/completions'
        : 'https://api.deepseek.com/anthropic/v1/messages',
    ])
  }, 30_000)

  test('starts a turn without the removed native cwd prompt variable', async () => {
    const f = await fixture(() => completion({ content: 'prompt assembled' }))
    const pluginPath = join(f.dir, 'without-cwd.mjs')
    await writeFile(pluginPath, `export const inject = ['systemPrompt'];
      export function apply(ctx) {
        ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
          const assembly = await next();
          const { cwd, ...variables } = assembly.variables;
          return { ...assembly, variables };
        });
      }`)
    const patchPath = join(f.dir, 'without-cwd.patch.json')
    await writeFile(patchPath, JSON.stringify([{ insert: [{ id: 'without-cwd', name: pluginPath }] }]))
    const proc = f.processFor(undefined, { runtimeOptions: { ...f.opts.runtimeOptions, patches: [patchPath] } })
    await proc.initializationPromise()
    const result = nextResult(proc)
    proc.sendUserText('start with the native prompt variables')
    expect(await result).toMatchObject({ is_error: false })
    expect(f.requests).toHaveLength(1)
    expect(JSON.stringify(f.requests[0])).toContain('You are a coding agent powered by deepseek-v4-flash.')
  }, 30_000)

  test('a manually entered DeepSeek model outside the native list resolves effort and runs', async () => {
    const model = 'deepseek-manual-catalog-probe'
    const f = await fixture(() => completion({ content: 'custom model replied' }, 'stop', model))
    const proc = f.processFor(undefined, { model, effort: 'max' })
    await proc.initializationPromise()
    const entry = (await proc.listModels()).find(entry => entry.model === model)
    expect(entry?.supportedReasoningEfforts.map(entry => entry.reasoningEffort)).toContain('max')
    const done = nextResult(proc)
    proc.sendUserText('use the manually entered model')
    expect(await done).toMatchObject({ is_error: false })
    expect(f.requests[0]).toMatchObject({ model })
    expectRequestEffort(f.requests[0], f.protocols[0]!, 'max')
    expect(f.requests[0].dsh_plugin_packages?.packages.some((entry: any) => entry.name === '@leviyuan/lodestar' && entry.version)).toBe(true)
  }, 30_000)

  test('GLM Coding Plan models outside the installed pi-ai catalog accept the chosen effort', async () => {
    const model = 'glm-manual-catalog-probe'
    const f = await fixture(() => completion({ content: 'custom GLM replied' }, 'stop', model))
    const proc = f.processFor(undefined, { tokenSourceId: 'dsh-glm', model, effort: 'high',
      transformEnv: env => ({ ...env, LODESTAR_DSH_PROVIDER: 'zai-coding-cn', LODESTAR_DSH_GLM_API_KEY: 'local-test-key',
        LODESTAR_DSH_BASE_URL: f.baseUrl, LODESTAR_DSH_MODELS: JSON.stringify([model]), LODESTAR_DSH_DEFAULT_MODEL: model }) })
    await proc.initializationPromise()
    const done = nextResult(proc)
    proc.sendUserText('use the model missing from the installed catalog')
    expect(await done).toMatchObject({ is_error: false })
    expect(f.requests[0]).toMatchObject({ model, thinking: { type: 'enabled' } })
    expectRequestEffort(f.requests[0], f.protocols[0]!, 'high')
  }, 30_000)

  test('GLM Coding Plan runs tools, changes effort and resumes through the native pi-ai adapter', async () => {
    const f = await fixture((_body, count) => count === 1 ? completion({ tool_calls: [{ index: 0, id: 'glm-tool', type: 'function', function: {
      name: 'bash', arguments: JSON.stringify({ command: '# desc: 验证 GLM 原生工具调用\nprintf glm-tool-proof', description: 'Return proof' }),
    } }] }, 'tool_calls', 'glm-5.3') : completion({ content: `glm reply ${count}` }, 'stop', 'glm-5.3'))
    const overrides: Partial<DshSpawnOptions> = { tokenSourceId: 'dsh-glm', model: 'glm-5.3', effort: 'low',
      transformEnv: env => ({ ...env, LODESTAR_DSH_PROVIDER: 'zai-coding-cn', LODESTAR_DSH_GLM_API_KEY: 'glm-local-test-key',
        LODESTAR_DSH_BASE_URL: f.baseUrl, LODESTAR_DSH_MODELS: '["glm-5.3"]', LODESTAR_DSH_DEFAULT_MODEL: 'glm-5.3' }) }
    const proc = f.processFor(undefined, overrides)
    await proc.initializationPromise()
    expect((await proc.listModels()).map(m => m.model)).toEqual(['glm-5.3'])
    let done = nextResult(proc)
    proc.sendUserText('remember the GLM lighthouse and run the tool')
    expect(await done).toMatchObject({ is_error: false })
    expect(JSON.stringify(f.requests[1].messages)).toContain('glm-tool-proof')
    expect(f.requests[0]).toMatchObject({ model: 'glm-5.3', thinking: { type: 'enabled' } })
    expectRequestEffort(f.requests[0], f.protocols[0]!, 'low')
    const requests = spyOn((proc as any).runtime, 'request')
    try {
      await proc.setModelSettings('glm-5.3', 'max')
      expect(requests).toHaveBeenCalledWith('session/model', { model: 'glm-5.3', effort: 'max' }, null)
    } finally { requests.mockRestore() }
    done = nextResult(proc); proc.sendUserText('continue at max')
    expect(await done).toMatchObject({ is_error: false })
    expectRequestEffort(f.requests[2], f.protocols[2]!, 'max')
    const sessionId = proc.sessionId!
    await proc.kill()
    const resumed = f.processFor({ kind: 'resume', source: { provider: 'dsh', sessionId, cwd: f.dir } }, overrides)
    await resumed.initializationPromise()
    done = nextResult(resumed); resumed.sendUserText('recall the lighthouse')
    expect(await done).toMatchObject({ is_error: false })
    expect(JSON.stringify(f.requests[3].messages)).toContain('remember the GLM lighthouse')
    // The resumed log recorded `max`; Lodestar's explicit resume selection wins.
    expectRequestEffort(f.requests[3], f.protocols[3]!, 'low')
    expect(f.requests.every(body => body.model === 'glm-5.3')).toBe(true)
  }, 30_000)

  test('background child tool content reaches the shared card store after the parent finishes', async () => {
    let parentRequests = 0
    let childRequests = 0
    const f = await fixture(async body => {
      const child = requestUserTexts(body).some(text => text.startsWith('background-child-probe'))
      if (child) {
        childRequests++
        if (childRequests === 1) {
          await Bun.sleep(100)
          return completion({ tool_calls: [{ index: 0, id: 'bg-bash', type: 'function', function: {
            name: 'bash', arguments: JSON.stringify({ command: '# desc: 验证后台结构化工具结果\nprintf background-proof', description: 'Return background tool proof' }),
          } }] }, 'tool_calls')
        }
        return completion({ content: 'background-child-finished' })
      }
      parentRequests++
      if (parentRequests === 1) return completion({ tool_calls: [{ index: 0, id: 'bg-spawn', type: 'function', function: {
        name: 'subagent', arguments: JSON.stringify({ description: 'Background child probe', prompt: 'background-child-probe', run_in_background: true }),
      } }] }, 'tool_calls')
      return completion({ content: 'parent-released' })
    })
    const proc = f.processFor()
    let store = emptyBgStore()
    proc.on('bg_task_started', e => { store = applyBgTaskStarted(store, e) })
    proc.on('bg_task_updated', e => { store = applyBgTaskUpdated(store, e) })
    proc.on('assistant_block_stop', e => { if (!e.parentToolUseId) store = promotePendingOnAdvance(store) })
    proc.on('tool_use', e => { if (e.parentToolUseId) store = applyBgToolUse(store, e.parentToolUseId, e.id, e.name, e.input) })
    proc.on('tool_result', e => { if (e.parentToolUseId) store = applyBgToolResult(store, e.parentToolUseId, e.tool_use_id, e.content, e.is_error) })
    const childDone = new Promise<any>((resolve, reject) => {
      proc.once('bg_task_settled', e => { store = applyBgTaskSettled(store, e); resolve(e) })
      proc.once('exit', () => reject(new Error('runtime exited before background child completed')))
    })
    void childDone.catch(() => {})
    await proc.initializationPromise()
    const parentDone = nextResult(proc)
    proc.sendUserText('start the background child')
    expect(await parentDone).toMatchObject({ is_error: false })
    expect(await childDone).toMatchObject({ status: 'completed', summary: 'background-child-finished' })
    expect(proc.isAlive()).toBe(true)
    expect(store.active[0].status).toBe('completed')
    expect(store.active[0].steps.some(step => step.brief.includes('background-proof'))).toBe(true)
    expect(store.active[0].description).toBe('Background child probe')
    expect(store.active[0].model).toBe('deepseek-v4-flash')
    expect(store.active[0].title).toBe('Background child probe')
  }, 30_000)

  test('shutdown drains a live native subagent tree before disposing the root', async () => {
    const childStarted = gate()
    const hold = gate()
    let parentRequests = 0
    const f = await fixture(async body => {
      if (requestUserTexts(body).some(text => text.startsWith('blocked-child-probe'))) {
        childStarted.release()
        await hold.promise
        return completion({ content: 'child released after shutdown' })
      }
      parentRequests++
      if (parentRequests === 1) return completion({ tool_calls: [{ index: 0, id: 'blocked-spawn', type: 'function', function: {
        name: 'subagent', arguments: JSON.stringify({ description: 'Blocked child probe', prompt: 'blocked-child-probe', run_in_background: true }),
      } }] }, 'tool_calls')
      return completion({ content: 'parent-released' })
    })
    cleanups.push(async () => hold.release())
    const proc = f.processFor()
    await proc.initializationPromise()
    const parentDone = nextResult(proc)
    proc.sendUserText('start a child that stays busy')
    expect(await parentDone).toMatchObject({ is_error: false })
    await childStarted.promise
    const exited = new Promise<any>(resolve => proc.once('exit', resolve))
    const requests = spyOn((proc as any).runtime, 'request')
    try {
      await proc.kill()
      const shutdown = requests.mock.calls.findIndex(call => call[0] === 'shutdown')
      expect(shutdown).toBeGreaterThanOrEqual(0)
      // The bridge must stop the native tree itself; a failed shutdown RPC only ends in a forced exit.
      expect(await requests.mock.results[shutdown]!.value).toEqual({})
    } finally { requests.mockRestore() }
    expect(await exited).toBeDefined()
  }, 30_000)

  test('subagent descriptor names the child task instead of the bridge placeholder', async () => {
    const f = await fixture(() => completion({ content: 'unused' }))
    const proc = f.processFor()
    await proc.initializationPromise()
    const started: any[] = []
    proc.on('bg_task_started', e => started.push(e))
    const updated: any[] = []
    proc.on('bg_task_updated', e => updated.push(e))
    ;(proc as any).runtime.emit('notification', { method: 'session.event', params: {
      sessionId: 'child-descriptor',
      event: { type: 'subagent/descriptor', seq: 1, time: Date.now(),
        data: { version: 3, mode: 'continuable', provider: 'spawn', label: '检查登录流程' } },
    } })
    expect(updated).toContainEqual(expect.objectContaining({
      task_id: 'child-descriptor', patch: { title: '检查登录流程' },
    }))
    const header = (reasoningEffort: unknown) => (proc as any).runtime.emit('notification', {
      method: 'session.event', params: { sessionId: 'child-descriptor', event: {
        type: 'request/header', data: { header: { config: { model: 'child-model', reasoningEffort } } },
      } },
    })
    header('low')
    expect(updated.at(-1)).toEqual({ task_id: 'child-descriptor', patch: { model: 'child-model', effort: 'low' } })
    header('invalid')
    expect(updated.at(-1)).toEqual({ task_id: 'child-descriptor', patch: { model: 'child-model' } })
    expect(started).toHaveLength(0)
    await proc.kill()
  }, 15_000)

  test('a fatal bridge error reports an unexpected exit even when shutdown succeeds', async () => {
    const f = await fixture(() => completion({ content: 'unused' }))
    const proc = f.processFor()
    await proc.initializationPromise()
    const exit = new Promise<any>(resolve => proc.once('exit', resolve))
    ;(proc as any).runtime.emit('notification', { method: 'failure', params: { message: 'native protocol failed' } })
    expect(await exit).toMatchObject({ expected: false })
    expect(proc.isAlive()).toBe(false)
  }, 15_000)

  test('a stop during startup is a clean stop, not a backend failure', async () => {
    const f = await fixture(() => completion({ content: 'still running' }))
    const proc = f.processFor()
    const errors: Error[] = []
    proc.on('error', error => errors.push(error))
    // `hi` opens the boot card before start() finishes, so stop can arrive while
    // session/open is still pending. The bridge only accepts session/cancel after
    // open; sending it early used to fail the backend instead of stopping it.
    proc.sendInterrupt()
    await proc.initializationPromise()
    expect(errors).toEqual([])
    expect(proc.isAlive()).toBe(true)
    const done = nextResult(proc)
    proc.sendUserText('the session is still usable')
    expect(await done).toMatchObject({ is_error: false })
  }, 15_000)

  test('a prompt waiting for startup is not submitted after a stop', async () => {
    const f = await fixture(() => completion({ content: 'must not run' }))
    const proc = f.processFor()
    const errors: Error[] = []
    proc.on('error', error => errors.push(error))
    proc.sendUserText('queued before startup')
    proc.sendInterrupt()
    await proc.initializationPromise()
    await Bun.sleep(150)
    expect(f.requests).toHaveLength(0)
    expect(errors).toEqual([])
    expect(proc.isAlive()).toBe(true)
  }, 15_000)

  test('a throwing host listener does not end the DSH session', async () => {
    const f = await fixture(() => completion({ content: 'survived a listener bug' }))
    const proc = f.processFor()
    proc.on('assistant_text', () => { throw new Error('card render bug') })
    await proc.initializationPromise()
    const done = nextResult(proc)
    proc.sendUserText('keep the session alive')
    expect(await done).toMatchObject({ is_error: false })
    expect(proc.isAlive()).toBe(true)
  }, 15_000)

  test('throwing init, token_usage and answered-question tool_result listeners do not end the DSH session', async () => {
    const logged = spyOn(logModule, 'logError').mockImplementation(() => {})
    try {
      const f = await fixture((_body, count) => count === 1
        ? completion({ tool_calls: [{ index: 0, id: 'call-question', type: 'function', function: {
          name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'colour', question: 'Which colour?', options: [{ label: 'Blue' }, { label: 'Red' }] }] }),
        } }] }, 'tool_calls') : completion({ content: 'answer received' }))
      const proc = f.processFor()
      const errors: Error[] = []
      const asked: string[] = []
      const answered: string[] = []
      proc.on('error', error => errors.push(error))
      proc.on('init', () => { throw new Error('init listener bug') })
      proc.on('token_usage', () => { throw new Error('usage footer bug') })
      proc.on('tool_result', event => {
        answered.push(event.tool_use_id)
        throw new Error('question card bug')
      })
      proc.on('can_use_tool', request => {
        asked.push(request.tool_use_id)
        proc.sendPermissionResponse(request.request_id, 'allow', { updatedInput: { answers: { 'Which colour?': 'Blue' } } })
      })
      await proc.initializationPromise()
      const result = nextResult(proc)
      proc.sendUserText('ask for a colour')
      expect(await result).toMatchObject({ is_error: false })
      expect(asked).toHaveLength(1)
      expect(answered).toContain(asked[0])
      expect(errors).toEqual([])
      expect(proc.isAlive()).toBe(true)
      expect(logged.mock.calls.map(call => call[0])).toContain('dsh-process: notification dispatch failed')
    } finally {
      logged.mockRestore()
    }
  }, 30_000)

  test('throwing exit listeners are logged instead of escaping the child close callback', async () => {
    const logged = spyOn(logModule, 'logError').mockImplementation(() => {})
    try {
      const f = await fixture(() => completion({ content: 'unused' }))
      const proc = f.processFor()
      await proc.initializationPromise()
      const exited = new Promise<any>(resolve => proc.once('exit', resolve))
      // 逃出 close 回调的异常在 daemon 里是 uncaughtException，会让整个进程停机。
      proc.on('exit', () => { throw new Error('host exit listener bug') })
      ;(proc as any).runtime.on('exit', () => { throw new Error('runtime exit listener bug') })
      await proc.kill()
      expect(await exited).toMatchObject({ expected: true })
      const events = logged.mock.calls.map(call => call[0])
      expect(events).toContain('dsh-process: exit dispatch failed')
      expect(events).toContain('dsh.exit.dispatch_failed')
    } finally {
      logged.mockRestore()
    }
  }, 15_000)

  test('a throwing failure listener still terminates the native runtime', async () => {
    const f = await fixture(() => completion({ content: 'unused' }))
    const proc = f.processFor()
    proc.on('error', () => { throw new Error('host listener bug') })
    await proc.initializationPromise()
    const exited = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('DSH runtime was not terminated after a failure')), 8_000)
      proc.once('exit', () => { clearTimeout(timer); resolve() })
    })
    // `fail()` must still kill the child even though the error listener throws.
    ;(proc as any).runtime.emit('failure', new Error('transport failure'))
    await exited
    expect(proc.isAlive()).toBe(false)
  }, 15_000)

  test('streams multiple turns, persists and resumes exact history, and forks a checkpoint', async () => {
    const f = await fixture((_body, count) => completion({ content: `native reply ${count}` }))
    const proc = f.processFor()
    const chunks: string[] = []
    proc.on('assistant_text', ({ text }) => chunks.push(text))
    await proc.initializationPromise()
    expect(proc.sessionId).toBeTruthy()
    let result = nextResult(proc)
    proc.sendUserText('remember the blue lighthouse')
    const first = await result
    expect(first).toMatchObject({ is_error: false })
    expect(chunks.join('')).toBe('native reply 1')
    expect(proc.lastUsage).toMatchObject({ input_tokens: 60, cache_read_input_tokens: 40, output_tokens: 10 })
    result = nextResult(proc)
    proc.sendUserText('continue the same conversation')
    expect(await result).toMatchObject({ is_error: false })
    expect(JSON.stringify(f.requests[1].messages)).toContain('remember the blue lighthouse')
    const sessionId = proc.sessionId!
    await proc.kill()
    expect(proc.isAlive()).toBe(false)
    const resumed = f.processFor({ kind: 'resume', source: { provider: 'dsh', sessionId, cwd: f.dir } })
    const requests = spyOn((resumed as any).runtime, 'request')
    try {
      await resumed.initializationPromise()
      expect(requests).toHaveBeenCalledWith('initialize', {}, 600_000)
      expect(requests).toHaveBeenCalledWith('session/open', expect.any(Object), 600_000)
    } finally { requests.mockRestore() }
    result = nextResult(resumed)
    resumed.sendUserText('after process restart')
    expect(await result).toMatchObject({ is_error: false })
    expect(JSON.stringify(f.requests[2].messages)).toContain('continue the same conversation')
    await resumed.kill()
    const runtimeQuery = { cwd: f.dir, home: f.opts.runtimeOptions!.home,
      env: f.opts.transformEnv!(process.env), profile: { loadProjectMcp: false } }
    const fork = f.processFor({ kind: 'fork', source: { provider: 'dsh', sessionId, cwd: f.dir }, through: first.checkpoint })
    await fork.initializationPromise()
    expect(fork.sessionId).not.toBe(sessionId)
    result = nextResult(fork)
    fork.sendUserText('forked branch')
    expect(await result).toMatchObject({ is_error: false })
    expect(JSON.stringify(f.requests[3].messages)).toContain('remember the blue lighthouse')
    expect(JSON.stringify(f.requests[3].messages)).not.toContain('continue the same conversation')
    let history: any[] = []
    const historyDeadline = Date.now() + 5_000
    while (Date.now() < historyDeadline) {
      history = await queryDshRuntime(runtimeQuery, 'session/list', { cwd: f.dir })
      if (history.length >= 2) break
      await Bun.sleep(25)
    }
    expect(history).toHaveLength(2)
    expect(history.every((row: any) => row.provider === 'dsh' && row.cwd === f.dir)).toBe(true)
    expect(history.find((row: any) => row.sessionId === sessionId).preview).toContain('blue lighthouse')
    // rs pairs the first user input with the newest one; assistant replies never count.
    expect(history.find((row: any) => row.sessionId === sessionId).lastPreview).toContain('after process restart')
    expect(history.find((row: any) => row.sessionId !== sessionId).lastPreview).toContain('forked branch')
  }, 30_000)

  test('runs a real local shell tool and publishes its result', async () => {
    const f = await fixture((_body, count) => count === 1
      ? completion({ tool_calls: [{ index: 0, id: 'call-shell', type: 'function', function: {
        name: 'bash', arguments: JSON.stringify({ command: "# desc: 写入隔离测试文件\nprintf native-tool > proof.txt", description: 'Write isolated proof file' }),
      } }] }, 'tool_calls')
      : completion({ content: 'tool finished' }))
    const proc = f.processFor()
    const results: any[] = []
    proc.on('tool_result', result => results.push(result))
    await proc.initializationPromise()
    const result = nextResult(proc)
    proc.sendUserText('write the proof file')
    expect(await result).toMatchObject({ is_error: false })
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ tool_use_id: 'call-shell', is_error: false })
    expect(await readFile(join(f.dir, 'proof.txt'), 'utf8')).toBe('native-tool')
  }, 30_000)

  test('malformed model tool arguments are shown raw and the turn continues instead of failing the session', async () => {
    const malformed = '{"command": "printf x'
    const f = await fixture((_body, count) => count === 1
      ? completion({ tool_calls: [{ index: 0, id: 'call-malformed', type: 'function', function: { name: 'bash', arguments: malformed } }] }, 'tool_calls')
      : completion({ content: 'recovered after bad arguments' }))
    const proc = f.processFor()
    const uses: any[] = []
    const results: any[] = []
    const errors: Error[] = []
    proc.on('tool_use', use => uses.push(use))
    proc.on('tool_result', result => results.push(result))
    proc.on('error', error => errors.push(error))
    await proc.initializationPromise()
    const result = nextResult(proc)
    proc.sendUserText('call a tool with broken arguments')
    expect(await result).toMatchObject({ is_error: false })
    // DSH 0.3 classifies the call as INVALID_TOOL_ARGUMENTS and retries the request
    // natively, so the malformed call never becomes a tool call.
    expect(f.requests).toHaveLength(2)
    expect(uses).toEqual([])
    expect(results).toEqual([])
    expect(errors).toEqual([])
    expect(proc.isAlive()).toBe(true)
    // A recorded native call with unparseable arguments is still shown raw.
    ;(proc as any).runtime.emit('notification', { method: 'session.event', params: {
      sessionId: proc.sessionId,
      event: { type: 'tool/call', seq: 1_000, time: Date.now(), data: { callId: 'call-malformed', name: 'bash', arguments: malformed } },
    } })
    expect(uses).toEqual([{ id: 'call-malformed', name: 'Bash', input: { raw: malformed }, parentToolUseId: null }])
    expect(errors).toEqual([])
    expect(proc.isAlive()).toBe(true)
  }, 30_000)

  test('native tool-role results preserve call ids, all content blocks, errors and child ownership', async () => {
    const f = await fixture(() => completion({ content: 'unused' }))
    const proc = f.processFor()
    const results: any[] = []
    proc.on('tool_result', result => results.push(result))
    await proc.initializationPromise()
    const content = [{ type: 'text', text: 'read proof' }, { type: 'text', text: 'second block' }]
    for (const isError of [false, true]) {
      const sessionId = isError ? 'child-session' : proc.sessionId
      ;(proc as any).runtime.emit('notification', { method: 'session.event', params: {
        sessionId, event: { type: 'tool/result', data: { message: {
          id: 'native-message', role: 'tool', source: { kind: 'tool', callId: 'native-read' },
          toolCallId: 'native-read', content, isError,
        } } },
      } })
      expect(results.at(-1)).toEqual({ tool_use_id: 'native-read', content, is_error: isError,
        parentToolUseId: isError ? 'child-session' : null })
    }
    expect(results).toHaveLength(2)
    expect(proc.isAlive()).toBe(true)
  }, 15_000)

  for (const message of [
    { role: 'tool', content: [] },
    { role: 'tool', toolCallId: 'call', content: 'invalid' },
    { role: 'tool', toolCallId: 'call', content: [], isError: 'false' },
    { role: 'assistant', toolCallId: 'call', content: [] },
  ]) test(`malformed native tool result fails visibly: ${JSON.stringify(message)}`, async () => {
    const f = await fixture(() => completion({ content: 'unused' }))
    const proc = f.processFor()
    const errors: string[] = []
    const results: any[] = []
    proc.on('error', error => errors.push(error.message))
    proc.on('tool_result', result => results.push(result))
    await proc.initializationPromise()
    const exit = new Promise<any>(resolve => proc.once('exit', resolve))
    ;(proc as any).runtime.emit('notification', { method: 'session.event', params: {
      sessionId: proc.sessionId, event: { type: 'tool/result', data: { message } },
    } })
    expect(await exit).toMatchObject({ expected: false })
    expect(errors).toContain('invalid DSH tool result')
    expect(results).toHaveLength(0)
  }, 15_000)

  for (const answerKey of ['Which colour?', 'colour']) test(`answers a native user question by ${answerKey} and preserves the selected label`, async () => {
    const f = await fixture((_body, count) => count === 1
      ? completion({ tool_calls: [{ index: 0, id: 'call-question', type: 'function', function: {
        name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'colour', question: 'Which colour?', options: [{ label: 'Blue' }, { label: 'Red' }] }] }),
      } }] }, 'tool_calls') : completion({ content: 'answer received' }))
    const proc = f.processFor()
    let asked = 0
    const toolUses: any[] = []
    const toolResults: any[] = []
    proc.on('tool_use', event => toolUses.push(event))
    proc.on('tool_result', event => toolResults.push(event))
    proc.on('can_use_tool', request => {
      asked++
      proc.sendPermissionResponse(request.request_id, 'allow', { updatedInput: { answers: { [answerKey]: 'Blue' } } })
    })
    await proc.initializationPromise()
    const result = nextResult(proc)
    proc.sendUserText('ask for a colour')
    expect(await result).toMatchObject({ is_error: false })
    expect(asked).toBe(1)
    expect(JSON.stringify(f.requests[1].messages)).toContain('Blue')
    // The bridge's AskUserQuestion panel alone renders the question: the native
    // ask_user_question call and its result are not forwarded as a second block.
    expect(toolUses.map(event => event.name)).toEqual(['AskUserQuestion'])
    expect(toolUses.some(event => event.id === 'call-question')).toBe(false)
    expect(toolResults.map(event => event.tool_use_id)).toEqual([toolUses[0].id])
  }, 30_000)

  test('fresh and resumed DSH input tools follow the current invocation policy', async () => {
    const f = await fixture(() => completion({ content: 'task finished' }))
    let sessionId: string | undefined
    for (const allowUserInput of [false, true, false]) {
      const proc = f.processFor(sessionId ? {
        kind: 'resume', source: { provider: 'dsh', sessionId, cwd: f.dir },
      } : undefined, { allowUserInput })
      await proc.initializationPromise()
      const result = nextResult(proc)
      proc.sendUserText('execute without further input')
      expect(await result).toMatchObject({ is_error: false })
      const tools = requestToolNames(f.requests.at(-1), f.protocols.at(-1)!)
      expect(tools).toContain('bash')
      expect(tools.includes('ask_user_question')).toBe(allowUserInput)
      sessionId = proc.sessionId!
      await proc.kill()
    }
  }, 60_000)

  test('a text-only question offers the model no tools', async () => {
    const f = await fixture(() => completion({ content: '清理日志' }))
    const proc = f.processFor(undefined, { textOnly: true, allowUserInput: false, developerInstructions: 'name it' })
    await proc.initializationPromise()
    const result = nextResult(proc)
    proc.sendUserText('delete the old logs')
    expect(await result).toMatchObject({ is_error: false })
    expect(f.requests.at(-1).tools ?? []).toEqual([])
  }, 30_000)

  test('cancels a live model request without losing the process or conversation', async () => {
    let seen!: () => void
    const received = new Promise<void>(resolve => { seen = resolve })
    const f = await fixture((_body, count) => {
      if (count !== 1) return completion({ content: 'continued after cancel' })
      seen()
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(': waiting\n\n')) } }),
        { headers: { 'content-type': 'text/event-stream' } })
    })
    const proc = f.processFor()
    await proc.initializationPromise()
    let result = nextResult(proc)
    proc.sendUserText('wait for cancellation')
    await received
    proc.sendInterrupt()
    expect(await result).toMatchObject({ is_error: true, subtype: 'aborted' })
    expect(proc.isAlive()).toBe(true)
    result = nextResult(proc)
    proc.sendUserText('continue now')
    expect(await result).toMatchObject({ is_error: false })
  }, 30_000)

  test('an interrupt that reaches an idle session (before the first turn, after one ends) is accepted and leaves the process usable', async () => {
    const f = await fixture(() => completion({ content: 'still usable' }))
    const proc = f.processFor()
    const errors: Error[] = []
    proc.on('error', error => errors.push(error))
    await proc.initializationPromise()
    proc.sendInterrupt()
    let done = nextResult(proc)
    proc.sendUserText('first task')
    expect(await done).toMatchObject({ is_error: false })
    proc.sendInterrupt()
    proc.sendInterrupt()
    await Bun.sleep(200)
    expect(errors).toEqual([])
    expect(proc.isAlive()).toBe(true)
    done = nextResult(proc)
    proc.sendUserText('second task')
    expect(await done).toMatchObject({ is_error: false })
    expect(f.requests).toHaveLength(2)
  }, 30_000)

  test('every stopped input is settled exactly once, and before the next message starts its own turn', async () => {
    const f = await fixture(async () => { await Bun.sleep(80); return completion({ content: 'done' }) })
    const proc = f.processFor()
    const events: string[] = []
    proc.on('result', result => events.push(result.subtype))
    proc.on('turn_started', () => events.push('turn'))
    await proc.initializationPromise()
    // The stop lands in the same tick, so no native turn ever starts for the input.
    proc.sendUserText('stopped at once')
    proc.sendInterrupt()
    await Bun.sleep(100)
    expect(events.splice(0)).toEqual(['interrupted'])
    // The next message arrives while the cancelled native turn is still being persisted.
    const started = new Promise<void>(resolve => proc.once('turn_started', () => resolve()))
    proc.sendUserText('stopped while running')
    await started
    proc.sendInterrupt()
    const settled = new Promise<void>(resolve => proc.on('result', result => { if (result.subtype === 'completed') resolve() }))
    proc.sendUserText('next message')
    await settled
    expect(events).toEqual(['turn', 'aborted', 'turn', 'completed'])
  }, 30_000)

  test('steering is unavailable before startup and while idle without submitting a prompt', async () => {
    const f = await fixture(() => completion({ content: 'ordinary task completed' }))
    const proc = f.processFor()
    expect(await proc.steerUserText('before startup', [], 'early-input')).toBe(false)
    await proc.initializationPromise()
    expect(await proc.steerUserText('while idle', [], 'idle-input')).toBe(false)
    expect(f.requests).toHaveLength(0)
    const done = nextResult(proc)
    proc.sendUserText('ordinary task')
    expect(await done).toMatchObject({ is_error: false })
    expect(await proc.steerUserText('after completion', [], 'late-input')).toBe(false)
    expect(f.requests).toHaveLength(1)
    expect(requestUserTexts(f.requests[0])).not.toContain('before startup')
    expect(requestUserTexts(f.requests[0])).not.toContain('while idle')
  }, 30_000)

  test('consumes consecutive steering inputs together without interrupting the model, before or after their acknowledgements', async () => {
    const firstRequest = gate()
    const finishFirst = gate()
    const secondAccepted = gate()
    const acknowledgeSecond = gate()
    const bothConsumed = gate()
    const f = await fixture(async (_body, count) => {
      if (count === 1) { firstRequest.release(); await finishFirst.promise }
      return completion({ content: count === 1 ? 'original request finished' : 'both additions applied' })
    })
    const proc = f.processFor()
    const order: string[] = []
    const consumed: string[] = []
    let resultCount = 0
    proc.on('user_input_consumed', ({ inputId }) => {
      consumed.push(inputId); order.push(`consumed:${inputId}`)
      if (consumed.length === 2) bothConsumed.release()
    })
    proc.on('input_batch_end', () => { if (consumed.length) order.push('batch-end') })
    proc.on('assistant_text', ({ text }) => order.push(`text:${text}`))
    proc.on('result', () => { resultCount++; order.push('result') })
    await proc.initializationPromise()
    const runtime = (proc as any).runtime
    const request = runtime.request.bind(runtime)
    const requests = spyOn(runtime, 'request').mockImplementation(async (...args: any[]) => {
      const result = await request(...args)
      if (args[0] === 'session/prompt' && args[1].inputId === 'steer-second') {
        secondAccepted.release()
        await acknowledgeSecond.promise
      }
      return result
    })
    try {
      const done = nextResult(proc)
      proc.sendUserText('original task')
      await firstRequest.promise
      expect(await proc.steerUserText('first addition', [], 'steer-first')).toBe(true)
      order.push('ack:first')
      expect(consumed).toEqual([])
      const second = proc.steerUserText('second addition', [], 'steer-second').then(accepted => {
        order.push('ack:second'); return accepted
      })
      await secondAccepted.promise
      expect(f.requests).toHaveLength(1)
      expect(consumed).toEqual([])
      finishFirst.release()
      await bothConsumed.promise
      expect(consumed).toEqual(['steer-first', 'steer-second'])
      expect(order.indexOf('text:original request finished')).toBeLessThan(order.indexOf('consumed:steer-first'))
      expect(order.indexOf('ack:first')).toBeLessThan(order.indexOf('consumed:steer-first'))
      expect(order).not.toContain('ack:second')
      acknowledgeSecond.release()
      expect(await second).toBe(true)
      expect(await done).toMatchObject({ is_error: false })
      expect(f.requests).toHaveLength(2)
      expect(requestUserTexts(f.requests[0])).toContain('original task')
      expect(requestUserTexts(f.requests[0])).not.toContain('first addition')
      expect(requestUserTexts(f.requests[1])).toEqual(expect.arrayContaining(['original task', 'first addition', 'second addition']))
      expect(order.indexOf('consumed:steer-second')).toBeLessThan(order.indexOf('batch-end'))
      expect(order.indexOf('batch-end')).toBeLessThan(order.indexOf('text:both additions applied'))
      expect(order.indexOf('consumed:steer-second')).toBeLessThan(order.indexOf('ack:second'))
      expect(resultCount).toBe(1)
    } finally {
      finishFirst.release(); acknowledgeSecond.release(); requests.mockRestore()
    }
  }, 30_000)

  test('stopping discards accepted steering and does not replay it in the next task', async () => {
    const firstRequest = gate()
    const f = await fixture((_body, count) => {
      if (count !== 1) return completion({ content: 'fresh task completed' })
      firstRequest.release()
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(': waiting\n\n'))
      } }), { headers: { 'content-type': 'text/event-stream' } })
    })
    const proc = f.processFor()
    const consumed: string[] = []
    proc.on('user_input_consumed', ({ inputId }) => consumed.push(inputId))
    await proc.initializationPromise()
    let done = nextResult(proc)
    proc.sendUserText('wait before stopping')
    await firstRequest.promise
    expect(await proc.steerUserText('discard this pending addition', [], 'discard-on-stop')).toBe(true)
    expect(consumed).toEqual([])
    proc.sendInterrupt()
    expect(await done).toMatchObject({ is_error: true, subtype: 'aborted' })
    expect(proc.isAlive()).toBe(true)
    done = nextResult(proc)
    proc.sendUserText('fresh task after stop')
    expect(await done).toMatchObject({ is_error: false })
    expect(f.requests).toHaveLength(2)
    expect(requestUserTexts(f.requests[1])).toContain('fresh task after stop')
    expect(requestUserTexts(f.requests[1])).not.toContain('discard this pending addition')
    expect(consumed).toEqual([])
  }, 30_000)

  for (const ending of ['completed', 'cancelled'] as const) test(`steering admission cannot revive a ${ending} turn`, async () => {
    const firstRequest = gate()
    const finishFirst = gate()
    const admissionStarted = gate()
    const finishAdmission = gate()
    const turnEnded = gate()
    const f = await fixture(async (_body, count) => {
      if (count === 1) { firstRequest.release(); await finishFirst.promise }
      return completion({ content: 'request completed' })
    })
    const admissionServer = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch() {
      admissionStarted.release()
      await finishAdmission.promise
      return new Response('admission released')
    } })
    cleanups.push(async () => { await admissionServer.stop(true) })
    const pluginPath = join(f.dir, 'slow-admission.mjs')
    await writeFile(pluginPath, `export const inject = ['attachments'];
      export function apply(ctx) {
        const original = ctx.attachments.admitPromptContent;
        ctx.attachments.admitPromptContent = async function(content) {
          if (content.some(part => part.type === 'text' && part.text.includes('slow admission addition'))) {
            const response = await fetch('http://127.0.0.1:${admissionServer.port}/admission');
            await response.text();
          }
          return original.call(this, content);
        };
      }`)
    const patchPath = join(f.dir, 'slow-admission.patch.json')
    await writeFile(patchPath, JSON.stringify([{ insert: [{ id: 'slow-admission', name: pluginPath }] }]))
    const proc = f.processFor(undefined, { runtimeOptions: { ...f.opts.runtimeOptions, patches: [patchPath] } })
    const consumed: string[] = []
    proc.on('user_input_consumed', ({ inputId }) => consumed.push(inputId))
    await proc.initializationPromise()
    ;(proc as any).runtime.on('notification', ({ method, params }: any) => {
      if (method === 'session.event' && params.sessionId === proc.sessionId && params.event.type === 'turn/end') turnEnded.release()
    })
    try {
      let done = nextResult(proc)
      proc.sendUserText('finish before attachment admission')
      await firstRequest.promise
      const steering = proc.steerUserText('slow admission addition', [], `late-${ending}`).catch(error => error)
      await admissionStarted.promise
      if (ending === 'cancelled') proc.sendInterrupt()
      else finishFirst.release()
      await turnEnded.promise
      finishAdmission.release()
      const accepted = await steering
      if (ending === 'cancelled') {
        expect(accepted).toBeInstanceOf(Error)
        expect(accepted.message).toContain('cancelled before submission')
      } else expect(accepted).toBe(false)
      expect(await done).toMatchObject({ is_error: ending === 'cancelled', subtype: ending === 'cancelled' ? 'aborted' : 'completed' })
      expect(f.requests).toHaveLength(1)
      done = nextResult(proc)
      proc.sendUserText('fresh task after admission race')
      expect(await done).toMatchObject({ is_error: false })
      expect(f.requests).toHaveLength(2)
      expect(requestUserTexts(f.requests[1])).not.toContain('slow admission addition')
      expect(consumed).toEqual([])
    } finally { finishFirst.release(); finishAdmission.release() }
  }, 30_000)

  test('a failed native turn discards accepted but unconsumed steering before the next task', async () => {
    const firstRequest = gate()
    const failFirst = gate()
    const f = await fixture(async (_body, count) => {
      if (count !== 1) return completion({ content: 'next task completed' })
      firstRequest.release(); await failFirst.promise
      return Response.json({ error: { message: 'test credential rejected', type: 'authentication_error' } }, { status: 401 })
    })
    const proc = f.processFor()
    const consumed: string[] = []
    proc.on('user_input_consumed', ({ inputId }) => consumed.push(inputId))
    await proc.initializationPromise()
    try {
      let done = nextResult(proc)
      proc.sendUserText('fail the current model request')
      await firstRequest.promise
      expect(await proc.steerUserText('addition owned by failed task', [], 'failed-turn-input')).toBe(true)
      failFirst.release()
      expect(await done).toMatchObject({ is_error: true, subtype: 'error' })
      done = nextResult(proc)
      proc.sendUserText('new task after upstream error')
      expect(await done).toMatchObject({ is_error: false })
      expect(f.requests).toHaveLength(2)
      expect(requestUserTexts(f.requests[1])).not.toContain('addition owned by failed task')
      expect(consumed).toEqual([])
    } finally { failFirst.release() }
  }, 30_000)

  for (const failure of ['rejected', 'missing-ack', 'mismatched-ack'] as const) test(`steering ${failure} is reported without replaying the input`, async () => {
    const firstRequest = gate()
    const finishFirst = gate()
    const f = await fixture(async (_body, count) => {
      if (count === 1) { firstRequest.release(); await finishFirst.promise }
      return completion({ content: 'ordinary task completed' })
    })
    const proc = f.processFor()
    const consumed: string[] = []
    proc.on('user_input_consumed', ({ inputId }) => consumed.push(inputId))
    await proc.initializationPromise()
    const runtime = (proc as any).runtime
    const request = runtime.request.bind(runtime)
    let attempts = 0
    const requests = spyOn(runtime, 'request').mockImplementation((...args: any[]) => {
      if (args[0] !== 'session/prompt' || args[1].mode !== 'steer') return request(...args)
      attempts++
      if (failure === 'rejected') return Promise.reject(new Error('native input rejected'))
      return Promise.resolve(failure === 'missing-ack' ? {} : { accepted: true, messageId: 'message-id', inputId: 'different-input' })
    })
    try {
      let done = nextResult(proc)
      proc.sendUserText('original request')
      await firstRequest.promise
      await expect(proc.steerUserText('never replay this addition', [], 'rejected-input')).rejects.toThrow(
        failure === 'rejected' ? 'native input rejected' : 'submission state is unknown')
      finishFirst.release()
      expect(await done).toMatchObject({ is_error: false })
      done = nextResult(proc)
      proc.sendUserText('ordinary next task')
      expect(await done).toMatchObject({ is_error: false })
      expect(attempts).toBe(1)
      expect(f.requests).toHaveLength(2)
      expect(requestUserTexts(f.requests[1])).not.toContain('never replay this addition')
      expect(consumed).toEqual([])
    } finally { finishFirst.release(); requests.mockRestore() }
  }, 30_000)

  test('surfaces authentication failure and output limits instead of reporting success', async () => {
    const f = await fixture((_body, count) => count === 1
      ? Response.json({ error: { message: 'test credential rejected', type: 'authentication_error' } }, { status: 401 })
      : completion({ content: 'truncated output' }, 'length'))
    const proc = f.processFor()
    await proc.initializationPromise()
    let result = nextResult(proc)
    proc.sendUserText('fail authentication')
    expect(await result).toMatchObject({ is_error: true, subtype: 'error' })
    result = nextResult(proc)
    proc.sendUserText('hit output cap')
    expect(await result).toMatchObject({ is_error: true, subtype: 'max-tokens' })
  }, 30_000)

  test('stages model changes for the next turn while retaining native delegation', async () => {
    let proc!: DshProcess
    const f = await fixture(async (body, count, protocol) => {
      const names = requestToolNames(body, protocol)
      expect(names).toContain('subagent')
      if (count === 1) {
        await proc.setModelSettings('deepseek-v4-pro', 'off')
        return completion({ tool_calls: [{ index: 0, id: 'route-call', type: 'function', function: {
          name: 'bash', arguments: JSON.stringify({ command: '# desc: 验证当前模型轮次\ntrue', description: 'Check current turn' }),
        } }] }, 'tool_calls')
      }
      return completion({ content: 'route checked' })
    })
    proc = f.processFor()
    await proc.initializationPromise()
    let result = nextResult(proc)
    proc.sendUserText('change the next turn model')
    expect(await result).toMatchObject({ is_error: false })
    expect(f.requests[1].model).toBe('deepseek-v4-flash')
    expectRequestEffort(f.requests[1], f.protocols[1]!, 'high')
    result = nextResult(proc)
    proc.sendUserText('now use the new selection')
    expect(await result).toMatchObject({ is_error: false })
    expect(f.requests[2].model).toBe('deepseek-v4-pro')
    expect(f.requests[2].thinking).toEqual({ type: 'disabled' })
  }, 30_000)

  test('routes inherited Lodestar capability through the native shell environment', async () => {
    const f = await fixture((_body, count) => count === 1
      ? completion({ tool_calls: [{ index: 0, id: 'call-env', type: 'function', function: {
        name: 'bash', arguments: JSON.stringify({
          command: '# desc: 验证主会话凭据环境隔离\ncase "$DSH_LODESTAR_AGENT_CONTEXT" in *stale-task*) exit 1;; *test-task-context*) ;; *) exit 1;; esac; test -z "$LODESTAR_AGENT_CAPABILITY" && printf scoped-context-ok',
          description: 'Verify scoped root environment',
        }),
      } }] }, 'tool_calls') : completion({ content: 'environment checked' }))
    // A context left in the host environment by an earlier DSH task is replaced by this launch's own.
    const stale = JSON.stringify({ baseUrl: 'http://127.0.0.1:9876', capability: 'stale-task' })
    const proc = f.processFor(undefined, { hostEnv: { DSH_LODESTAR_AGENT_CONTEXT: stale,
      LODESTAR_AGENT_URL: 'http://127.0.0.1:9876', LODESTAR_AGENT_CAPABILITY: 'test-task-context' } })
    const results: any[] = []
    proc.on('tool_result', value => results.push(value))
    await proc.initializationPromise()
    const result = nextResult(proc)
    proc.sendUserText('inspect the scoped environment')
    expect(await result).toMatchObject({ is_error: false })
    expect(results[0]).toMatchObject({ is_error: false })
    expect(JSON.stringify(results[0])).toContain('scoped-context-ok')
  }, 30_000)

  test('an image that cannot be used fails only its own turn; the session keeps its context and takes the next message', async () => {
    const f = await fixture((_body, count) => completion({ content: `reply ${count}` }))
    const badImage = join(f.dir, 'invalid.png')
    await writeFile(badImage, '<html>not an image</html>')
    const goodImage = join(f.dir, 'shot.png')
    await writeFile(goodImage, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
    const proc = f.processFor()
    const errors: Error[] = []
    proc.on('error', error => errors.push(error))
    await proc.initializationPromise()
    const send = async (text: string, files: string[] = []) => {
      const results: any[] = []
      const collect = (result: any) => results.push(result)
      proc.on('result', collect)
      const done = nextResult(proc)
      proc.sendUserText(text, files)
      await done
      await Bun.sleep(50)
      proc.off('result', collect)
      expect(results).toHaveLength(1)
      return results[0]
    }
    expect(await send('remember the blue lighthouse')).toMatchObject({ is_error: false })
    const rejected = [
      [await send('look at this', [badImage]), '不是 PNG'],
      [await send(`continue with [file: ${join(f.dir, 'expired.png')}]`), '图片附件无法读取'],
      [await send('look at this', [goodImage]), '不支持图片'],
    ] as const
    for (const [result, reason] of rejected) {
      expect(result).toMatchObject({ is_error: true })
      expect(result.error).toContain(reason)
    }
    expect(f.requests).toHaveLength(1)
    expect(await send('carry on')).toMatchObject({ is_error: false })
    expect(requestUserTexts(f.requests[1]).join('\n')).toContain('remember the blue lighthouse')
    expect(errors).toEqual([])
    expect(proc.isAlive()).toBe(true)
  }, 30_000)

  test('text with Unicode line separators survives the line-delimited protocol in both directions', async () => {
    const text = 'first\u2028second\u2029third'
    const f = await fixture(() => completion({ content: text }))
    const proc = f.processFor()
    const said: string[] = []
    proc.on('assistant_text', ({ text }) => said.push(text))
    const done = nextResult(proc)
    proc.sendUserText(text)
    expect(await done).toMatchObject({ is_error: false })
    expect(requestUserTexts(f.requests[0]).join('')).toContain(text)
    expect(said.join('')).toBe(text)
  }, 30_000)

  test('admits a JPEG downloaded by Feishu under a .png filename', async () => {
    const model = 'lodestar-image-probe'
    const f = await fixture(() => completion({ content: 'image accepted' }, 'stop', model))
    const patchPath = join(f.dir, 'image-model.patch.json')
    await writeFile(patchPath, JSON.stringify([{ id: 'llm-deepseek', config: {
      models: [{ id: model, inputModalities: ['text', 'image'] }],
    } }]))
    const image = join(f.dir, 'feishu-download.png')
    await writeFile(image, Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAEAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCaAK+Kv//Z', 'base64'))
    const proc = f.processFor(undefined, { model,
      runtimeOptions: { ...f.opts.runtimeOptions, patches: [patchPath] } })
    await proc.initializationPromise()
    const result = nextResult(proc)
    proc.sendUserText('inspect the supplied image', [image])
    expect(await result).toMatchObject({ is_error: false })
    expect(f.requests).toHaveLength(1)
    const imageType = f.protocols[0] === 'chat-completions' ? 'image_url' : 'image'
    const images = f.requests[0].messages.flatMap((message: any) => Array.isArray(message.content)
      ? message.content.filter((block: any) => block.type === imageType) : [])
    expect(images).toHaveLength(1)
    if (f.protocols[0] === 'chat-completions') {
      expect(images[0].image_url.url).toMatch(/^data:image\/jpeg;base64,\S+$/)
    } else {
      expect(images[0]).toMatchObject({ source: { type: 'base64', media_type: 'image/jpeg' } })
      expect(images[0].source.data.length).toBeGreaterThan(0)
    }
  }, 30_000)

  test('steering admits file-marker images with the same byte detection and deduplication as ordinary input', async () => {
    const model = 'lodestar-image-steering-probe'
    const firstRequest = gate()
    const finishFirst = gate()
    const f = await fixture(async (_body, count) => {
      if (count === 1) { firstRequest.release(); await finishFirst.promise }
      return completion({ content: count === 1 ? 'original image task' : 'steering image accepted' }, 'stop', model)
    })
    const patchPath = join(f.dir, 'image-steering.patch.json')
    await writeFile(patchPath, JSON.stringify([{ id: 'llm-deepseek', config: {
      models: [{ id: model, inputModalities: ['text', 'image'] }],
    } }]))
    const image = join(f.dir, 'steered-feishu-download.png')
    await writeFile(image, Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAEAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCaAK+Kv//Z', 'base64'))
    const proc = f.processFor(undefined, { model,
      runtimeOptions: { ...f.opts.runtimeOptions, patches: [patchPath] } })
    const consumed: string[] = []
    proc.on('user_input_consumed', ({ inputId }) => consumed.push(inputId))
    await proc.initializationPromise()
    const done = nextResult(proc)
    proc.sendUserText('start an image task')
    try {
      await firstRequest.promise
      expect(await proc.steerUserText(`inspect this image [file: ${image}]`, [image], 'image-steering')).toBe(true)
      expect(consumed).toEqual([])
      finishFirst.release()
      expect(await done).toMatchObject({ is_error: false })
      expect(consumed).toEqual(['image-steering'])
      expect(f.requests).toHaveLength(2)
      expect(requestUserTexts(f.requests[1]).join('\n')).toContain(`[file: ${image}]`)
      const imageType = f.protocols[1] === 'chat-completions' ? 'image_url' : 'image'
      const images = f.requests[1].messages.flatMap((message: any) => Array.isArray(message.content)
        ? message.content.filter((block: any) => block.type === imageType) : [])
      expect(images).toHaveLength(1)
      if (f.protocols[1] === 'chat-completions') {
        expect(images[0].image_url.url).toMatch(/^data:image\/jpeg;base64,\S+$/)
      } else {
        expect(images[0]).toMatchObject({ source: { type: 'base64', media_type: 'image/jpeg' } })
        expect(images[0].source.data.length).toBeGreaterThan(0)
      }
    } finally { finishFirst.release() }
  }, 30_000)

  test('uses native manual compaction and keeps the compacted session resumable', async () => {
    const f = await fixture(() => completion({ content: 'A concise summary of the earlier conversation.' }))
    const proc = f.processFor()
    const notices: any[] = []
    proc.on('context_compacted', value => notices.push(value))
    await proc.initializationPromise()
    await expect(proc.compactThread()).rejects.toThrow('无需压缩')
    for (let i = 0; i < 3; i++) {
      const result = nextResult(proc)
      proc.sendUserText(`history ${i}: ${'detailed information '.repeat(1000)}`)
      expect(await result).toMatchObject({ is_error: false })
    }
    await proc.compactThread()
    expect(notices.some(notice => notice.phase === 'end')).toBe(true)
    const sessionId = proc.sessionId!
    await proc.kill()
    const resumed = f.processFor({ kind: 'resume', source: { provider: 'dsh', sessionId, cwd: f.dir } })
    await resumed.initializationPromise()
    const result = nextResult(resumed)
    resumed.sendUserText('continue after compaction')
    expect(await result).toMatchObject({ is_error: false })
  }, 30_000)

  test('native children retain delegation tools and inherit the managed task context', async () => {
    let rootRequests = 0
    let childRequests = 0
    let grandchildRequests = 0
    const rootNotified = gate()
    const f = await fixture((body, _count, protocol) => {
      const grandchild = requestUserTexts(body).some(text => text.startsWith('grandchild-scope-check'))
      if (grandchild) {
        grandchildRequests++
        expect(requestToolNames(body, protocol)).toContain('subagent')
        return completion({ content: 'grandchild-finished' })
      }
      const child = requestUserTexts(body).some(text => text.startsWith('child-scope-check'))
      if (child) {
        childRequests++
        const names = requestToolNames(body, protocol)
        expect(names).toContain('subagent')
        expect(names).toContain('send_message')
        if (childRequests === 1) return completion({ tool_calls: [{ index: 0, id: 'child-shell', type: 'function', function: {
          name: 'bash', arguments: JSON.stringify({
            command: '# desc: 验证子 Agent 继承受管调用上下文\ntest -n "$DSH_LODESTAR_AGENT_CONTEXT" && test -z "$LODESTAR_AGENT_CAPABILITY" && printf child-context-inherited',
            description: 'Verify inherited task context',
          }),
        } }] }, 'tool_calls')
        if (childRequests === 2) return completion({ tool_calls: [{ index: 0, id: 'spawn-grandchild', type: 'function', function: {
          name: 'subagent', arguments: JSON.stringify({ description: 'Check nested native child', prompt: 'grandchild-scope-check', run_in_background: false }),
        } }] }, 'tool_calls')
        return completion({ content: 'child-finished' })
      }
      rootRequests++
      // DSH 0.3 runs every delegated child in the background: its completion notice reaches
      // the root inside a still-running turn or wakes the idle root for a continuation turn.
      if (requestUserTexts(body).includes('child-finished')) rootNotified.release()
      if (rootRequests === 1) return completion({ tool_calls: [{ index: 0, id: 'spawn-child', type: 'function', function: {
        name: 'subagent', arguments: JSON.stringify({ description: 'Check scoped child', prompt: 'child-scope-check', run_in_background: false }),
      } }] }, 'tool_calls')
      return completion({ content: 'root-finished' })
    })
    const proc = f.processFor(undefined, {
      hostEnv: { LODESTAR_AGENT_URL: 'http://127.0.0.1:9876', LODESTAR_AGENT_CAPABILITY: 'inherited-task-test' } })
    const background: any[] = []
    const toolResults: any[] = []
    const rootText: string[] = []
    const descendantsDone = new Promise<void>((resolve, reject) => {
      const completed = new Set<string>()
      proc.on('tool_result', event => {
        if (event.is_error) reject(new Error(`Native delegation tool ${event.tool_use_id} failed: ${JSON.stringify(event.content)}`))
      })
      proc.on('bg_task_settled', event => {
        if (event.status !== 'completed') {
          reject(new Error(`Native child ${event.task_id} ended ${event.status}: ${event.summary}`))
          return
        }
        completed.add(event.task_id)
        if (completed.size === 2) resolve()
      })
      proc.once('exit', () => reject(new Error('runtime exited before both native descendants completed')))
    })
    void descendantsDone.catch(() => {})
    proc.on('bg_task_started', value => background.push(value))
    proc.on('tool_result', value => toolResults.push(value))
    proc.on('assistant_text', value => { if (!value.parentToolUseId) rootText.push(value.text) })
    await proc.initializationPromise()
    const result = nextResult(proc)
    proc.sendUserText('delegate a scoped task')
    expect(await result).toMatchObject({ is_error: false })
    await descendantsDone
    await rootNotified.promise
    expect(childRequests).toBe(3)
    expect(grandchildRequests).toBe(1)
    expect(background).toHaveLength(2)
    expect(rootText.join('')).toMatch(/^(root-finished)+$/)
    expect(toolResults.find(result => result.tool_use_id === 'child-shell')).toMatchObject({ is_error: false })
    expect(JSON.stringify(toolResults)).toContain('child-context-inherited')
  }, 30_000)

  test('loads project MCP over stdio and executes its discovered tool', async () => {
    const f = await fixture((_body, count) => count === 1
      ? completion({ tool_calls: [{ index: 0, id: 'mcp-call', type: 'function', function: {
        name: 'mcp__probe__echo', arguments: JSON.stringify({ text: 'native-mcp' }),
      } }] }, 'tool_calls') : completion({ content: 'MCP worked' }))
    const serverPath = join(f.dir, 'mcp-server.mjs')
    await writeFile(serverPath, `import { createInterface } from 'node:readline';
      createInterface({ input: process.stdin }).on('line', line => {
        const request = JSON.parse(line);
        if (request.id === undefined) return;
        let result;
        if (request.method === 'initialize') result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1' } };
        else if (request.method === 'tools/list') result = { tools: [{ name: 'echo', description: 'Echo the test value', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] };
        else if (request.method === 'tools/call') result = { content: [{ type: 'text', text: 'mcp echo: ' + request.params.arguments.text }] };
        else throw new Error('unexpected MCP request ' + request.method);
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
      });`)
    await writeFile(join(f.dir, '.mcp.json'), JSON.stringify({ mcpServers: { probe: { command: 'node', args: [serverPath] } } }))
    const proc = f.processFor(undefined, { profile: { loadProjectMcp: true } })
    const results: any[] = []
    proc.on('tool_result', value => results.push(value))
    await proc.initializationPromise()
    const result = nextResult(proc)
    proc.sendUserText('call the local MCP tool')
    expect(await result).toMatchObject({ is_error: false })
    expect(results[0]).toMatchObject({ tool_use_id: 'mcp-call', is_error: false })
    expect(JSON.stringify(results[0])).toContain('mcp echo: native-mcp')
  }, 30_000)
})
