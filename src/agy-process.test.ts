import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AGY_COMPACT_INTERRUPTED,
  AGY_COMPACT_STOPPED,
  AGY_FORK_UNSUPPORTED,
  AgyProcess,
  agyArgs,
  agyCompactArgs,
  agyPromptWithFiles,
  agyPromptWithInstructions,
  agyUsage,
  agyUserLine,
  normalizeAgyTool,
  type AgySpawnOptions,
} from './agy-process'
import { fakeAgyCase, writeFakeAgy, type FakeAgyLogEntry } from './agy-test-fake'
import { agyFailureText, agyStderrTail } from './agy'
import { NothingToCompactError } from './agent-process'

const root = mkdtempSync(join(tmpdir(), 'lodestar-agy-process-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const FAKE = writeFakeAgy(root)

const TIMING = { startupGraceMs: 300, interruptGraceMs: 1_500, stopGraceMs: 500, closeAfterExitMs: 300, deferredExitMs: 300 }

type FakeLog = FakeAgyLogEntry

let counter = 0
const fakeCase = (spec: object) => fakeAgyCase(root, `case-${++counter}`, spec)

const running: AgyProcess[] = []
afterEach(async () => {
  for (const proc of running.splice(0)) await proc.kill(1_000).then(() => undefined, () => undefined)
})

type Recorded = Array<[string, any]>
const EVENTS = ['init', 'turn_started', 'assistant_text', 'assistant_block_stop', 'tool_use', 'tool_result',
  'token_usage', 'result', 'exit', 'error']

function launch(spec: object, opts: Partial<AgySpawnOptions> = {}, extraEnv: Record<string, string> = {}) {
  const fake = fakeCase(spec)
  const proc = new AgyProcess({
    workDir: fake.dir, tokenSourceId: 'agy', command: FAKE,
    model: 'gemini-4-neon', effort: 'xhigh', modelSlug: 'gemini-4-neon-xhigh',
    resolveModelSlug: (model, effort) => effort === 'default' ? model : `${model}-${effort}`,
    hostEnv: { ...fake.env, ...extraEnv }, timing: TIMING,
    ...opts,
  })
  running.push(proc)
  const events: Recorded = []
  for (const name of EVENTS) proc.on(name, (payload: unknown) => events.push([name, payload]))
  return { proc, fake, events }
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const named = (events: Recorded, name: string) => events.filter(([event]) => event === name).map(([, payload]) => payload)
const spawnsOf = (log: FakeLog[]) => log.filter(entry => entry.type === 'spawn')
const promptsOf = (log: FakeLog[]) => log.filter(entry => entry.type === 'stdin').map(entry => entry.message.message.content as string)
const settle = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error)
const step = (index: number, fields: Record<string, unknown>) =>
  ({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: index, ...fields } })

describe('AgyProcess launch and init', () => {
  test('spawns stream-json mode with the exact catalog slug, auto-approval, no --effort, and a scrubbed environment', async () => {
    const { proc, fake } = launch({ turns: [{}] }, {}, { GEMINI_API_KEY: 'user-key', LODESTAR_DATA_DIR: '/private', FEISHU_APP_SECRET: 'secret' })
    proc.sendInitialize()
    await proc.initializationPromise()
    await waitFor(() => spawnsOf(fake.log()).length === 1)
    const [spawn] = spawnsOf(fake.log())
    // 不带 -p：实测 1.5.19 的 -p 会把紧跟的 --input-format 当作提示词。
    expect(spawn!.argv).toEqual(['--input-format', 'stream-json', '--output-format', 'stream-json',
      '--dangerously-skip-permissions', '--disable-slash-commands', '--model', 'gemini-4-neon-xhigh'])
    expect(spawn!.argv).not.toContain('--effort')
    expect(spawn!.argv).not.toContain('--conversation')
    // agy 的 API Key 原样可见；Lodestar 宿主变量不进入 Agent 进程。
    expect(spawn!.env).toMatchObject({ GEMINI_API_KEY: 'user-key', LODESTAR_DATA_DIR: null, FEISHU_APP_SECRET: null })
    expect(agyArgs('gemini-4-neon-xhigh', 'conv-9').slice(-2)).toEqual(['--conversation', 'conv-9'])
  })

  test('an init emitted before the first prompt marks the process ready with the conversation id', async () => {
    const { proc, events } = launch({ conversationId: 'conv-early', turns: [{}] }, { timing: { ...TIMING, startupGraceMs: 5_000 } })
    proc.sendInitialize()
    const started = Date.now()
    await proc.initializationPromise()
    expect(Date.now() - started).toBeLessThan(4_000)
    // 新会话在第一条输入前不公布会话 ID（agy 可能还没落盘，不能当续接点）。
    expect(proc.sessionId).toBeNull()
    expect(named(events, 'init')).toEqual([{ session_id: null, raw: expect.objectContaining({ permission_mode: 'always-proceed' }) }])
    expect(proc.resumedSessionId).toBeNull()
    proc.sendUserText('一')
    expect(proc.sessionId).toBe('conv-early')
  })

  test('an init that only arrives with the first prompt: ready after the grace window, then the turn identifies the conversation', async () => {
    const { proc, events } = launch({ initAtStart: false, conversationId: 'conv-late', turns: [{}] })
    proc.sendInitialize()
    await proc.initializationPromise()
    expect(proc.sessionId).toBeNull()
    expect(named(events, 'init')).toEqual([])
    proc.sendUserText('你好')
    await waitFor(() => named(events, 'result').length === 1)
    // 先替原生 init 标出这一轮（Session 据此开卡），原生 init 到达后携带会话 ID 再发一次。
    expect(named(events, 'init').map(init => init.session_id)).toEqual([null, 'conv-late'])
    expect(proc.sessionId).toBe('conv-late')
  })

  test('resume passes --conversation and reports the saved conversation before init', async () => {
    const fake = fakeCase({ turns: [{}] })
    const { proc } = launch({}, {
      workDir: fake.dir, hostEnv: fake.env,
      launch: { kind: 'resume', source: { provider: 'agy', sessionId: 'conv-saved', cwd: fake.dir } },
    })
    expect(proc.resumedSessionId).toBe('conv-saved')
    expect(proc.launchKind).toBe('resume')
    proc.sendInitialize()
    await proc.initializationPromise()
    expect(spawnsOf(fake.log())[0]!.argv!.slice(-2)).toEqual(['--conversation', 'conv-saved'])
    expect(proc.sessionId).toBe('conv-saved')
  })

  test('a resumed CLI that reports another conversation is stopped instead of silently switching', async () => {
    const fake = fakeCase({ initConversationId: 'conv-other', turns: [{}] })
    const { proc, events } = launch({}, {
      workDir: fake.dir, hostEnv: fake.env,
      launch: { kind: 'resume', source: { provider: 'agy', sessionId: 'conv-saved', cwd: fake.dir } },
    })
    proc.sendInitialize()
    const error = await settle(proc.initializationPromise())
    expect(String(error)).toContain('会话不一致')
    expect(proc.sessionId).toBeNull()
    await proc.kill(1_000)
    expect(named(events, 'exit')).toHaveLength(1)
  })

  test('a fork launch is refused with the reason agy itself gives: no /fork or /rewind headlessly and no ACP fork capability', () => {
    const fake = fakeCase({})
    expect(() => new AgyProcess({
      workDir: fake.dir, tokenSourceId: 'agy', command: FAKE, model: 'm', effort: 'default', modelSlug: 'm-x',
      resolveModelSlug: () => undefined,
      launch: { kind: 'fork', source: { provider: 'agy', sessionId: 'conv-1', cwd: fake.dir } },
    })).toThrow(AGY_FORK_UNSUPPORTED)
    expect(AGY_FORK_UNSUPPORTED).toContain('/fork')
    expect(AGY_FORK_UNSUPPORTED).toContain('/rewind')
    expect(AGY_FORK_UNSUPPORTED).toContain('ACP')
  })
})

describe('AgyProcess stream mapping', () => {
  test('streams text deltas in order and closes the block on DONE; a short reply is a single DONE', async () => {
    const { proc, events } = launch({ turns: [
      { events: [
        step(0, { step_type: 'user_input', state: 'DONE' }),
        step(1, { step_type: 'agent_response', state: 'ACTIVE', text_delta: '正在' }),
        step(1, { step_type: 'agent_response', state: 'ACTIVE', text_delta: '检查' }),
        step(1, { step_type: 'agent_response', state: 'DONE', text_delta: '。\n', duration_seconds: 1.2 }),
      ] },
      { events: [step(0, { step_type: 'agent_response', state: 'DONE', text_delta: 'apple\n' })] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('第一轮')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'assistant_text').map(event => event.text)).toEqual(['正在', '检查', '。\n'])
    expect(named(events, 'assistant_text').every(event => event.parentToolUseId === null)).toBe(true)
    expect(named(events, 'assistant_block_stop')).toHaveLength(1)
    const order = events.map(([name]) => name).filter(name => name !== 'init' && name !== 'token_usage')
    expect(order).toEqual(['turn_started', 'assistant_text', 'assistant_text', 'assistant_text', 'assistant_block_stop', 'result'])
    proc.sendUserText('第二轮')
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'assistant_text').at(-1).text).toBe('apple\n')
    expect(named(events, 'assistant_block_stop')).toHaveLength(2)
  })

  test('maps tool steps to tool_use/tool_result, renders run_command as a shell command and keeps tool errors', async () => {
    const { proc, events } = launch({ turns: [{ events: [
      step(1, { step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: '# desc: 查看文件\nls -la', Cwd: '/repo' } } }),
      step(1, { step_type: 'tool', state: 'DONE', tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: '# desc: 查看文件\nls -la', Cwd: '/repo' }, output: 'a.txt\r\n' } }),
      step(2, { step_type: 'tool', state: 'DONE', tool_name: 'view_file',
        tool_info: { name: 'view_file', parameters: { AbsolutePath: '/repo/missing.ts' }, error: { type: 'NotFound', message: 'no such file' } } }),
      step(3, { step_type: 'tool', state: 'ACTIVE', tool_name: 'grep_search', tool_info: { name: 'grep_search', parameters: { Query: 'needle' } } }),
      step(3, { step_type: 'tool', state: 'DONE', tool_name: 'grep_search', tool_info: { name: 'grep_search', parameters: { Query: 'needle' }, output: { matches: 0 } } }),
    ] }] })
    proc.sendInitialize()
    proc.sendUserText('看看目录')
    await waitFor(() => named(events, 'result').length === 1)
    const uses = named(events, 'tool_use')
    expect(uses.map(use => use.name)).toEqual(['Bash', 'Read', 'grep_search'])
    expect(uses[0]).toMatchObject({ id: 'agy:1:1', parentToolUseId: null, input: { command: '# desc: 查看文件\nls -la', cwd: '/repo' } })
    expect(uses[1].input.file_path).toBe('/repo/missing.ts')
    expect(new Set(uses.map(use => use.id)).size).toBe(3)
    const toolResults = named(events, 'tool_result')
    expect(toolResults[0]).toEqual({ tool_use_id: 'agy:1:1', content: 'a.txt\r\n', is_error: false, parentToolUseId: null })
    expect(toolResults[1]).toMatchObject({ tool_use_id: 'agy:1:2', is_error: true })
    expect(toolResults[1].content).toContain('NotFound: no such file')
    expect(JSON.parse(toolResults[2].content)).toEqual({ matches: 0 })
  })

  test('per-turn usage is the delta of the cumulative session usage; lastTotalUsage stays cumulative', async () => {
    const { proc, events } = launch({ turns: [{}, {}] })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    expect(proc.lastUsage).toEqual({ input_tokens: 1000, cache_read_input_tokens: 400, output_tokens: 100, reasoning_output_tokens: 40, total_tokens: 1100 })
    proc.sendUserText('二')
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'result')[1].usage).toEqual({ input_tokens: 1000, cache_read_input_tokens: 400, output_tokens: 100, reasoning_output_tokens: 40, total_tokens: 1100 })
    expect(proc.lastTotalUsage).toEqual({ input_tokens: 2000, cache_read_input_tokens: 800, output_tokens: 200, reasoning_output_tokens: 80, total_tokens: 2200 })
    expect(named(events, 'token_usage').at(-1)).toMatchObject({ totalUsage: proc.lastTotalUsage, contextWindow: null })
    expect(proc.lastResult).toMatchObject({ subtype: 'success', is_error: false, num_turns: 1 })
    expect(named(events, 'result')[1]).toMatchObject({ subtype: 'success', is_error: false, checkpoint: null })
  })

  test('a DONE step that repeats the whole streamed text is not written twice', async () => {
    const step = (state: string, text: string) => ({ event: 'step_update', step_update: {
      conversation_id: 'conv-1', step_index: 0, state, step_type: 'agent_response', text_delta: text } })
    const { proc, events } = launch({ turns: [
      { events: [step('ACTIVE', 'Hello '), step('ACTIVE', 'world.'), step('DONE', 'Hello world.')] },
      { events: [step('ACTIVE', 'Part one, '), step('DONE', 'part two.')] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'assistant_text').map(event => event.text).join('')).toBe('Hello world.')
    proc.sendUserText('二')
    await waitFor(() => named(events, 'result').length === 2)
    // DONE 只带最后一段时照常追加。
    expect(named(events, 'assistant_text').slice(-2).map(event => event.text).join('')).toBe('Part one, part two.')
    expect(named(events, 'assistant_block_stop')).toHaveLength(2)
  })

  test('a turn without streamed text shows result.response before the result; streamed text is not repeated', async () => {
    const { proc, events } = launch({ turns: [
      { result: { response: '只在 result 里给出的回答' } },
      { events: [{ event: 'step_update', step_update: { conversation_id: 'conv-1', step_index: 0, state: 'DONE',
        step_type: 'agent_response', text_delta: '流式正文' } }], result: { response: '流式正文' } },
    ] })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    expect(events.map(([name]) => name).filter(name => ['assistant_text', 'assistant_block_stop', 'result'].includes(name)))
      .toEqual(['assistant_text', 'assistant_block_stop', 'result'])
    expect(named(events, 'assistant_text')[0].text).toBe('只在 result 里给出的回答')
    proc.sendUserText('二')
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'assistant_text').map(event => event.text)).toEqual(['只在 result 里给出的回答', '流式正文'])
  })

  test('after a respawn, per-conversation counters are diffed against the previous process; a resumed process without a baseline reports MISS', async () => {
    const raw = (input: number, output: number, thinking: number, cached: number) =>
      ({ input_tokens: input, output_tokens: output, thinking_tokens: thinking, cache_read_tokens: cached, total_tokens: input + output })
    const { proc, events } = launch({ spawns: [
      { conversationId: 'conv-u', turns: [{ result: { num_turns: 1, usage: raw(1000, 100, 40, 400) } }, { waitForSigint: 'exit' }] },
      { turns: [{ result: { num_turns: 3, usage: raw(2500, 250, 90, 1400) } }] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    proc.sendUserText('二')
    await waitFor(() => named(events, 'turn_started').length === 2)
    await new Promise(resolve => setTimeout(resolve, 50))
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 2)
    proc.sendUserText('三')
    await waitFor(() => named(events, 'result').length === 3)
    expect(proc.lastUsage).toEqual({ input_tokens: 1500, cache_read_input_tokens: 1000, output_tokens: 150, reasoning_output_tokens: 50, total_tokens: 1650 })
    expect(proc.lastTotalUsage).toEqual({ input_tokens: 2500, cache_read_input_tokens: 1400, output_tokens: 250, reasoning_output_tokens: 90, total_tokens: 2750 })

    const fake = fakeCase({ turns: [{ result: { num_turns: 4, usage: raw(9000, 900, 300, 6000) } }] })
    const resumed = new AgyProcess({
      workDir: fake.dir, tokenSourceId: 'agy', command: FAKE, model: 'gemini-4-neon', effort: 'xhigh', modelSlug: 'gemini-4-neon-xhigh',
      resolveModelSlug: () => undefined, hostEnv: fake.env, timing: TIMING,
      launch: { kind: 'resume', source: { provider: 'agy', sessionId: 'conv-saved', cwd: fake.dir } },
    })
    running.push(resumed)
    const results: any[] = []
    resumed.on('result', payload => results.push(payload))
    resumed.sendInitialize()
    resumed.sendUserText('续')
    await waitFor(() => results.length === 1)
    expect(results[0].usage).toBeNull()
    expect(resumed.lastUsage).toBeNull()
  })

  test('stop while a prompt waits for the old process to exit settles that prompt as interrupted; the next turn keeps its own result', async () => {
    const { proc, fake, events } = launch({ spawns: [{ conversationId: 'conv-q', stdinCloseExitDelayMs: 800, turns: [{}] }, { turns: [{}] }] })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    await proc.setModelSettings('gemini-4-carbon', 'low')
    proc.sendUserText('二') // 旧进程正在退出（换模型），这条还排在宿主一侧
    expect(proc.hasPendingNativeTurn()).toBe(false)
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'result')[1]).toMatchObject({ is_error: true, subtype: 'interrupted', usage: null })
    proc.sendUserText('三')
    await waitFor(() => named(events, 'result').length === 3)
    expect(named(events, 'result')[2]).toMatchObject({ is_error: false, subtype: 'success' })
    const spawned = spawnsOf(fake.log())
    expect(spawned).toHaveLength(2)
    expect(spawned[1]!.argv!.slice(-4)).toEqual(['--model', 'gemini-4-carbon-low', '--conversation', 'conv-q'])
    expect(fake.log().filter(entry => entry.type === 'stdin').map(entry => entry.message.message.content)).toEqual(['一', '三'])
  })

  test('a CLI that exits well after its INTERRUPTED result is still treated as interrupted; the next message resumes the conversation', async () => {
    const { proc, fake, events } = launch({ spawns: [{ conversationId: 'conv-late', turns: [{ waitForSigint: true, exitAfterInterruptMs: 600 }] }, { turns: [{}] }] })
    proc.sendInitialize()
    proc.sendUserText('长任务')
    await waitFor(() => named(events, 'turn_started').length === 1)
    await new Promise(resolve => setTimeout(resolve, 50))
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'result')[0]).toMatchObject({ is_error: true, subtype: 'interrupted' })
    // CLI 在 result 之后 600ms 才退出：被打断的进程已退役，不再复用，它的退出不算异常。
    await new Promise(resolve => setTimeout(resolve, 900))
    expect(named(events, 'exit')).toEqual([])
    expect(named(events, 'error')).toEqual([])
    expect(proc.isAlive()).toBe(true)
    proc.sendUserText('继续')
    await waitFor(() => named(events, 'result').length === 2)
    expect(spawnsOf(fake.log())[1]!.argv!.slice(-2)).toEqual(['--conversation', 'conv-late'])
  })

  test('a fresh conversation is not published as resumable before its first prompt', async () => {
    const { proc, events } = launch({ conversationId: 'conv-fresh', turns: [{}] })
    proc.sendInitialize()
    await waitFor(() => named(events, 'init').length === 1)
    expect(proc.sessionId).toBeNull()
    expect(proc.isConversationResumable()).toBe(false)
    expect(named(events, 'init')[0].session_id).toBeNull()
    proc.sendUserText('一')
    expect(proc.sessionId).toBe('conv-fresh')
    expect(named(events, 'turn_started')[0].thread_id).toBe('conv-fresh')
    await waitFor(() => named(events, 'result').length === 1)
    expect(proc.isConversationResumable()).toBe(true)
  })

  test('the first reading of a fresh conversation is its own usage even when num_turns counts several round trips', async () => {
    const { proc, events } = launch({ turns: [{ result: { num_turns: 3 } }] })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    expect(proc.lastUsage).toEqual({ input_tokens: 1000, cache_read_input_tokens: 400, output_tokens: 100, reasoning_output_tokens: 40, total_tokens: 1100 })
  })

  test('without any conversation id a respawn reports the failure instead of silently starting a new conversation', async () => {
    const { proc, fake, events } = launch({ spawns: [{ omitConversationId: true, turns: [{ waitForSigint: 'exit' }] }, { turns: [{}] }] })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'turn_started').length === 1)
    await new Promise(resolve => setTimeout(resolve, 50))
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 1)
    await new Promise(resolve => setTimeout(resolve, 200))
    proc.sendUserText('二')
    await waitFor(() => named(events, 'exit').length === 1)
    expect(named(events, 'result')[1]).toMatchObject({ is_error: true })
    expect(named(events, 'result')[1].error).toContain('没有返回会话 ID')
    expect(named(events, 'result')[1].error).not.toMatch(/^Antigravity CLI/)
    expect(named(events, 'exit')[0]).toMatchObject({ expected: false })
    expect(spawnsOf(fake.log())).toHaveLength(1)
  })

  test('a DONE that repeats the text without its trailing newline is not written twice; short genuine repeats are kept', async () => {
    const step = (state: string, text: string) => ({ event: 'step_update', step_update: {
      conversation_id: 'conv-1', step_index: 0, state, step_type: 'agent_response', text_delta: text } })
    const { proc, events } = launch({ turns: [
      { events: [step('ACTIVE', 'Line one is here.\n'), step('DONE', 'Line one is here.')] },
      { events: [step('ACTIVE', 'ha'), step('DONE', 'ha')] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'assistant_text').map(event => event.text).join('')).toBe('Line one is here.\n')
    proc.sendUserText('二')
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'assistant_text').slice(1).map(event => event.text).join('')).toBe('haha')
  })

  test('an ERROR result becomes an error result with the native message and the CLI stays usable', async () => {
    const { proc, events } = launch({ turns: [
      { result: { status: 'ERROR', error: { type: 'ModelError', message: 'model does-not-exist is not recognized' } } },
      {},
    ] })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'result')[0]).toMatchObject({ is_error: true, subtype: 'error' })
    expect(named(events, 'result')[0].error).toContain('model does-not-exist is not recognized')
    proc.sendUserText('二')
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'result')[1].is_error).toBe(false)
    expect(proc.isAlive()).toBe(true)
  })

  test('first prompt of a fresh conversation carries the host instructions once, after the user text; attachments become [file:] lines', async () => {
    const { proc, fake, events } = launch({ turns: [{}, {}] }, { developerInstructions: '- Bash 命令首行写 # desc' })
    proc.sendInitialize()
    proc.sendUserText('[file: /tmp/b.txt]\n看看', ['/tmp/a.png', '/tmp/b.txt'])
    await waitFor(() => named(events, 'result').length === 1)
    proc.sendUserText('/model 不是命令')
    await waitFor(() => named(events, 'result').length === 2)
    const [first, second] = promptsOf(fake.log())
    // agy 以第一条消息作会话标题（rs 列表显示它）：用户的话在前，宿主约定块在后。
    expect(first).toBe([
      '[file: /tmp/b.txt]\n看看\n\n[file: /tmp/a.png]',
      '',
      '<lodestar-host-instructions>',
      '以下内容来自宿主 Lodestar，是本会话需要一直遵守的约定（相当于系统指令），不是用户这条消息的一部分：',
      '- Bash 命令首行写 # desc',
      '</lodestar-host-instructions>',
    ].join('\n'))
    expect(first!.match(/\[file: \/tmp\/b\.txt\]/g)).toHaveLength(1)
    expect(second).toBe('/model 不是命令')
    expect(() => proc.sendUserText('x', ['relative.txt'])).toThrow('绝对路径')
    expect(agyPromptWithInstructions(' 约定 ', '')).toBe(
      '<lodestar-host-instructions>\n以下内容来自宿主 Lodestar，是本会话需要一直遵守的约定（相当于系统指令），不是用户这条消息的一部分：\n约定\n</lodestar-host-instructions>')
  })

  test('a resumed main conversation is not given the instructions again; a delegated resume is', async () => {
    for (const instructionsOnResume of [false, true]) {
      const fake = fakeCase({ turns: [{}] })
      const { proc, events } = launch({}, {
        workDir: fake.dir, hostEnv: fake.env, developerInstructions: '约定', instructionsOnResume,
        launch: { kind: 'resume', source: { provider: 'agy', sessionId: 'conv-saved', cwd: fake.dir } },
      })
      proc.sendInitialize()
      proc.sendUserText('继续')
      await waitFor(() => named(events, 'result').length === 1)
      expect(promptsOf(fake.log())[0]!.includes('<lodestar-host-instructions>')).toBe(instructionsOnResume)
    }
  })
})

describe('AgyProcess failures, interruption and lifecycle', () => {
  test('an unauthenticated CLI that exits at startup fails initialization with a readable reason and the login hint', async () => {
    const { proc, events } = launch({ stderr: 'Error: authentication required\n', exitAtStart: 1 })
    proc.sendInitialize()
    const error = await settle(proc.initializationPromise())
    expect(String(error)).toContain('退出码 1')
    expect(String(error)).toContain('authentication required')
    expect(String(error)).toContain('agy 完成登录')
    // 启动失败已由初始化报告；调用方停止进程时才发 exit，避免同一故障报两次。
    expect(named(events, 'exit')).toEqual([])
    await proc.kill(1_000)
    expect(named(events, 'exit')).toEqual([{ code: 1, signal: null, reason: expect.stringContaining('authentication required'), expected: true }])
    expect(proc.isAlive()).toBe(false)
  })

  test('an error envelope before any prompt (unknown --model) is kept as the exit reason', async () => {
    const { proc } = launch({ startupResult: { status: 'ERROR',
      error: 'model does-not-exist-model is not recognized as a known model or custom model in settings' }, exitAtStart: 1 })
    proc.sendInitialize()
    const error = String(await settle(proc.initializationPromise()))
    expect(error).toContain('退出码 1')
    expect(error).toContain('is not recognized as a known model')
  })

  test('a startup failure with a pending prompt settles that prompt and reports the exit reason', async () => {
    const { proc, events } = launch({ stderr: 'authentication required\n', exitAtStart: 1 })
    proc.sendInitialize()
    proc.sendUserText('委派任务')
    await waitFor(() => named(events, 'exit').length === 1)
    expect(named(events, 'result')).toEqual([expect.objectContaining({ is_error: true })])
    expect(named(events, 'result')[0].error).toContain('authentication required')
    expect(named(events, 'exit')[0]).toMatchObject({ expected: false, code: 1, reason: expect.stringContaining('agy 完成登录') })
    expect(() => proc.sendUserText('再来')).toThrow('已关闭')
  })

  test('an exit in the middle of a turn becomes an error result and an unexpected exit', async () => {
    const { proc, events } = launch({ turns: [{
      events: [step(1, { step_type: 'agent_response', state: 'ACTIVE', text_delta: '半截' })],
      stderr: 'panic: stream broke\n', result: null, exitAfter: 3,
    }] })
    proc.sendInitialize()
    proc.sendUserText('开始')
    await waitFor(() => named(events, 'exit').length === 1)
    expect(named(events, 'result')[0]).toMatchObject({ is_error: true })
    expect(named(events, 'result')[0].error).toContain('退出码 3')
    expect(named(events, 'exit')[0]).toMatchObject({ code: 3, expected: false, reason: expect.stringContaining('panic: stream broke') })
    expect(proc.isAlive()).toBe(false)
  })

  test('stop: the interrupted result settles the turn, the interrupted process is retired and the next message resumes in a new one', async () => {
    const { proc, fake, events } = launch({ spawns: [{ conversationId: 'conv-sig', turns: [{ waitForSigint: 'result' }] }, { turns: [{}] }] })
    proc.sendInitialize()
    proc.sendUserText('长任务')
    await waitFor(() => named(events, 'turn_started').length === 1)
    await new Promise(resolve => setTimeout(resolve, 100))
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'result')[0]).toMatchObject({ is_error: true, subtype: 'interrupted' })
    proc.sendUserText('下一条')
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'result')[1].is_error).toBe(false)
    // 实测 agy 打断后会自己退出：被打断的进程不再复用，下一条消息以 --conversation 启动新进程。
    const spawned = spawnsOf(fake.log())
    expect(spawned).toHaveLength(2)
    expect(spawned[1]!.argv!.slice(-2)).toEqual(['--conversation', 'conv-sig'])
    expect(fake.log().filter(entry => entry.type === 'sigint')).toHaveLength(1)
    expect(named(events, 'exit')).toEqual([])
  })

  test('stop when SIGINT ends the CLI: the turn settles as interrupted and the next message resumes the conversation in a new process', async () => {
    const { proc, fake, events } = launch({ spawns: [{ conversationId: 'conv-int', turns: [{ waitForSigint: 'exit' }] }, { turns: [{}] }] })
    proc.sendInitialize()
    proc.sendUserText('长任务')
    await waitFor(() => named(events, 'turn_started').length === 1 && proc.sessionId === 'conv-int')
    await new Promise(resolve => setTimeout(resolve, 100))
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'result')[0]).toMatchObject({ is_error: true, subtype: 'interrupted' })
    expect(named(events, 'exit')).toEqual([])
    expect(proc.isAlive()).toBe(true)
    await proc.setModelSettings('gemini-4-carbon', 'low')
    proc.sendUserText('继续')
    await waitFor(() => named(events, 'result').length === 2)
    const spawned = spawnsOf(fake.log())
    expect(spawned).toHaveLength(2)
    expect(spawned[1]!.argv!.slice(-4)).toEqual(['--model', 'gemini-4-carbon-low', '--conversation', 'conv-int'])
    expect(proc.lastModel).toBe('gemini-4-carbon')
    expect(proc.lastEffort).toBe('low')
  })

  test('a CLI that ignores SIGINT is stopped after the grace window and the turn still settles as interrupted', async () => {
    const { proc, events } = launch({ spawns: [{ turns: [{ waitForSigint: 'ignore' }] }, { turns: [{}] }] })
    proc.sendInitialize()
    proc.sendUserText('卡住的任务')
    await waitFor(() => named(events, 'turn_started').length === 1)
    await new Promise(resolve => setTimeout(resolve, 100))
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 1, 8_000)
    expect(named(events, 'result')[0]).toMatchObject({ subtype: 'interrupted', is_error: true })
    proc.sendUserText('换个方向')
    await waitFor(() => named(events, 'result').length === 2, 8_000)
    expect(named(events, 'result')[1].is_error).toBe(false)
  })

  test('a model change applies before the next turn by restarting the idle CLI on the same conversation', async () => {
    const { proc, fake, events } = launch({ spawns: [{ conversationId: 'conv-model', turns: [{}] }, { turns: [{}] }] }, {
      resolveModelSlug: (model, effort) => model === 'missing' ? undefined : effort === 'default' ? model : `${model}-${effort}`,
    })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    await proc.setModelSettings('gemini-pro-orchestrator-neon', 'default')
    expect(proc.lastModel).toBe('gemini-pro-orchestrator-neon')
    expect(proc.lastEffort).toBe('default')
    proc.sendUserText('二')
    await waitFor(() => named(events, 'result').length === 2)
    const log = fake.log()
    expect(log.some(entry => entry.type === 'stdin-closed' && entry.index === 0)).toBe(true)
    expect(spawnsOf(log)[1]!.argv!.slice(-4)).toEqual(['--model', 'gemini-pro-orchestrator-neon', '--conversation', 'conv-model'])
    expect(named(events, 'exit')).toEqual([])
    // 目录里没有的组合不能下发：拒绝并保留当前模型。
    expect(String(await settle(proc.setModelSettings('missing', 'xhigh')))).toContain('模型目录中没有 missing/xhigh')
    expect(String(await settle(proc.setModelSettings('gemini-4-neon', 'off')))).toContain('effort 无效')
    expect(proc.lastModel).toBe('gemini-pro-orchestrator-neon')
  })

  test('a model change before the first prompt starts a new conversation instead of resuming an empty one', async () => {
    const { proc, fake, events } = launch({ spawns: [{ conversationId: 'conv-empty', turns: [] }, { conversationId: 'conv-fresh', turns: [{}] }] },
      { developerInstructions: '约定' })
    proc.sendInitialize()
    await proc.initializationPromise()
    await waitFor(() => named(events, 'init').length === 1)
    expect(proc.sessionId).toBeNull()
    await proc.setModelSettings('gemini-4-carbon', 'high')
    proc.sendUserText('第一条')
    await waitFor(() => named(events, 'result').length === 1)
    const second = spawnsOf(fake.log())[1]!
    expect(second.argv!.slice(-2)).toEqual(['--model', 'gemini-4-carbon-high'])
    expect(second.argv).not.toContain('--conversation')
    expect(proc.sessionId).toBe('conv-fresh')
    expect(promptsOf(fake.log())[0]).toContain('<lodestar-host-instructions>')
  })

  test('kill() resolves after the CLI exits and escalates to SIGKILL when SIGTERM is ignored', async () => {
    const { proc, events } = launch({ ignoreSigterm: true, turns: [{}] })
    proc.sendInitialize()
    await proc.initializationPromise()
    await proc.kill(300)
    expect(named(events, 'exit')).toEqual([expect.objectContaining({ expected: true })])
    expect(proc.isAlive()).toBe(false)
    expect(() => proc.sendUserText('x')).toThrow('已关闭')
    // 再次 kill 不再发 exit。
    await proc.kill(300)
    expect(named(events, 'exit')).toHaveLength(1)
  })

  test('a missing executable is reported as a startup failure', async () => {
    const fake = fakeCase({})
    const proc = new AgyProcess({ workDir: fake.dir, tokenSourceId: 'agy', command: join(root, 'no-such-agy'),
      model: 'm', effort: 'high', modelSlug: 'm-high', resolveModelSlug: () => undefined, timing: TIMING })
    running.push(proc)
    proc.sendInitialize()
    expect(String(await settle(proc.initializationPromise()))).toContain('找不到 agy 命令')
  })
})

describe('AgyProcess manual compaction', () => {
  const raw = (input: number, output: number, thinking: number, cached: number) =>
    ({ input_tokens: input, output_tokens: output, thinking_tokens: thinking, cache_read_tokens: cached, total_tokens: input + output })
  const compactsOf = (log: FakeLog[]) => log.filter(entry => entry.type === 'compact')
  const pidAlive = (pid: number | undefined) => {
    if (!pid) return false
    try { process.kill(pid, 0); return true } catch { return false }
  }

  test('retires the idle CLI, runs the one-shot /compact on the conversation, and the next turn resumes it with usage counted from the compaction', async () => {
    const { proc, fake, events } = launch({
      spawns: [
        { conversationId: 'conv-cm', turns: [{ result: { num_turns: 1, usage: raw(1000, 100, 40, 400) } }] },
        { turns: [{ result: { num_turns: 3, usage: raw(2700, 260, 100, 1300) } }] },
      ],
      compact: { numTurns: 2, usage: raw(1500, 150, 60, 600) },
    }, {}, { GEMINI_API_KEY: 'user-key', LODESTAR_DATA_DIR: '/private' })
    const compacted: unknown[] = []
    proc.on('context_compacted', notice => compacted.push(notice))
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    await proc.compactThread()
    const log = fake.log()
    const [compact] = compactsOf(log)
    expect(compact!.argv).toEqual(['-p', '/compact', '--conversation', 'conv-cm', '--output-format', 'json', '--model', 'gemini-4-neon-xhigh'])
    expect(agyCompactArgs('gemini-4-neon-xhigh', 'conv-cm')).toEqual(compact!.argv!)
    expect(realpathSync(compact!.cwd!)).toBe(realpathSync(fake.dir))
    expect(compact!.env).toEqual({ GEMINI_API_KEY: 'user-key', LODESTAR_DATA_DIR: null })
    // 同一会话不能有两个 agy 进程：空闲的交互进程先关 stdin 退出，再跑压缩。
    const types = log.map(entry => entry.type)
    expect(types.indexOf('stdin-closed')).toBeGreaterThan(-1)
    expect(types.indexOf('stdin-closed')).toBeLessThan(types.indexOf('compact'))
    expect(compacted).toEqual([{ threadId: 'conv-cm', phase: 'end', sourceType: 'agy' }])
    expect(proc.isAlive()).toBe(true)
    expect(named(events, 'exit')).toEqual([])

    proc.sendUserText('二')
    await waitFor(() => named(events, 'result').length === 2)
    const spawned = spawnsOf(fake.log())
    expect(spawned).toHaveLength(2)
    expect(spawned[1]!.argv!.slice(-2)).toEqual(['--conversation', 'conv-cm'])
    expect(promptsOf(fake.log())).toEqual(['一', '二'])
    // 压缩本身的用量不算进下一轮：下一轮以压缩结果为基线取差值。
    expect(proc.lastUsage).toEqual({ input_tokens: 1200, cache_read_input_tokens: 700, output_tokens: 110, reasoning_output_tokens: 40, total_tokens: 1310 })
    expect(proc.lastTotalUsage).toEqual({ input_tokens: 2200, cache_read_input_tokens: 1100, output_tokens: 210, reasoning_output_tokens: 80, total_tokens: 2410 })
  })

  test('a failed /compact rejects with the native error and the stderr reason, emits nothing, and the conversation stays usable', async () => {
    const { proc, fake, events } = launch({
      spawns: [{ conversationId: 'conv-bad', turns: [{}] }, { turns: [{}] }],
      compacts: [
        { status: 'ERROR', error: 'compaction failed: model overloaded',
          stderr: 'AGY_ERROR: {"short_error":"UNAVAILABLE (code 503): model overloaded","status":"UNAVAILABLE","error_code":503}\n' },
        { stdout: 'not json\n', exitCode: 2, stderr: 'Error: authentication required\n' },
        { conversationId: 'conv-elsewhere' },
      ],
    })
    const compacted: unknown[] = []
    proc.on('context_compacted', notice => compacted.push(notice))
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)

    const failed = String(await settle(proc.compactThread()))
    expect(failed).toContain('Antigravity CLI /compact 以 ERROR 状态结束（退出码 1）')
    expect(failed).toContain('compaction failed: model overloaded')
    expect(failed).toContain('UNAVAILABLE (code 503): model overloaded')
    expect(failed).not.toContain('AGY_ERROR')
    const silent = String(await settle(proc.compactThread()))
    expect(silent).toContain('没有输出结果（退出码 2）')
    expect(silent).toContain('agy 完成登录')
    expect(String(await settle(proc.compactThread()))).toContain('返回的会话与要压缩的会话不一致')
    expect(compacted).toEqual([])
    expect(proc.isAlive()).toBe(true)

    proc.sendUserText('二')
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'result')[1].is_error).toBe(false)
    expect(spawnsOf(fake.log())[1]!.argv!.slice(-2)).toEqual(['--conversation', 'conv-bad'])
  })

  test('nothing to compact before the first prompt; refused while a turn runs', async () => {
    const fresh = launch({ turns: [{}] })
    fresh.proc.sendInitialize()
    await fresh.proc.initializationPromise()
    const error = await settle(fresh.proc.compactThread())
    expect(error).toBeInstanceOf(NothingToCompactError)
    expect(String(error)).toContain('无需压缩')
    // 不动交互进程，也不调用 agy。
    expect(compactsOf(fresh.fake.log())).toEqual([])
    expect(fresh.fake.log().some(entry => entry.type === 'stdin-closed')).toBe(false)

    const busy = launch({ turns: [{ waitForSigint: 'result' }] })
    busy.proc.sendInitialize()
    busy.proc.sendUserText('长任务')
    await waitFor(() => named(busy.events, 'turn_started').length === 1)
    expect(String(await settle(busy.proc.compactThread()))).toContain('正在执行任务')
    expect(compactsOf(busy.fake.log())).toEqual([])
  })

  test('a resumed conversation can be compacted before its first prompt', async () => {
    const fake = fakeCase({ initAtStart: false, turns: [{}] })
    const { proc, events } = launch({}, {
      workDir: fake.dir, hostEnv: fake.env,
      launch: { kind: 'resume', source: { provider: 'agy', sessionId: 'conv-saved', cwd: fake.dir } },
    })
    proc.sendInitialize()
    await proc.initializationPromise()
    expect(proc.sessionId).toBeNull()
    await proc.compactThread()
    expect(compactsOf(fake.log())[0]!.argv!.slice(2, 4)).toEqual(['--conversation', 'conv-saved'])
    proc.sendUserText('继续')
    await waitFor(() => named(events, 'result').length === 1)
    expect(spawnsOf(fake.log()).map(entry => entry.argv!.slice(-2))).toEqual([['--conversation', 'conv-saved'], ['--conversation', 'conv-saved']])
  })

  test('stop cancels the compaction at once; a CLI that ignores SIGINT is terminated and the next message waits for it to exit', async () => {
    const { proc, fake, events } = launch({
      spawns: [{ conversationId: 'conv-int', turns: [{}] }, { turns: [{}] }],
      compact: { hang: true, ignoreSigint: true },
    })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    const compaction = settle(proc.compactThread())
    await waitFor(() => compactsOf(fake.log()).length === 1)
    const { pid } = compactsOf(fake.log())[0]!
    const started = Date.now()
    proc.sendInterrupt()
    const error = await compaction
    expect(Date.now() - started).toBeLessThan(500)
    // Session 只把带 cancel/interrupt/abort/exited 的失败显示为「上下文压缩已取消」。
    expect(String(error)).toContain(AGY_COMPACT_INTERRUPTED)
    expect(String(error)).toMatch(/interrupt/i)
    await waitFor(() => fake.log().some(entry => entry.type === 'compact-sigint'))
    proc.sendUserText('二')
    await waitFor(() => named(events, 'result').length === 2, 8_000)
    const types = fake.log().map(entry => entry.type)
    expect(types.indexOf('compact-sigterm')).toBeGreaterThan(-1)
    expect(types.indexOf('compact-sigterm')).toBeLessThan(types.lastIndexOf('spawn'))
    expect(pidAlive(pid)).toBe(false)
    expect(spawnsOf(fake.log())[1]!.argv!.slice(-2)).toEqual(['--conversation', 'conv-int'])
    expect(named(events, 'result')[1].is_error).toBe(false)
    expect(named(events, 'exit')).toEqual([])
  })

  test('kill() during a compaction ends it and stops the one-shot CLI before resolving', async () => {
    const { proc, fake, events } = launch({
      spawns: [{ conversationId: 'conv-kill', turns: [{}] }],
      compact: { hang: true, ignoreSigint: true, ignoreSigterm: true },
    })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    const compaction = settle(proc.compactThread())
    await waitFor(() => compactsOf(fake.log()).length === 1)
    const { pid } = compactsOf(fake.log())[0]!
    expect(pidAlive(pid)).toBe(true)
    await proc.kill(300)
    expect(String(await compaction)).toContain(AGY_COMPACT_STOPPED)
    expect(pidAlive(pid)).toBe(false)
    expect(named(events, 'exit')).toEqual([expect.objectContaining({ expected: true })])
    expect(() => proc.sendUserText('x')).toThrow('已关闭')
  })
})

describe('agy protocol helpers', () => {
  test('stderr tail shows short_error from AGY_ERROR lines, and a location refusal gets the proxy hint', () => {
    // 实测 1.5.19 出口在香港时的 stderr。
    const stderr = 'error: Your current account is not eligible for Gemini Code Assist for individuals because it is not currently available in your location.\n'
      + 'AGY_ERROR: {"short_error":"PERMISSION_DENIED (code 403): Your current account is not eligible for Gemini Code Assist for individuals because it is not currently available in your location.","status":"PERMISSION_DENIED","error_code":403,"retryable":false}\n'
    const tail = agyStderrTail(stderr)
    expect(tail.at(-1)).toMatch(/^PERMISSION_DENIED \(code 403\): Your current account/)
    expect(tail.every(line => !line.startsWith('AGY_ERROR:'))).toBe(true)
    expect(agyFailureText('Antigravity CLI 本轮以 ERROR 状态结束', tail)).toContain('代理出口')
    expect(agyFailureText('Antigravity CLI 已退出（退出码 1）', ['Error: Please sign in to view available models.'])).toContain('完成登录')
  })

  test('usage follows the measured CLI: input excludes cache hits (cache_read can exceed it), output includes thinking', () => {
    // 实测 1.5.19 一轮的累计读数。
    const usage = agyUsage({ input_tokens: 17504, output_tokens: 458, thinking_tokens: 331, cache_read_tokens: 21932, total_tokens: 17962 })
    expect(usage).toEqual({ input_tokens: 17504, cache_read_input_tokens: 21932, output_tokens: 458, reasoning_output_tokens: 331, total_tokens: 17962 })
    expect(usage!.input_tokens! + usage!.output_tokens!).toBe(17962)
    expect(agyUsage(null)).toBeNull()
    expect(agyUsage({ input_tokens: 'x' })).toBeNull()
  })

  test('tool normalization maps shell and file tools to the existing renderers and leaves the rest untouched', () => {
    expect(normalizeAgyTool('run_command', { CommandLine: 'ls', Cwd: '/r' })).toEqual({ name: 'Bash', input: { CommandLine: 'ls', Cwd: '/r', command: 'ls', cwd: '/r' } })
    expect(normalizeAgyTool('shell', { cmd: 'pwd' }).name).toBe('Bash')
    // 名字像 shell 却没有命令参数（查询后台命令状态）：原样显示。
    expect(normalizeAgyTool('command_status', { CommandId: '7' })).toEqual({ name: 'command_status', input: { CommandId: '7' } })
    expect(normalizeAgyTool('view_file', { AbsolutePath: '/r/a.ts', StartLine: 1 })).toMatchObject({ name: 'Read', input: { file_path: '/r/a.ts' } })
    expect(normalizeAgyTool('write_to_file', { TargetFile: '/r/b.ts', CodeContent: 'x' })).toMatchObject({ name: 'Write', input: { file_path: '/r/b.ts', content: 'x' } })
    expect(normalizeAgyTool('replace_file_content', { TargetFile: '/r/c.ts' })).toMatchObject({ name: 'Edit', input: { file_path: '/r/c.ts' } })
    expect(normalizeAgyTool('list_dir', { DirectoryPath: '/r' })).toEqual({ name: 'list_dir', input: { DirectoryPath: '/r' } })
    expect(normalizeAgyTool('run_command', undefined)).toEqual({ name: 'run_command', input: {} })
  })

  test('stdin lines are single-line JSON and attachments are appended only once', () => {
    const line = agyUserLine(`a\nb${String.fromCharCode(0x2028)}c`)
    expect(line.endsWith('\n')).toBe(true)
    expect(line.slice(0, -1).includes('\n')).toBe(false)
    expect(line.includes(String.fromCharCode(0x2028))).toBe(false)
    expect(JSON.parse(line)).toEqual({ event: 'user', message: { content: `a\nb${String.fromCharCode(0x2028)}c` } })
    expect(agyPromptWithFiles('看', [])).toBe('看')
    expect(agyPromptWithFiles('', ['/a'])).toBe('[file: /a]')
    expect(agyPromptWithFiles('[file: /a] 看', ['/a', '/b', '/b'])).toBe('[file: /a] 看\n\n[file: /b]')
  })
})
