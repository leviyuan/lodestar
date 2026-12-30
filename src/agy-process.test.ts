import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AGY_COMPACT_INTERRUPTED,
  AGY_COMPACT_STOPPED,
  AGY_FORK_UNSUPPORTED,
  AgyAnswerNotRepresentableError,
  AgyProcess,
  agyAcpMcpServers,
  agyElicitationContent,
  agyImageMimeType,
  agyPromptWithFiles,
  agyQuestionsFromSchema,
  agyScheduleDescription,
  agyStepsPlan,
  agyUsage,
  normalizeAgyTool,
  readAgyProjectMcpServers,
  type AgySpawnOptions,
} from './agy-process'
import { fakeAgyCase, writeFakeAgy, type FakeAgyLogEntry } from './agy-test-fake'
import { agyFailureText, agyStderrTail } from './agy'
import { AgyAcpConnection } from './agy-acp'
import { rememberedAgyTier } from './agy-usage'
import { AnswerNotRepresentableError, NothingToCompactError } from './agent-process'

const root = mkdtempSync(join(tmpdir(), 'lodestar-agy-process-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const FAKE = writeFakeAgy(root)

const TIMING = { interruptGraceMs: 1_200, stopGraceMs: 400, closeAfterExitMs: 300, deferredExitMs: 300, handshakeTimeoutMs: 5_000, controlTimeoutMs: 5_000 }

type FakeLog = FakeAgyLogEntry
type Recorded = Array<[string, any]>

let counter = 0
const fakeCase = (acp: object) => fakeAgyCase(root, `case-${++counter}`, { acp })

const running: AgyProcess[] = []
afterEach(async () => {
  for (const proc of running.splice(0)) await proc.kill(1_000).then(() => undefined, () => undefined)
})

const EVENTS = ['init', 'turn_started', 'assistant_text', 'assistant_block_stop', 'tool_use', 'tool_result', 'token_usage', 'result',
  'exit', 'error', 'user_input_consumed', 'input_batch_end', 'turn_input_error', 'can_use_tool', 'bg_task_started', 'bg_task_settled',
  'bg_task_updated', 'thinking_progress', 'turn_plan_updated', 'context_compacted', 'scheduled_turn_input']

function start(fake: ReturnType<typeof fakeCase>, opts: Partial<AgySpawnOptions> = {}, extraEnv: Record<string, string> = {}) {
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

const launch = (acp: object, opts: Partial<AgySpawnOptions> = {}, extraEnv: Record<string, string> = {}) => start(fakeCase(acp), opts, extraEnv)

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const named = (events: Recorded, name: string) => events.filter(([event]) => event === name).map(([, payload]) => payload)
const order = (events: Recorded, predicate: (entry: [string, any]) => boolean) => events.findIndex(predicate)
const settle = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error)
const messagesOf = (log: FakeLog[]) => log.filter(entry => entry.type === 'acp-message').map(entry => entry.message)
const requestsOf = (log: FakeLog[], method: string) => messagesOf(log).filter(message => message.method === method)
const promptsOf = (log: FakeLog[]) => log.filter(entry => entry.type === 'acp-prompt').map(entry => entry.prompt!)
const textOf = (blocks: any[]) => blocks.filter(block => block.type === 'text').map(block => block.text).join('')
const spawnsOf = (log: FakeLog[]) => log.filter(entry => entry.type === 'acp')
const answersOf = (log: FakeLog[]) => log.filter(entry => entry.type === 'acp-answer').map(entry => entry.message)

const text = (value: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
const thought = (value: string) => ({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: value } })
const tool = (id: string, name: string, input: object, status = 'in_progress') =>
  ({ sessionUpdate: 'tool_call', toolCallId: id, name, args: input, rawInput: input, status, kind: 'execute', title: `Run ${name}` })
const toolUpdate = (id: string, name: string, input: object, status: string, extra: object = {}) =>
  ({ sessionUpdate: 'tool_call_update', toolCallId: id, name, args: input, rawInput: input, status, kind: 'execute', title: `Run ${name}`, ...extra })
const ran = (output: string) => ({ rawOutput: { output, exit_code: 0 }, content: [{ type: 'content', content: { type: 'text', text: output } }] })
const usageUpdate = (used: number) => ({ sessionUpdate: 'usage_update', used, size: 1_048_576 })
/** 假 agy 第 n 个 prompt 的默认用量（ACP 字段），换算后的统一口径。 */
const turnUsage = (n: number) => ({ input_tokens: 1000 * n, cache_read_input_tokens: 400 * n, cache_creation_input_tokens: 0,
  output_tokens: 100 * n, reasoning_output_tokens: 40 * n, total_tokens: 1500 * n })
/** run_command 结束时的 rawOutput（实测 1.5.20 的形态）。 */
const exited = (code: number, output: string) =>
  ({ rawOutput: { output: `Command exited with code ${code}.\n\nCommand output:\n${output}\r\n`, exit_code: code } })
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const lastIndexOf = (events: Recorded, name: string) => events.map(([event]) => event).lastIndexOf(name)

/** 后台命令、定时任务与回合外唤醒：转入后台的余量与唤醒的静默期用短值。 */
const BG_TIMING = { ...TIMING, detachGraceMs: 40, autonomousQuietMs: 250 }
const launchBg = (acp: object, timing: NonNullable<AgySpawnOptions['timing']> = {}) =>
  launch(acp, { timing: { ...BG_TIMING, ...timing } })

/** update_steps 的一份完整清单（每次调用都带全部步骤）与它对应的计划面板：没有标题的步骤不显示。 */
const STEPS_INPUT = { steps: [
  { title: 'A', status: 'in_progress' }, { title: 'B', status: 'pending' }, { title: 'C', status: 'skipped' },
  { title: 'D', status: 'failed' }, { title: 'E', status: 'done' }, { title: '  ', status: 'pending' },
] }
const STEPS_PLAN = [
  { step: 'A', status: 'inProgress' }, { step: 'B', status: 'pending' }, { step: 'C', status: 'skipped' },
  { step: 'D', status: 'failed' }, { step: 'E', status: 'completed' },
]

describe('AgyProcess launch and handshake', () => {
  test('starts agy acp with auto-approval in a scrubbed environment; the handshake only initializes, and the first message opens the session with the host instructions and the exact slug', async () => {
    const { proc, fake, events } = launch({ tier: { name: 'Google AI Ultra', id: 'g1-ultra-lite-tier' }, prompts: [{ events: [text('好的')] }] },
      { developerInstructions: '  宿主约定  ' }, { GEMINI_API_KEY: 'user-key', LODESTAR_DATA_DIR: '/private', FEISHU_APP_SECRET: 'secret' })
    proc.sendInitialize()
    await proc.initializationPromise()
    let log = fake.log()
    const [spawn] = spawnsOf(log)
    expect(spawn!.argv).toEqual(['acp', '--dangerously-skip-permissions'])
    // agy 的 API Key 原样可见；Lodestar 宿主变量不进入 Agent 进程。
    expect(spawn!.env).toMatchObject({ GEMINI_API_KEY: 'user-key', LODESTAR_DATA_DIR: null, FEISHU_APP_SECRET: null })
    expect(requestsOf(log, 'initialize')[0].params).toEqual({ protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } } })
    // 实测 session/new 即使没收到消息也会在 agy 里存下空会话：第一条消息之前不建。
    expect(requestsOf(log, 'session/new')).toEqual([])
    expect(requestsOf(log, 'session/set_model')).toEqual([])
    expect(proc.sessionId).toBeNull()
    expect(proc.isConversationResumable()).toBe(false)
    expect(proc.tier).toBeNull()
    expect(named(events, 'init')).toEqual([{ session_id: null, raw: null }])

    proc.sendUserText('你好')
    await waitFor(() => named(events, 'result').length === 1)
    log = fake.log()
    expect(requestsOf(log, 'session/new')[0].params).toEqual({ cwd: fake.dir, mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: '宿主约定' } } } })
    expect(requestsOf(log, 'session/set_model')[0].params).toEqual({ sessionId: 'sess-1', modelId: 'gemini-4-neon-xhigh' })
    const methods = messagesOf(log).map(message => message.method).filter(Boolean)
    expect(methods.slice(methods.indexOf('session/new'))).toEqual(['session/new', 'session/set_model', 'session/prompt'])
    expect(proc.sessionId).toBe('sess-1')
    expect(proc.tier).toBe('Google AI Ultra')
    // 额度快照随下一次读取带出（额度路径自己不开 ACP 会话）。
    expect(rememberedAgyTier(FAKE)).toBe('Google AI Ultra')
    expect(named(events, 'turn_started')[0]).toEqual({ turn_id: 'agy:1', thread_id: 'sess-1' })
    expect(named(events, 'init').map(init => init.session_id)).toEqual([null, 'sess-1'])
    // 宿主约定走系统提示，第一条消息就是用户的话（agy 以它作会话标题）。
    expect(promptsOf(log)).toEqual([[{ type: 'text', text: '你好' }]])
    // 建会话后的 usage_update 给出上下文容量。
    expect(proc.lastContextWindow).toBe(1_048_576)
  })

  test('resume opens the saved session with session/resume (instructions appended again) and publishes it at once', async () => {
    const fake = fakeCase({ prompts: [{}] })
    const { proc, events } = start(fake, { developerInstructions: '约定', timing: undefined,
      launch: { kind: 'resume', source: { provider: 'agy', sessionId: 'conv-saved', cwd: fake.dir } } })
    expect(proc.resumedSessionId).toBe('conv-saved')
    expect(proc.launchKind).toBe('resume')
    const requests = spyOn(AgyAcpConnection.prototype, 'request')
    try {
      proc.sendInitialize()
      await proc.initializationPromise()
      expect(requests).toHaveBeenCalledWith('initialize', expect.any(Object), 600_000)
      expect(requests).toHaveBeenCalledWith('session/resume', expect.any(Object), 600_000)
    } finally { requests.mockRestore() }
    const log = fake.log()
    expect(requestsOf(log, 'session/new')).toEqual([])
    expect(requestsOf(log, 'session/resume')[0].params).toEqual({ sessionId: 'conv-saved', cwd: fake.dir, mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: '约定' } } } })
    expect(proc.sessionId).toBe('conv-saved')
    // session/resume 同样返回账号档位（实测）。
    expect(proc.tier).toBe('Antigravity Starter Quota')
    expect(named(events, 'init')).toEqual([{ session_id: 'conv-saved', raw: null }])
    proc.sendUserText('继续')
    await waitFor(() => named(events, 'result').length === 1)
    // 续接的会话不再发第二个 init。
    expect(named(events, 'init')).toHaveLength(1)
    expect(log.length).toBeGreaterThan(0)
  })

  test('a resumed agy that reports another session is stopped instead of silently switching', async () => {
    const fake = fakeCase({ resumeReturnsSessionId: 'conv-other' })
    const { proc } = start(fake, { launch: { kind: 'resume', source: { provider: 'agy', sessionId: 'conv-saved', cwd: fake.dir } } })
    proc.sendInitialize()
    expect(String(await settle(proc.initializationPromise()))).toContain('会话不一致')
    expect(proc.sessionId).toBeNull()
  })

  test('a fork launch is refused with the reason agy itself gives: no /fork or /rewind headlessly and no ACP fork capability', () => {
    const fake = fakeCase({})
    expect(() => new AgyProcess({
      workDir: fake.dir, tokenSourceId: 'agy', command: FAKE, model: 'm', effort: 'high', modelSlug: 'm-high',
      resolveModelSlug: () => 'm-high', launch: { kind: 'fork', source: { provider: 'agy', sessionId: 'conv-1', cwd: fake.dir } },
    })).toThrow(AGY_FORK_UNSUPPORTED)
  })

  test('startup failures are readable: an unknown session on resume, an early exit, a missing executable; the failed agy is stopped', async () => {
    const missingSession = fakeCase({ resumeError: { code: -32603, message: 'Failed to read session conv-gone; retry, or load it with session/load' } })
    const resumed = start(missingSession, { launch: { kind: 'resume', source: { provider: 'agy', sessionId: 'conv-gone', cwd: missingSession.dir } } })
    resumed.proc.sendInitialize()
    expect(String(await settle(resumed.proc.initializationPromise()))).toContain('Antigravity CLI 续接会话失败：Failed to read session conv-gone')
    // 启动失败已由初始化报告；调用方停止进程时才发 exit，避免同一故障报两次。
    expect(named(resumed.events, 'exit')).toEqual([])
    await resumed.proc.kill(1_000)
    expect(named(resumed.events, 'exit')).toEqual([expect.objectContaining({ expected: true, reason: expect.stringContaining('Failed to read session') })])

    const exited = launch({ stderr: 'Error: authentication required\n', exitAtStart: 1 })
    exited.proc.sendInitialize()
    const exitError = String(await settle(exited.proc.initializationPromise()))
    expect(exitError).toContain('退出码 1')
    expect(exitError).toContain('agy 完成登录')
    await exited.proc.kill(1_000)
    expect(named(exited.events, 'exit')).toEqual([{ code: 1, signal: null, reason: expect.stringContaining('authentication required'), expected: true }])
    expect(exited.proc.isAlive()).toBe(false)

    const missing = new AgyProcess({ workDir: root, tokenSourceId: 'agy', command: join(root, 'no-such-agy'),
      model: 'm', effort: 'high', modelSlug: 'm-high', resolveModelSlug: () => undefined, timing: TIMING })
    running.push(missing)
    missing.sendInitialize()
    expect(String(await settle(missing.initializationPromise()))).toContain('找不到 agy 命令')
  })

  test('opening the session at the first message: an authentication error fails that turn with the login hint, stops that agy, and the next message starts a clean one', async () => {
    const { proc, fake, events } = launch({ spawns: [{ newError: { code: -32000, message: 'authentication required' } }, {}],
      prompts: [{ events: [text('登录后正常。')] }] })
    proc.sendInitialize()
    await proc.initializationPromise()
    proc.sendUserText('第一条')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'result')[0]).toMatchObject({ is_error: true, subtype: 'error' })
    expect(named(events, 'result')[0].error).toContain('新建会话失败：authentication required (code -32000)')
    expect(named(events, 'result')[0].error).toContain('agy 完成登录')
    expect(named(events, 'turn_started')).toEqual([])
    expect(proc.sessionId).toBeNull()
    expect(proc.isAlive()).toBe(true)
    const failed = spawnsOf(fake.log())[0]!
    await waitFor(() => { try { process.kill(failed.pid!, 0); return false } catch { return true } }, 4_000)
    proc.sendUserText('第二条')
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'result')[1].is_error).toBe(false)
    expect(spawnsOf(fake.log())).toHaveLength(2)
    expect(proc.sessionId).toBe('sess-2')
    expect(named(events, 'exit')).toEqual([])
  })

  test('an unknown model at the first message fails that turn; the session is kept and a valid model then works in it', async () => {
    const { proc, fake, events } = launch({ badModels: ['gemini-4-neon-xhigh'], prompts: [{ events: [text('换模型后正常。')] }] })
    proc.sendInitialize()
    await proc.initializationPromise()
    proc.sendUserText('第一条')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'result')[0].error).toContain('切换模型 gemini-4-neon-xhigh 失败：Unknown model ID: gemini-4-neon-xhigh (code -32602)')
    // 会话已在 agy 里建好，但 prompt 没发出：不公布为续接点，委派调用仍能据 openedSessionId 登记它。
    expect(proc.sessionId).toBeNull()
    expect(proc.openedSessionId).toBe('sess-1')
    await proc.setModelSettings('gemini-4-carbon', 'high')
    proc.sendUserText('第二条')
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'result')[1].is_error).toBe(false)
    const log = fake.log()
    // 同一个进程、同一个会话：会话只建一次。
    expect(spawnsOf(log)).toHaveLength(1)
    expect(requestsOf(log, 'session/new')).toHaveLength(1)
    expect(requestsOf(log, 'session/set_model').map(message => message.params.modelId)).toEqual(['gemini-4-neon-xhigh', 'gemini-4-carbon-high'])
  })

  test('nothing is created in agy before the first message: kill, compact and a model switch send no session/new', async () => {
    const { proc, fake } = launch({ prompts: [{}] })
    proc.sendInitialize()
    await proc.initializationPromise()
    await proc.setModelSettings('gemini-4-carbon', 'low')
    expect(proc.lastModel).toBe('gemini-4-neon')
    expect(await settle(proc.compactThread())).toBeInstanceOf(NothingToCompactError)
    expect(await proc.steerUserText('还没开始')).toBe(false)
    await proc.kill(1_000)
    const log = fake.log()
    for (const method of ['session/new', 'session/set_model', 'session/prompt']) expect(requestsOf(log, method)).toEqual([])
    expect(log.some(entry => entry.type === 'acp-compact')).toBe(false)
  })

  test('a stop that outlasts a slow session/new does not open a second session: the next message waits for it and runs there', async () => {
    // session/new 比打断宽限（测试里 1.2 秒）还慢：第一轮按打断结算，进程不停；下一条消息必须等这次 session/new，
    // 不能再建一个——否则迟到的结果会把后来的会话改掉，之后的轮次写进没有历史、没下发模型的会话。
    const { proc, fake, events } = launch({ newDelayMs: 2_500, prompts: [{ events: [text('第二条的回复')] }] })
    proc.sendInitialize()
    await proc.initializationPromise()
    proc.sendUserText('第一条')
    await waitFor(() => requestsOf(fake.log(), 'session/new').length === 1)
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 1, 5_000)
    expect(named(events, 'result')[0]).toMatchObject({ subtype: 'interrupted' })
    proc.sendUserText('第二条')
    await waitFor(() => named(events, 'result').length === 2, 8_000)
    const log = fake.log()
    expect(requestsOf(log, 'session/new')).toHaveLength(1)
    expect(requestsOf(log, 'session/set_model').map(message => message.params.sessionId)).toEqual(['sess-1'])
    expect(requestsOf(log, 'session/prompt').map(message => message.params.sessionId)).toEqual(['sess-1'])
    expect(proc.sessionId).toBe('sess-1')
    expect(named(events, 'result')[1]).toMatchObject({ subtype: 'success' })
    await proc.kill(1_000)
  }, 15_000)

  test('a session/new that fails only after its interrupted turn was settled still stops that agy; the next message starts a clean one', async () => {
    // 第一轮按打断结算之后 session/new 才超时：没有回合在等它，失败的进程也不能留作当前进程（同首轮建会话失败）。
    const { proc, fake, events } = launch({ spawns: [{ newDelayMs: 6_000 }, {}], prompts: [{ events: [text('新进程里建好了。')] }] },
      { timing: { ...TIMING, handshakeTimeoutMs: 2_000 } })
    proc.sendInitialize()
    await proc.initializationPromise()
    proc.sendUserText('第一条')
    await waitFor(() => requestsOf(fake.log(), 'session/new').length === 1)
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 1, 5_000)
    expect(named(events, 'result')[0]).toMatchObject({ subtype: 'interrupted' })
    await waitFor(() => fake.log().some(entry => entry.type === 'acp-stdin-closed' && entry.index === 0), 6_000)
    proc.sendUserText('第二条')
    await waitFor(() => named(events, 'result').length === 2, 8_000)
    expect(named(events, 'result')[1]).toMatchObject({ subtype: 'success' })
    const log = fake.log()
    expect(spawnsOf(log)).toHaveLength(2)
    expect(requestsOf(log, 'session/new')).toHaveLength(2)
    expect(proc.sessionId).toBe('sess-2')
    expect(named(events, 'exit')).toEqual([])
  }, 20_000)

  test('a model chosen before the first message is applied once, right after the session is opened', async () => {
    const { proc, fake, events } = launch({ prompts: [{}] })
    proc.sendInitialize()
    await proc.initializationPromise()
    await proc.setModelSettings('gemini-4-carbon', 'low')
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    expect(requestsOf(fake.log(), 'session/set_model').map(message => message.params.modelId)).toEqual(['gemini-4-carbon-low'])
    expect(proc.lastModel).toBe('gemini-4-carbon')
    expect(proc.lastEffort).toBe('low')
  })

  test('a startup failure with a pending prompt settles that prompt and reports the exit reason', async () => {
    const { proc, events } = launch({ stderr: 'Error: authentication required\n', exitAtStart: 1 })
    proc.sendInitialize()
    proc.sendUserText('委派任务')
    await waitFor(() => named(events, 'exit').length === 1)
    expect(named(events, 'result')).toEqual([expect.objectContaining({ is_error: true })])
    expect(named(events, 'result')[0].error).toContain('authentication required')
    expect(named(events, 'exit')[0]).toMatchObject({ expected: false, code: 1, reason: expect.stringContaining('agy 完成登录') })
    expect(() => proc.sendUserText('再来')).toThrow('已关闭')
  })

  test('a service call that cannot ask a human does not advertise questions', async () => {
    const { proc, fake } = launch({}, { allowUserInput: false })
    proc.sendInitialize()
    await proc.initializationPromise()
    expect(requestsOf(fake.log(), 'initialize')[0].params.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false })
  })
})

describe('AgyProcess project MCP servers', () => {
  const withMcp = (acp: object, content: string) => {
    const fake = fakeCase(acp)
    writeFileSync(join(fake.dir, '.mcp.json'), content)
    return fake
  }

  test('stdio servers from .mcp.json are passed with env as name/value pairs; loadProjectMcp = false skips them', async () => {
    const config = JSON.stringify({ mcpServers: {
      probe: { command: '/usr/bin/env', args: ['node', 'server.js'], env: { TOKEN: 'abc', MODE: 'test' } },
      plain: { type: 'stdio', command: 'tool' },
    } })
    const fake = withMcp({ prompts: [{}] }, config)
    const { proc, events } = start(fake)
    await proc.initializationPromise()
    proc.sendUserText('用项目工具')
    await waitFor(() => named(events, 'result').length === 1)
    expect(requestsOf(fake.log(), 'session/new')[0].params.mcpServers).toEqual([
      { name: 'probe', command: '/usr/bin/env', args: ['node', 'server.js'], env: [{ name: 'TOKEN', value: 'abc' }, { name: 'MODE', value: 'test' }] },
      { name: 'plain', command: 'tool', args: [], env: [] },
    ])
    const skipped = withMcp({ prompts: [{}] }, config)
    const off = start(skipped, { profile: { loadProjectMcp: false } })
    await off.proc.initializationPromise()
    off.proc.sendUserText('不读项目 MCP')
    await waitFor(() => named(off.events, 'result').length === 1)
    expect(requestsOf(skipped.log(), 'session/new')[0].params.mcpServers).toEqual([])
  })

  test('an unreadable configuration or an unsupported transport fails startup instead of launching without the project tools', async () => {
    for (const [content, expected] of [
      ['{ not json', '项目 MCP 配置不是有效的 JSON'],
      ['{"servers": {}}', '项目 MCP 配置缺少 mcpServers 对象'],
      ['{"mcpServers": {"bad": {"command": "x", "args": "--flag"}}}', 'MCP 服务 bad 的 args 必须是字符串数组'],
      ['{"mcpServers": {"web": {"type": "http", "url": "https://mcp.example/mcp"}}}', 'Antigravity CLI 不支持 http MCP（项目 .mcp.json 中的 web）'],
      ['{"mcpServers": {"ws": {"type": "websocket", "url": "wss://x"}}}', 'Antigravity CLI 不支持 websocket 类型的 MCP（项目 .mcp.json 中的 ws）'],
    ] as const) {
      const fake = withMcp({}, content)
      const { proc } = start(fake)
      expect(String(await settle(proc.initializationPromise()))).toContain(expected)
      expect(requestsOf(fake.log(), 'session/new')).toEqual([])
    }
    // initialize 声明了 http 能力时按 ACP 的 http 形式传入。
    const capable = withMcp({ mcpCapabilities: { http: true }, prompts: [{}] }, '{"mcpServers": {"web": {"type": "http", "url": "https://mcp.example/mcp", "headers": {"X-Key": "k"}}}}')
    const { proc, events } = start(capable)
    await proc.initializationPromise()
    proc.sendUserText('用 http MCP')
    await waitFor(() => named(events, 'result').length === 1)
    expect(requestsOf(capable.log(), 'session/new')[0].params.mcpServers)
      .toEqual([{ type: 'http', name: 'web', url: 'https://mcp.example/mcp', headers: [{ name: 'X-Key', value: 'k' }] }])
  })

  test('the configuration helpers: absent file is empty, entries are validated', () => {
    const dir = join(root, 'mcp-helpers')
    mkdirSync(dir, { recursive: true })
    expect(readAgyProjectMcpServers(dir)).toEqual([])
    writeFileSync(join(dir, '.mcp.json'), '{"mcpServers": {"a": {"command": "run", "env": {"K": 1}}}}')
    expect(() => readAgyProjectMcpServers(dir)).toThrow('MCP 服务 a 的 env 中的 K 不是字符串')
    expect(readAgyProjectMcpServers(dir, { loadProjectMcp: false })).toEqual([])
    expect(agyAcpMcpServers([{ name: 's', transport: 'sse', url: 'https://x/sse', headers: {} }], { http: true, sse: true }))
      .toEqual([{ type: 'sse', name: 's', url: 'https://x/sse', headers: [] }])
    expect(() => agyAcpMcpServers([{ name: 's', transport: 'sse', url: 'https://x/sse' }], { http: true, sse: false }))
      .toThrow('Antigravity CLI 不支持 sse MCP（项目 .mcp.json 中的 s）')
  })
})

describe('AgyProcess turns', () => {
  test('streams text and tools, closes text blocks at tool boundaries, and reports per-prompt usage and the context window', async () => {
    const shell = { CommandLine: 'ls', WaitMsBeforeAsync: 5000, toolSummary: '列出文件' }
    const { proc, events } = launch({ prompts: [
      { events: [text('正在'), text('检查。'), tool('call_1', 'run_command', shell),
        toolUpdate('call_1', 'run_command', shell, 'completed', ran('a.txt\n')), text('目录里有 a.txt。'), usageUpdate(13_217)] },
      { events: [text('第二轮')] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('看看项目')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'assistant_text')).toEqual([
      { uuid: 'agy:1:text1', text: '正在', parentToolUseId: null },
      { uuid: 'agy:1:text1', text: '检查。', parentToolUseId: null },
      { uuid: 'agy:1:text2', text: '目录里有 a.txt。', parentToolUseId: null },
    ])
    expect(named(events, 'assistant_block_stop')).toEqual([{ index: 'agy:1:text1', parentToolUseId: null }, { index: 'agy:1:text2', parentToolUseId: null }])
    // 第一段在工具开始前收尾。
    expect(order(events, ([name, payload]) => name === 'assistant_block_stop' && payload.index === 'agy:1:text1'))
      .toBeLessThan(order(events, ([name]) => name === 'tool_use'))
    expect(named(events, 'tool_use')).toEqual([{ id: 'call_1', name: 'Bash',
      input: { ...shell, command: 'ls', description: '列出文件' }, parentToolUseId: null }])
    expect(named(events, 'tool_result')).toEqual([{ tool_use_id: 'call_1', content: 'a.txt\n', is_error: false, parentToolUseId: null }])
    expect(named(events, 'result')[0]).toMatchObject({ subtype: 'success', is_error: false, usage: turnUsage(1), checkpoint: null })
    expect(proc.lastContextTokens).toBe(13_217)
    expect(proc.lastContextWindow).toBe(1_048_576)
    expect(named(events, 'token_usage')[0]).toEqual({ usage: turnUsage(1), totalUsage: turnUsage(1), contextWindow: 1_048_576, threadId: 'sess-1' })

    proc.sendUserText('再来')
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'result')[1].usage).toEqual(turnUsage(2))
    expect(proc.lastTotalUsage).toEqual(turnUsage(3))
  })

  test('MCP tools report a plain string rawOutput; failed tools are errors; a missing usage is MISS, not zero', async () => {
    const { proc, events } = launch({ prompts: [{ usage: null, events: [
      tool('call_m', 'mcp_probe_probe_echo', { text: 'hi', toolSummary: 'echo' }),
      toolUpdate('call_m', 'mcp_probe_probe_echo', { text: 'hi', toolSummary: 'echo' }, 'completed',
        { rawOutput: 'ECHO-MARKER:hi', content: [{ type: 'content', content: { type: 'text', text: 'ECHO-MARKER:hi' } }] }),
      tool('call_f', 'view_file', { AbsolutePath: '/tmp/missing.txt' }),
      toolUpdate('call_f', 'view_file', { AbsolutePath: '/tmp/missing.txt' }, 'failed', { rawOutput: { output: '' } }),
    ] }] })
    proc.sendInitialize()
    proc.sendUserText('用 MCP')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'tool_use').map(use => [use.id, use.name])).toEqual([['call_m', 'mcp_probe_probe_echo'], ['call_f', 'Read']])
    expect(named(events, 'tool_use')[1].input.file_path).toBe('/tmp/missing.txt')
    expect(named(events, 'tool_result')).toEqual([
      { tool_use_id: 'call_m', content: 'ECHO-MARKER:hi', is_error: false, parentToolUseId: null },
      { tool_use_id: 'call_f', content: '工具执行失败', is_error: true, parentToolUseId: null },
    ])
    expect(named(events, 'result')[0]).toMatchObject({ is_error: false, usage: null })
    expect(proc.lastUsage).toBeNull()
  })

  test('images referenced by the message become ACP image blocks by their real bytes; other attachments stay as [file:] lines', async () => {
    const dir = join(root, 'attachments')
    mkdirSync(dir, { recursive: true })
    const jpeg = join(dir, 'photo.png') // 飞书下载的图片一律叫 .png，内容其实是 JPEG
    writeFileSync(jpeg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]))
    const fakePng = join(dir, 'not-really.png')
    writeFileSync(fakePng, 'plain text pretending to be an image')
    const doc = join(dir, 'notes.txt')
    writeFileSync(doc, 'notes')
    const { proc, fake, events } = launch({ prompts: [{}, {}] })
    proc.sendInitialize()
    proc.sendUserText('看图', [jpeg, doc, fakePng, join(dir, 'gone.png')])
    await waitFor(() => named(events, 'result').length === 1)
    const [first] = promptsOf(fake.log())
    expect(textOf(first!)).toBe(`看图\n\n[file: ${jpeg}]\n[file: ${doc}]\n[file: ${fakePng}]\n[file: ${join(dir, 'gone.png')}]`)
    expect(first!.filter(block => block.type === 'image'))
      .toEqual([{ type: 'image', mimeType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString('base64') }])
    // 追加消息的附件写在正文里（files 为空），同样识别。
    proc.sendUserText(`[file: ${jpeg}]\n再看一次`)
    await waitFor(() => named(events, 'result').length === 2)
    expect(promptsOf(fake.log())[1]!.map(block => block.type)).toEqual(['text', 'image'])
  })

  test('steering: a second prompt mid-turn ends the earlier one, is confirmed as consumed, and the turn ends with the newest prompt with summed usage', async () => {
    const shell = { CommandLine: 'sleep 8 && echo first-done' }
    const { proc, fake, events } = launch({ prompts: [
      { events: [text('先跑命令。'), tool('call_s', 'run_command', shell), { waitForSteer: true },
        toolUpdate('call_s', 'run_command', shell, 'completed', ran('first-done\n')), text('FIRST')] },
      { events: [text(' SECOND')] },
    ] })
    proc.sendInitialize()
    expect(await proc.steerUserText('太早了')).toBe(false)
    proc.sendUserText('跑个命令')
    await waitFor(() => named(events, 'tool_use').length === 1)
    expect(await proc.steerUserText('顺便说 SECOND', [], 'input-1')).toBe(true)
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'user_input_consumed')).toEqual([{ inputId: 'input-1' }])
    const consumed = order(events, ([name]) => name === 'user_input_consumed')
    const batchEnd = order(events, ([name]) => name === 'input_batch_end')
    const first = order(events, ([name, payload]) => name === 'assistant_text' && payload.text === 'FIRST')
    // 追加之前的正文段先收尾，留在旧卡；追加之后的第一个新条目标出输入区段结束。
    expect(order(events, ([name, payload]) => name === 'assistant_block_stop' && payload.index === 'agy:1:text1')).toBeLessThan(consumed)
    expect(consumed).toBeLessThan(batchEnd)
    expect(batchEnd).toBeLessThan(first)
    expect(named(events, 'assistant_text').filter(entry => entry.text === 'FIRST' || entry.text === ' SECOND').map(entry => entry.uuid))
      .toEqual(['agy:1:text2', 'agy:1:text2'])
    expect(named(events, 'result')).toHaveLength(1)
    expect(named(events, 'result')[0]).toMatchObject({ subtype: 'success', usage: { input_tokens: 3000, output_tokens: 300, total_tokens: 4500 } })
    expect(promptsOf(fake.log()).map(textOf)).toEqual(['跑个命令', '顺便说 SECOND'])
    // 本轮结束后不能再追加。
    expect(await proc.steerUserText('晚了')).toBe(false)
  })

  test('responses settle in wire order: when the earlier response and the steered output share one stdout write, the steer is confirmed first', async () => {
    const { proc, events } = launch({ prompts: [
      { events: [text('A'), { waitForSteer: true }] },
      { steerBurst: [text('B'), tool('call_x', 'run_command', { CommandLine: 'echo x' })],
        events: [toolUpdate('call_x', 'run_command', { CommandLine: 'echo x' }, 'completed', ran('x\n')), text('C')] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('开始')
    await waitFor(() => named(events, 'assistant_text').length === 1)
    expect(await proc.steerUserText('补充', [], 'input-wire')).toBe(true)
    await waitFor(() => named(events, 'result').length === 1)
    const stopA = order(events, ([name, payload]) => name === 'assistant_block_stop' && payload.index === 'agy:1:text1')
    const consumed = order(events, ([name]) => name === 'user_input_consumed')
    const batchEnd = order(events, ([name]) => name === 'input_batch_end')
    const textB = order(events, ([name, payload]) => name === 'assistant_text' && payload.text === 'B')
    const toolX = order(events, ([name, payload]) => name === 'tool_use' && payload.id === 'call_x')
    expect(stopA).toBeGreaterThanOrEqual(0)
    expect(stopA).toBeLessThan(consumed)
    expect(consumed).toBeLessThan(batchEnd)
    expect(batchEnd).toBeLessThan(textB)
    expect(textB).toBeLessThan(toolX)
    // 追加之后的正文另起一段，不写进旧卡里还开着的那一段。
    expect(named(events, 'assistant_text').map(entry => [entry.text, entry.uuid]))
      .toEqual([['A', 'agy:1:text1'], ['B', 'agy:1:text2'], ['C', 'agy:1:text3']])
  })

  test('a field one prompt of the turn lacks is MISS in the turn usage, not a partial sum', async () => {
    const { proc, events } = launch({ prompts: [
      { usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 50, totalTokens: 160 }, events: [text('A'), { waitForSteer: true }] },
      { usage: { inputTokens: 200, outputTokens: 20, cachedReadTokens: 70, thoughtTokens: 5, totalTokens: 290 }, events: [text('B')] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('开始')
    await waitFor(() => named(events, 'assistant_text').length === 1)
    expect(await proc.steerUserText('补充', [], 'input-usage')).toBe(true)
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'result')[0].usage).toEqual({ input_tokens: 300, output_tokens: 30, cache_read_input_tokens: 120, total_tokens: 450 })
  })

  test('a steer agy rejects on arrival is reported as an input error, never confirmed, and does not decide the turn', async () => {
    const { proc, events } = launch({ prompts: [
      { events: [text('处理中'), { delayMs: 200 }, text('完成')] },
      { reject: { code: -32602, message: 'invalid prompt content' } },
    ] })
    proc.sendInitialize()
    proc.sendUserText('开始')
    await waitFor(() => named(events, 'assistant_text').length === 1)
    expect(await proc.steerUserText('补充', [], 'input-bad')).toBe(true)
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'turn_input_error')).toEqual([{ error: expect.stringContaining('invalid prompt content (code -32602)'), inputId: 'input-bad' }])
    expect(named(events, 'user_input_consumed')).toEqual([])
    expect(named(events, 'result')[0]).toMatchObject({ is_error: false, usage: turnUsage(1) })
  })

  test('a rejected steer does not confirm the steer after it: when agy rejects that one too it is reported, not counted as consumed', async () => {
    const { proc, events } = launch({ prompts: [
      { events: [text('处理中'), { delayMs: 300 }, text('完成')] },
      { reject: { code: -32602, message: 'invalid prompt content' } },
      { reject: { code: -32602, message: 'invalid image' } },
    ] })
    proc.sendInitialize()
    proc.sendUserText('开始')
    await waitFor(() => named(events, 'assistant_text').length === 1)
    expect(await proc.steerUserText('补充一', [], 'input-1')).toBe(true)
    expect(await proc.steerUserText('补充二', [], 'input-2')).toBe(true)
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'turn_input_error').map(event => event.inputId)).toEqual(['input-1', 'input-2'])
    expect(named(events, 'user_input_consumed')).toEqual([])
    expect(named(events, 'result')[0]).toMatchObject({ is_error: false, usage: turnUsage(1) })
  })

  test('stop cancels the native turn with session/cancel; the process keeps running and the next prompt runs in it', async () => {
    const shell = { CommandLine: 'sleep 20' }
    const { proc, fake, events } = launch({ prompts: [
      { events: [tool('call_c', 'run_command', shell), { waitForCancel: true }],
        cancelEvents: [toolUpdate('call_c', 'run_command', shell, 'failed', { rawOutput: { output: '' } })] },
      { events: [text('继续完成。')] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('长任务')
    await waitFor(() => named(events, 'tool_use').length === 1)
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'result')[0]).toMatchObject({ is_error: true, subtype: 'interrupted' })
    expect(named(events, 'tool_result')).toEqual([{ tool_use_id: 'call_c', content: '已中断', is_error: true, parentToolUseId: null }])
    expect(fake.log().filter(entry => entry.type === 'acp-cancel')).toHaveLength(1)
    proc.sendUserText('下一条')
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'result')[1].is_error).toBe(false)
    expect(spawnsOf(fake.log())).toHaveLength(1)
    expect(named(events, 'exit')).toEqual([])
  })

  test('a turn agy does not end after the cancel settles as interrupted; the process is replaced and the next prompt resumes the session with the same MCP servers', async () => {
    const fake = fakeCase({ prompts: [{ events: [{ waitForCancel: true }], onCancel: 'ignore' }, { events: [text('换个方向。')] }] })
    writeFileSync(join(fake.dir, '.mcp.json'), JSON.stringify({ mcpServers: { probe: { command: 'probe-server' } } }))
    const { proc, events } = start(fake, { developerInstructions: '约定' })
    proc.sendInitialize()
    proc.sendUserText('卡住的任务')
    await waitFor(() => named(events, 'turn_started').length === 1)
    await waitFor(() => promptsOf(fake.log()).length === 1)
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 1, 4_000)
    expect(named(events, 'result')[0]).toMatchObject({ subtype: 'interrupted', is_error: true })
    proc.sendUserText('换个方向')
    await waitFor(() => named(events, 'result').length === 2, 8_000)
    expect(named(events, 'result')[1].is_error).toBe(false)
    const log = fake.log()
    expect(spawnsOf(log)).toHaveLength(2)
    const servers = [{ name: 'probe', command: 'probe-server', args: [], env: [] }]
    expect(requestsOf(log, 'session/new')[0].params.mcpServers).toEqual(servers)
    expect(requestsOf(log, 'session/resume')[0].params).toEqual({ sessionId: 'sess-1', cwd: fake.dir, mcpServers: servers,
      _meta: { antigravity: { systemPrompt: { append: '约定' } } } })
    expect(named(events, 'exit')).toEqual([])
    expect(proc.isAlive()).toBe(true)
  })

  test('stop before the prompt reaches agy settles the queued input as interrupted without sending it', async () => {
    const { proc, fake, events } = launch({ prompts: [{}] })
    proc.sendInitialize()
    proc.sendUserText('还在启动时就停')
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'result')[0]).toMatchObject({ subtype: 'interrupted', is_error: true })
    await proc.initializationPromise()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(promptsOf(fake.log())).toEqual([])
  })

  test('model changes: idle applies at once with session/set_model, a busy custom model is sent and confirmed when the turn ends, a rejected one keeps the current model', async () => {
    const { proc, fake, events } = launch({ badModels: ['broken-high'], prompts: [
      {}, { events: [{ delayMs: 300 }, text('慢')] }, {},
    ] }, { resolveModelSlug: (model, effort) => model === 'missing' ? undefined : effort === 'default' ? model : `${model}-${effort}`,
      isCatalogModel: () => false })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    await proc.setModelSettings('gemini-4-carbon', 'low')
    expect(requestsOf(fake.log(), 'session/set_model').map(message => message.params.modelId)).toEqual(['gemini-4-neon-xhigh', 'gemini-4-carbon-low'])
    expect(proc.lastModel).toBe('gemini-4-carbon')
    expect(proc.lastEffort).toBe('low')

    proc.sendUserText('二')
    await waitFor(() => named(events, 'turn_started').length === 2)
    // 运行中的这一轮保持原模型；本轮结束后才下发，agy 确认之前 setModelSettings 不返回（Session 据此不保存选择）。
    let confirmed = false
    const busy = proc.setModelSettings('gemini-3.8-flash', 'high').then(() => { confirmed = true })
    await sleep(50)
    expect(confirmed).toBe(false)
    expect(requestsOf(fake.log(), 'session/set_model')).toHaveLength(2)
    expect(proc.lastModel).toBe('gemini-4-carbon')
    await busy
    expect(named(events, 'result')).toHaveLength(2)
    expect(requestsOf(fake.log(), 'session/set_model').at(-1).params.modelId).toBe('gemini-3.8-flash-high')
    expect(proc.lastModel).toBe('gemini-3.8-flash')
    proc.sendUserText('三')
    await waitFor(() => named(events, 'result').length === 3)
    const log = fake.log()
    // 本轮结束、第三个 prompt 之前已下发，下一轮不再重复。
    expect(requestsOf(log, 'session/set_model').map(message => message.params.modelId))
      .toEqual(['gemini-4-neon-xhigh', 'gemini-4-carbon-low', 'gemini-3.8-flash-high'])
    const methods = messagesOf(log).map(message => message.params?.modelId === 'gemini-3.8-flash-high' ? 'set:new' : message.method)
    expect(methods.indexOf('set:new')).toBeLessThan(methods.lastIndexOf('session/prompt'))
    expect(proc.lastModel).toBe('gemini-3.8-flash')
    expect(spawnsOf(log)).toHaveLength(1)

    expect(String(await settle(proc.setModelSettings('broken', 'high')))).toContain('Unknown model ID: broken-high')
    expect(proc.lastModel).toBe('gemini-3.8-flash')
    expect(String(await settle(proc.setModelSettings('missing', 'xhigh')))).toContain('模型目录中没有 missing/xhigh')
    expect(String(await settle(proc.setModelSettings('gemini-4-neon', 'off')))).toContain('effort 无效')
    // 被拒绝的模型不会在下一轮之前再下发。
    proc.sendUserText('四')
    await waitFor(() => named(events, 'result').length === 4)
    expect(requestsOf(fake.log(), 'session/set_model').filter(message => message.params.modelId === 'broken-high')).toHaveLength(1)
  })

  test('a custom model chosen mid-turn that agy rejects after the process was replaced fails only the model change; the session keeps the model it had', async () => {
    const { proc, fake, events } = launch({ badModels: ['broken-high'], prompts: [
      { events: [{ waitForCancel: true }], onCancel: 'ignore' }, { events: [text('照常。')] },
    ] }, { isCatalogModel: () => false })
    proc.sendInitialize()
    proc.sendUserText('卡住的任务')
    await waitFor(() => promptsOf(fake.log()).length === 1)
    // 执行中只记下；打断超时换掉进程后立即在续接的新进程里下发，agy 拒绝即 setModelSettings 失败，不等下一条消息。
    const change = settle(proc.setModelSettings('broken', 'high'))
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 1, 4_000)
    expect(String(await change)).toContain('Unknown model ID: broken-high')
    expect(named(events, 'exit')).toEqual([])
    expect(proc.isAlive()).toBe(true)
    expect(proc.lastModel).toBe('gemini-4-neon')
    // 新进程续接时先回到原来确认过的模型，记下的新模型随后另行下发并被拒。
    expect(spawnsOf(fake.log())).toHaveLength(2)
    expect(requestsOf(fake.log(), 'session/set_model').map(message => message.params.modelId))
      .toEqual(['gemini-4-neon-xhigh', 'gemini-4-neon-xhigh', 'broken-high'])
    // 下一条消息照常在原模型上执行，不再下发被拒的模型。
    proc.sendUserText('下一条')
    await waitFor(() => named(events, 'result').length === 2, 8_000)
    expect(named(events, 'result')[1].is_error).toBe(false)
    expect(requestsOf(fake.log(), 'session/set_model').filter(message => message.params.modelId === 'broken-high')).toHaveLength(1)
    expect(promptsOf(fake.log())).toHaveLength(2)
    expect(spawnsOf(fake.log())).toHaveLength(2)
  }, 15_000)

  test('a custom model chosen mid-turn is confirmed only when agy takes it after the turn: a rejected one fails the change, the next turn stays on the confirmed model', async () => {
    const { proc, fake, events } = launch({ badModels: ['broken-high'], prompts: [
      { events: [text('处理中'), { delayMs: 300 }, text('完成')] }, { events: [text('二')] }, { events: [{ delayMs: 1_000 }, text('三')] },
    ] }, { isCatalogModel: () => false })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'turn_started').length === 1)
    const rejected = settle(proc.setModelSettings('broken', 'high'))
    await sleep(50)
    // 本轮还在执行：什么都没下发（新会话只在建会话时下发过启动模型）。
    expect(requestsOf(fake.log(), 'session/set_model').map(message => message.params.modelId)).toEqual(['gemini-4-neon-xhigh'])
    expect(String(await rejected)).toContain('切换模型 broken-high 失败：Unknown model ID: broken-high')
    expect(named(events, 'result')[0].is_error).toBe(false)
    expect(proc.lastModel).toBe('gemini-4-neon')
    expect(proc.lastEffort).toBe('xhigh')
    // 下一轮在确认过的模型上执行，不再下发被拒的模型。
    proc.sendUserText('二')
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'result')[1].is_error).toBe(false)
    expect(requestsOf(fake.log(), 'session/set_model').map(message => message.params.modelId)).toEqual(['gemini-4-neon-xhigh', 'broken-high'])
    // kill 之前还没下发的设置以「进程已关闭」结束，不会悬着。
    proc.sendUserText('三')
    await waitFor(() => named(events, 'turn_started').length === 3)
    const pending = settle(proc.setModelSettings('gemini-4-carbon', 'low'))
    await proc.kill(1_000)
    expect(String(await pending)).toContain('进程已关闭')
    expect(requestsOf(fake.log(), 'session/set_model').map(message => message.params.modelId)).toEqual(['gemini-4-neon-xhigh', 'broken-high'])
    expect(spawnsOf(fake.log())).toHaveLength(1)
  })

  test('a catalog model chosen mid-turn returns at once, does not wait for the turn and is sent right before the next prompt', async () => {
    const { proc, fake, events } = launch({ prompts: [
      { events: [text('处理中'), { delayMs: 400 }, text('完成')] }, { events: [text('二')] },
    ] }, { isCatalogModel: model => model === 'gemini-4-carbon' })
    const setModel = () => requestsOf(fake.log(), 'session/set_model').map(message => message.params.modelId)
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'turn_started').length === 1)
    await proc.setModelSettings('gemini-4-carbon', 'low')
    // Returned while the turn still runs (Session saves it and holds no message); the running turn keeps its model.
    expect(named(events, 'result')).toHaveLength(0)
    expect(setModel()).toEqual(['gemini-4-neon-xhigh'])
    expect(proc.lastModel).toBe('gemini-4-neon')
    await waitFor(() => named(events, 'result').length === 1)
    await sleep(50)
    expect(setModel()).toEqual(['gemini-4-neon-xhigh'])
    proc.sendUserText('二')
    await waitFor(() => named(events, 'result').length === 2)
    expect(setModel()).toEqual(['gemini-4-neon-xhigh', 'gemini-4-carbon-low'])
    const methods = messagesOf(fake.log()).map(message => message.params?.modelId === 'gemini-4-carbon-low' ? 'set:new' : message.method)
    expect(methods.indexOf('set:new')).toBeLessThan(methods.lastIndexOf('session/prompt'))
    expect(proc.lastModel).toBe('gemini-4-carbon')
    expect(named(events, 'result')[1].is_error).toBe(false)
  })

  test('the first resume handshake keeps the model it started with: a custom model chosen meanwhile follows it, and a rejection does not fail startup', async () => {
    const fake = fakeCase({ resumeDelayMs: 300, badModels: ['broken-high'], prompts: [{ events: [text('照常。')] }] })
    const { proc, events } = start(fake, { launch: { kind: 'resume', source: { provider: 'agy', sessionId: 'conv-saved', cwd: fake.dir } },
      isCatalogModel: model => model !== 'broken' })
    const setModel = () => requestsOf(fake.log(), 'session/set_model').map(message => message.params.modelId)
    proc.sendInitialize()
    await waitFor(() => requestsOf(fake.log(), 'session/resume').length === 1)
    // Chosen while session/resume is still pending: a custom id agy does not know.
    const rejected = settle(proc.setModelSettings('broken', 'high'))
    await proc.initializationPromise()
    expect(String(await rejected)).toContain('Unknown model ID: broken-high')
    expect(setModel()).toEqual(['gemini-4-neon-xhigh', 'broken-high'])
    expect(proc.isAlive()).toBe(true)
    expect(proc.sessionId).toBe('conv-saved')
    expect(proc.lastModel).toBe('gemini-4-neon')
    proc.sendUserText('继续')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'result')[0].is_error).toBe(false)
    expect(setModel()).toEqual(['gemini-4-neon-xhigh', 'broken-high'])
  })

  test('a catalog model chosen during the first resume handshake returns at once and goes out before the first prompt', async () => {
    const fake = fakeCase({ resumeDelayMs: 300, prompts: [{ events: [text('继续。')] }] })
    const { proc, events } = start(fake, { launch: { kind: 'resume', source: { provider: 'agy', sessionId: 'conv-saved', cwd: fake.dir } },
      isCatalogModel: () => true })
    const setModel = () => requestsOf(fake.log(), 'session/set_model').map(message => message.params.modelId)
    proc.sendInitialize()
    await waitFor(() => requestsOf(fake.log(), 'session/resume').length === 1)
    await proc.setModelSettings('gemini-4-carbon', 'low')
    expect(setModel()).toEqual([])
    await proc.initializationPromise()
    expect(setModel()).toEqual(['gemini-4-neon-xhigh'])
    proc.sendUserText('继续')
    await waitFor(() => named(events, 'result').length === 1)
    expect(setModel()).toEqual(['gemini-4-neon-xhigh', 'gemini-4-carbon-low'])
    expect(proc.lastModel).toBe('gemini-4-carbon')
  })

  test('thoughts become thinking progress and close the text block; plan updates become the turn plan', async () => {
    const { proc, events } = launch({ prompts: [{ events: [text('先想想'), thought('需要'), thought('检查两处'),
      { sessionUpdate: 'plan', entries: [{ content: '读代码', status: 'completed', priority: 'high' }, { content: '改代码', status: 'in_progress' }, { content: '' }] },
      text('好了')] }] })
    proc.sendInitialize()
    proc.sendUserText('规划')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'thinking_progress')).toEqual([{ estimatedTokens: 1 }, { estimatedTokens: 2 }])
    expect(named(events, 'assistant_block_stop').map(stop => stop.index)).toEqual(['agy:1:text1', 'agy:1:text2'])
    expect(named(events, 'turn_plan_updated')).toEqual([{ threadId: 'sess-1', turnId: 'agy:1', explanation: null,
      plan: [{ step: '读代码', status: 'completed' }, { step: '改代码', status: 'inProgress' }] }])
  })

  test('invoke_subagent shows as an Agent with a background task that settles when the turn ends; an interrupted turn stops it', async () => {
    const launchArgs = { Model: 'inherit', Prompt: '运行 echo sub-ok 并报告输出', Role: '命令执行者', TypeName: 'self', Workspace: 'inherit' }
    const { proc, events } = launch({ prompts: [
      { events: [tool('call_a', 'invoke_subagent', launchArgs), toolUpdate('call_a', 'invoke_subagent', launchArgs, 'completed'),
        text('已启动子 Agent。'), { delayMs: 30 }, text('子 Agent 报告：sub-ok')] },
      { events: [tool('call_b', 'browser_subagent', { Task: '打开网页' }), { waitForCancel: true }] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('派个子 Agent')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'tool_use')[0]).toEqual({ id: 'call_a', name: 'Agent',
      input: { description: '命令执行者', prompt: '运行 echo sub-ok 并报告输出', subagent_type: 'self' }, parentToolUseId: null })
    expect(named(events, 'bg_task_started')[0]).toEqual({ task_id: 'call_a', tool_use_id: 'call_a', task_type: 'agent',
      description: '命令执行者', prompt: '运行 echo sub-ok 并报告输出', subagent_type: 'self', model: 'gemini-4-neon', effort: 'xhigh' })
    expect(named(events, 'bg_task_settled')).toEqual([{ task_id: 'call_a', tool_use_id: 'call_a', status: 'completed', summary: '' }])
    expect(order(events, ([name]) => name === 'bg_task_settled')).toBeLessThan(order(events, ([name]) => name === 'result'))

    proc.sendUserText('浏览器子 Agent')
    await waitFor(() => named(events, 'bg_task_started').length === 2)
    expect(named(events, 'bg_task_started')[1]).toMatchObject({ task_id: 'call_b', description: '浏览器子 Agent', prompt: '打开网页' })
    expect(named(events, 'bg_task_started')[1].model).toBeUndefined()
    expect(named(events, 'bg_task_started')[1].effort).toBeUndefined()
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'bg_task_settled')[1]).toEqual({ task_id: 'call_b', tool_use_id: 'call_b', status: 'stopped', summary: '' })
  })

  test('a subagent model slug supplies its own effort only when confirmed by the catalog', async () => {
    const { proc, events } = launch({ prompts: [{ events: [
      tool('known', 'invoke_subagent', { Model: 'gemini-4-neon-low', Prompt: '检查输入' }),
      tool('unknown', 'invoke_subagent', { Model: 'custom-low', Prompt: '检查输出' }),
    ] }] }, { isCatalogModel: model => model === 'gemini-4-neon' })
    proc.sendInitialize()
    proc.sendUserText('交叉检查')
    await waitFor(() => named(events, 'result').length === 1)
    const [known, unknown] = named(events, 'bg_task_started')
    expect(known).toMatchObject({ model: 'gemini-4-neon', effort: 'low' })
    expect(unknown.model).toBe('custom-low')
    expect(unknown.effort).toBeUndefined()
  })
})

describe('AgyProcess step lists, background commands, schedules and wake-ups', () => {
  test('a fresh process tracks no background commands', async () => {
    const { proc } = launch({})
    expect(await proc.backgroundProcessCount()).toBe(0)
    proc.sendInitialize()
    await proc.initializationPromise()
    expect(await proc.backgroundProcessCount()).toBe(0)
  })

  test('update_steps becomes one plan update between text blocks and never a tool; a failed call is a failed tool; one without steps emits nothing', async () => {
    const { proc, events } = launch({ prompts: [
      { events: [text('先列计划。'), tool('call_steps', 'update_steps', STEPS_INPUT),
        toolUpdate('call_steps', 'update_steps', STEPS_INPUT, 'completed'), text('开始执行。')] },
      { events: [tool('call_bad', 'update_steps', STEPS_INPUT),
        toolUpdate('call_bad', 'update_steps', STEPS_INPUT, 'failed', { rawOutput: 'bad steps' })] },
      { events: [text('甲'), tool('call_empty', 'update_steps', {}), toolUpdate('call_empty', 'update_steps', {}, 'completed'), text('乙')] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('列计划')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'turn_plan_updated')).toEqual([{ threadId: 'sess-1', turnId: 'agy:1', explanation: null, plan: STEPS_PLAN }])
    expect(named(events, 'tool_use')).toEqual([])
    expect(named(events, 'tool_result')).toEqual([])
    // 计划是本轮的一个新条目：之前的正文段先收尾，之后的正文另起一段。
    const stopBefore = order(events, ([name, payload]) => name === 'assistant_block_stop' && payload.index === 'agy:1:text1')
    const plan = order(events, ([name]) => name === 'turn_plan_updated')
    expect(stopBefore).toBeGreaterThanOrEqual(0)
    expect(stopBefore).toBeLessThan(plan)
    expect(plan).toBeLessThan(order(events, ([name, payload]) => name === 'assistant_text' && payload.text === '开始执行。'))
    expect(named(events, 'assistant_text').map(entry => [entry.text, entry.uuid]))
      .toEqual([['先列计划。', 'agy:1:text1'], ['开始执行。', 'agy:1:text2']])

    proc.sendUserText('再列一次')
    await waitFor(() => named(events, 'result').length === 2)
    // agy 拒绝的调用没有更新它自己的清单：不出计划，如实显示为一条失败的工具。
    expect(named(events, 'turn_plan_updated')).toHaveLength(1)
    expect(named(events, 'tool_use')).toEqual([{ id: 'call_bad', name: 'update_steps', input: STEPS_INPUT, parentToolUseId: null }])
    expect(named(events, 'tool_result')).toEqual([{ tool_use_id: 'call_bad', content: 'bad steps', is_error: true, parentToolUseId: null }])
    expect(order(events, ([name]) => name === 'tool_use')).toBeLessThan(order(events, ([name]) => name === 'tool_result'))

    proc.sendUserText('第三次')
    await waitFor(() => named(events, 'result').length === 3)
    // 完成了却没有步骤数组：没有计划、没有工具行，正文也不因它分段。
    expect(named(events, 'turn_plan_updated')).toHaveLength(1)
    expect(named(events, 'tool_use')).toHaveLength(1)
    expect(named(events, 'tool_result')).toHaveLength(1)
    expect(named(events, 'assistant_text').filter(entry => entry.uuid.startsWith('agy:3:')))
      .toEqual([{ uuid: 'agy:3:text1', text: '甲', parentToolUseId: null }, { uuid: 'agy:3:text1', text: '乙', parentToolUseId: null }])
    expect(named(events, 'result').map(result => result.is_error)).toEqual([false, false, false])
  })

  test('a run_command still running past WaitMsBeforeAsync becomes a background task; agy reporting its end settles the task with the output', async () => {
    const sleepFive = { CommandLine: 'sleep 5', WaitMsBeforeAsync: 500, toolSummary: 'Sleep five' }
    const { proc, events } = launchBg({ prompts: [{ events: [
      tool('call_bg', 'run_command', sleepFive), { delayMs: 1_000 },
      toolUpdate('call_bg', 'run_command', sleepFive, 'completed', exited(0, 'X')), text('睡醒了。'),
    ] }] })
    proc.sendInitialize()
    proc.sendUserText('后台睡五秒')
    await waitFor(() => named(events, 'bg_task_updated').length === 1)
    // 非常驻的后台命令让 prompt 开到它结束为止；工具行已经以「转入后台」收尾。
    expect(named(events, 'result')).toEqual([])
    expect(named(events, 'tool_result')).toEqual([{ tool_use_id: 'call_bg', parentToolUseId: null, is_error: false,
      content: expect.stringContaining('已转入后台运行') }])
    expect(named(events, 'bg_task_started')).toEqual([{ task_id: 'call_bg', tool_use_id: 'call_bg', task_type: 'local_bash', description: 'Sleep five' }])
    expect(named(events, 'bg_task_updated')).toEqual([{ task_id: 'call_bg', patch: { is_backgrounded: true } }])
    const closed = order(events, ([name]) => name === 'tool_result')
    const started = order(events, ([name]) => name === 'bg_task_started')
    expect(closed).toBeLessThan(started)
    expect(started).toBeLessThan(order(events, ([name]) => name === 'bg_task_updated'))
    expect(await proc.backgroundProcessCount()).toBe(1)

    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'bg_task_settled')).toEqual([{ task_id: 'call_bg', tool_use_id: 'call_bg', status: 'completed',
      summary: expect.stringContaining('Command output:\nX') }])
    expect(await proc.backgroundProcessCount()).toBe(0)
    // 命令的结束只结算任务行，工具行不会有第二个结果。
    expect(named(events, 'tool_result')).toHaveLength(1)
    expect(named(events, 'result')[0]).toMatchObject({ subtype: 'success', is_error: false })
    expect(named(events, 'scheduled_turn_input')).toEqual([])
  })

  test('an interim agent message while a non-daemon background command keeps the prompt open closes at usage_update (or idle fallback) before the command finishes', async () => {
    const watch = { CommandLine: 'interest-card-cli review status --watch', WaitMsBeforeAsync: 500, toolSummary: 'Watch review status' }
    // 1) 实测（agy 1.5.27）每步模型调用结束即发 usage_update：过渡回复当即发 assistant_block_stop 上卡，不等后台命令结束；
    //    2) 若某模型/网关未发 usage_update，后台等待期间正文停止增量满 backgroundTextFlushMs 同样兜底收尾，且不拆连续增量。
    const { proc, events } = launchBg({ prompts: [
      { events: [
        usageUpdate(14_900),
        tool('call_watch', 'run_command', watch),
        { delayMs: 600 },
        text('已在后台挂好审核监听，'), text('过审后立即通知你。'),
        usageUpdate(15_145),
        { delayMs: 500 },
        toolUpdate('call_watch', 'run_command', watch, 'completed', exited(0, '{"status":"online"}')),
        text('\n\n审核已通过，正在处理后续步骤。'),
        usageUpdate(15_430),
      ] },
      { events: [
        tool('call_watch_nou', 'run_command', watch),
        { delayMs: 600 },
        text('未报 usage '), { delayMs: 40 }, text('也照常收尾。'),
        { waitForCancel: true },
      ] },
    ] }, { backgroundTextFlushMs: 120 })
    proc.sendInitialize()
    proc.sendUserText('盯着审核')
    // 后台命令仍在运行（result 尚未到达），过渡回复已经收尾成第一段，Session 可立即把它写入飞书卡片。
    await waitFor(() => named(events, 'assistant_block_stop').length === 1)
    expect(named(events, 'result')).toEqual([])
    expect(await proc.backgroundProcessCount()).toBe(1)
    expect(named(events, 'assistant_block_stop')).toEqual([{ index: 'agy:1:text1', parentToolUseId: null }])

    await waitFor(() => named(events, 'result').length === 1)
    const interimStop = order(events, ([name, payload]) => name === 'assistant_block_stop' && payload.index === 'agy:1:text1')
    const bgSettled = order(events, ([name]) => name === 'bg_task_settled')
    const finalStart = order(events, ([name, payload]) => name === 'assistant_text' && payload.uuid === 'agy:1:text2')
    expect(interimStop).toBeLessThan(bgSettled)
    expect(bgSettled).toBeLessThan(finalStart)
    expect(named(events, 'assistant_block_stop')).toEqual([
      { index: 'agy:1:text1', parentToolUseId: null },
      { index: 'agy:1:text2', parentToolUseId: null },
    ])

    proc.sendUserText('无 usage 兜底')
    await waitFor(() => named(events, 'assistant_block_stop').some(stop => stop.index === 'agy:2:text1'))
    expect(named(events, 'result')).toHaveLength(1)
    expect(named(events, 'assistant_text').filter(entry => entry.uuid.startsWith('agy:2:')))
      .toEqual([
        { uuid: 'agy:2:text1', text: '未报 usage ', parentToolUseId: null },
        { uuid: 'agy:2:text1', text: '也照常收尾。', parentToolUseId: null },
      ])
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 2)
  })

  test('background endings: a non-zero exit fails, a kill without output is stopped; a quick command and one without a valid wait stay ordinary tools', async () => {
    const cmd = (summary: string) => ({ CommandLine: `run ${summary}`, WaitMsBeforeAsync: 500, toolSummary: summary })
    const noWait = { CommandLine: 'make' }
    const badWait = { CommandLine: 'make test', WaitMsBeforeAsync: 'soon' }
    const { proc, events } = launchBg({ prompts: [{ events: [
      tool('call_fail', 'run_command', cmd('fails')), tool('call_kill', 'run_command', cmd('killed')),
      { delayMs: 1_000 },
      toolUpdate('call_fail', 'run_command', cmd('fails'), 'completed', exited(2, 'boom')),
      // 实测被终止（manage_task kill、打断）的命令：failed 且没有输出。
      toolUpdate('call_kill', 'run_command', cmd('killed'), 'failed', { rawOutput: { output: '' } }),
      tool('call_quick', 'run_command', cmd('quick')), { delayMs: 100 },
      toolUpdate('call_quick', 'run_command', cmd('quick'), 'completed', exited(0, 'ok')),
      // 没有 WaitMsBeforeAsync，或者它无效（按上限 10 秒）：这么短的时间里不转入后台。
      tool('call_nowait', 'run_command', noWait), tool('call_badwait', 'run_command', badWait), { delayMs: 900 },
      toolUpdate('call_nowait', 'run_command', noWait, 'completed', exited(0, 'built')),
      toolUpdate('call_badwait', 'run_command', badWait, 'completed', exited(0, 'tested')),
    ] }] })
    proc.sendInitialize()
    proc.sendUserText('跑几个命令')
    await waitFor(() => named(events, 'bg_task_updated').length === 2)
    expect(await proc.backgroundProcessCount()).toBe(2)
    await waitFor(() => named(events, 'result').length === 1, 8_000)
    expect(named(events, 'bg_task_started').map(task => task.task_id)).toEqual(['call_fail', 'call_kill'])
    expect(named(events, 'bg_task_settled')).toEqual([
      { task_id: 'call_fail', tool_use_id: 'call_fail', status: 'failed', summary: expect.stringContaining('boom') },
      { task_id: 'call_kill', tool_use_id: 'call_kill', status: 'stopped', summary: '已终止' },
    ])
    expect(await proc.backgroundProcessCount()).toBe(0)
    const resultsOf = (id: string) => named(events, 'tool_result').filter(result => result.tool_use_id === id)
    for (const id of ['call_fail', 'call_kill']) {
      expect(resultsOf(id)).toEqual([{ tool_use_id: id, parentToolUseId: null, is_error: false, content: expect.stringContaining('已转入后台运行') }])
    }
    for (const [id, output] of [['call_quick', 'ok'], ['call_nowait', 'built'], ['call_badwait', 'tested']] as const) {
      expect(resultsOf(id)).toEqual([{ tool_use_id: id, content: expect.stringContaining(output), is_error: false, parentToolUseId: null }])
    }
    expect(named(events, 'result')[0]).toMatchObject({ subtype: 'success', is_error: false })
  })

  test('a daemon command still running when its prompt ends becomes a resident task; its end settles it without a wake-up; agy output afterwards gets its own turn ending after the quiet period', async () => {
    const server = { CommandLine: 'npm run dev', WaitMsBeforeAsync: 500, IsDaemon: true, toolSummary: 'Dev server' }
    const { proc, fake, events } = launchBg({ prompts: [{
      events: [tool('call_d', 'run_command', server), text('服务已在后台启动。')],
      after: [{ delayMs: 300 }, toolUpdate('call_d', 'run_command', server, 'completed', exited(0, 'server stopped')),
        { delayMs: 400 }, text('WOKE')],
    }] })
    const times: Record<string, number> = {}
    proc.on('assistant_text', (payload: any) => { if (payload.text === 'WOKE') times.woke = Date.now() })
    proc.on('result', () => { times[`result${named(events, 'result').length}`] = Date.now() })
    proc.sendInitialize()
    proc.sendUserText('启动开发服务器')
    await waitFor(() => named(events, 'result').length === 1)
    // prompt 结束时（转入后台的计时还没到）命令仍在跑：常驻后台任务，不是失败，也不是「本轮结束时工具仍未完成」。
    expect(named(events, 'tool_result')).toEqual([{ tool_use_id: 'call_d', parentToolUseId: null, is_error: false,
      content: expect.stringContaining('已转入后台常驻运行') }])
    expect(named(events, 'bg_task_started')).toEqual([{ task_id: 'call_d', tool_use_id: 'call_d', task_type: 'local_bash', description: 'Dev server', daemon: true }])
    expect(named(events, 'bg_task_updated')).toEqual([{ task_id: 'call_d', patch: { is_backgrounded: true, daemon: true } }])
    expect(order(events, ([name]) => name === 'bg_task_updated')).toBeLessThan(order(events, ([name]) => name === 'result'))
    expect(named(events, 'result')[0]).toMatchObject({ subtype: 'success', is_error: false, usage: turnUsage(1) })
    expect(await proc.backgroundProcessCount()).toBe(1)

    await waitFor(() => named(events, 'bg_task_settled').length === 1)
    expect(named(events, 'bg_task_settled')).toEqual([{ task_id: 'call_d', tool_use_id: 'call_d', status: 'completed',
      summary: expect.stringContaining('server stopped') }])
    expect(await proc.backgroundProcessCount()).toBe(0)
    // 只是命令结束、agy 还没有输出：不开唤醒轮。
    await sleep(100)
    expect(named(events, 'scheduled_turn_input')).toEqual([])
    expect(named(events, 'turn_started')).toHaveLength(1)

    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'scheduled_turn_input')).toEqual([{ text: '后台命令结束：Dev server', promptId: 'agy:2', trigger: 'bg_task_resume' }])
    expect(named(events, 'turn_started')[1]).toEqual({ turn_id: 'agy:2', thread_id: 'sess-1' })
    const wake = order(events, ([name]) => name === 'scheduled_turn_input')
    const started = order(events, ([name, payload]) => name === 'turn_started' && payload.turn_id === 'agy:2')
    expect(wake).toBeLessThan(started)
    expect(started).toBeLessThan(order(events, ([name, payload]) => name === 'assistant_text' && payload.text === 'WOKE'))
    expect(named(events, 'assistant_text').at(-1)).toEqual({ uuid: 'agy:2:text1', text: 'WOKE', parentToolUseId: null })
    expect(named(events, 'result')[1]).toMatchObject({ subtype: 'success', is_error: false, usage: null })
    // 唤醒没有结束信号：静默 autonomousQuietMs 之后才结束；它也不往 agy 发 prompt。
    expect(times.result2! - times.woke!).toBeGreaterThanOrEqual(BG_TIMING.autonomousQuietMs - 20)
    expect(promptsOf(fake.log())).toHaveLength(1)
  })

  test('an interrupted prompt does not move its unfinished command to the background', async () => {
    const server = { CommandLine: 'npm run dev', WaitMsBeforeAsync: 500, IsDaemon: true, toolSummary: 'Dev server' }
    const { proc, events } = launchBg({ prompts: [{ events: [tool('call_i', 'run_command', server), { waitForCancel: true }] }] })
    proc.sendInitialize()
    proc.sendUserText('启动后马上停')
    await waitFor(() => named(events, 'tool_use').length === 1)
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'result')[0]).toMatchObject({ subtype: 'interrupted', is_error: true })
    expect(named(events, 'tool_result')).toEqual([{ tool_use_id: 'call_i', content: '已中断', is_error: true, parentToolUseId: null }])
    // 转入后台的计时随本轮一起取消。
    await sleep(700)
    expect(named(events, 'bg_task_started')).toEqual([])
    expect(named(events, 'bg_task_updated')).toEqual([])
    expect(named(events, 'tool_result')).toHaveLength(1)
    expect(await proc.backgroundProcessCount()).toBe(0)
  })

  test('schedule: registered once agy keeps it pending, its firing inside the prompt adds nothing; an immediate failure is a failed tool', async () => {
    const once = { DurationSeconds: 15, Prompt: 'X' }
    const bad = { CronExpression: 'not a cron', Prompt: 'Y' }
    const { proc, events } = launchBg({ prompts: [{ events: [
      tool('call_s', 'schedule', once), { delayMs: 300 }, toolUpdate('call_s', 'schedule', once, 'completed', { rawOutput: 'Timer fired' }),
      tool('call_bad', 'schedule', bad), toolUpdate('call_bad', 'schedule', bad, 'failed', { rawOutput: 'invalid cron expression' }),
      text('好的。'),
    ] }] })
    proc.sendInitialize()
    proc.sendUserText('15 秒后提醒我')
    await waitFor(() => named(events, 'tool_result').length === 1)
    expect(named(events, 'tool_use')[0]).toEqual({ id: 'call_s', name: 'AgySchedule', input: once, parentToolUseId: null })
    const [registered] = named(events, 'tool_result')
    expect(registered).toMatchObject({ tool_use_id: 'call_s', is_error: false, parentToolUseId: null })
    expect(registered.content).toStartWith('已登记：15 秒后')
    expect(named(events, 'result')).toEqual([])
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'tool_result')).toEqual([registered,
      { tool_use_id: 'call_bad', content: 'invalid cron expression', is_error: true, parentToolUseId: null }])
    expect(named(events, 'bg_task_started')).toEqual([])
    expect(await proc.backgroundProcessCount()).toBe(0)
    expect(named(events, 'result')[0]).toMatchObject({ subtype: 'success', is_error: false })
  })

  test('a resident cron left registered: agy output outside any prompt opens a scheduled wake-up carrying the schedule prompt', async () => {
    const cron = { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: '检查构建状态' }
    const { proc, events } = launchBg({ prompts: [{
      events: [tool('call_cron', 'schedule', cron), { delayMs: 150 }, text('已设定。')],
      after: [{ delayMs: 300 }, thought('检查构建'), usageUpdate(100), text('构建正常。')],
    }] })
    // 很早以前的命令没有可见汇报，不能因这次定时任务的思考/用量更新重新成为唤醒来由。
    proc.once('result', () => {
      Object.assign(proc, { wakeHint: { trigger: 'bg_task_resume', text: '旧命令', at: Date.now() - 180_000 } })
    })
    proc.sendInitialize()
    proc.sendUserText('每五分钟检查构建')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'tool_result')).toEqual([{ tool_use_id: 'call_cron', parentToolUseId: null, is_error: false,
      content: expect.stringContaining('已登记：cron */5 * * * *') }])
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'scheduled_turn_input')).toEqual([{ text: '检查构建状态', promptId: 'agy:2', trigger: 'scheduled_wakeup' }])
    expect(named(events, 'assistant_text').at(-1)).toEqual({ uuid: 'agy:2:text1', text: '构建正常。', parentToolUseId: null })
    expect(named(events, 'result')[1]).toMatchObject({ subtype: 'success', is_error: false, usage: null })
  })

  test('a background command that ended inside a prompt does not relabel a later wake-up: a resident cron firing afterwards is still a scheduled wake-up', async () => {
    const sleepOne = { CommandLine: 'sleep 1', WaitMsBeforeAsync: 500, toolSummary: 'Sleep one' }
    const cron = { CronExpression: '* * * * *', IsDaemon: true, Prompt: '检查构建状态' }
    const { proc, events } = launchBg({ prompts: [{
      events: [tool('call_bg', 'run_command', sleepOne), { delayMs: 700 },
        toolUpdate('call_bg', 'run_command', sleepOne, 'completed', exited(0, 'done')),
        tool('call_cron', 'schedule', cron), { delayMs: 100 }, text('都安排好了。')],
      after: [{ delayMs: 300 }, text('构建正常。')],
    }] })
    proc.sendInitialize()
    proc.sendUserText('睡一秒再设个定时')
    await waitFor(() => named(events, 'result').length === 2, 8_000)
    // 命令在本轮里结束、也在本轮里处理完了：它不是之后这次唤醒的来由。
    expect(named(events, 'bg_task_settled')).toEqual([expect.objectContaining({ task_id: 'call_bg', status: 'completed' })])
    expect(named(events, 'scheduled_turn_input')).toEqual([{ text: '检查构建状态', promptId: 'agy:2', trigger: 'scheduled_wakeup' }])
  })

  test('a resident one-shot schedule that fires after its prompt ended labels the wake-up with its prompt', async () => {
    const reminder = { DurationSeconds: 60, IsDaemon: true, Prompt: '提醒喝水' }
    const { proc, events } = launchBg({ prompts: [{
      events: [tool('call_once', 'schedule', reminder), text('一分钟后提醒。')],
      after: [{ delayMs: 200 }, toolUpdate('call_once', 'schedule', reminder, 'completed', { rawOutput: 'Timer fired' }),
        { delayMs: 100 }, text('该喝水了。')],
    }] })
    proc.sendInitialize()
    proc.sendUserText('一分钟后提醒我喝水')
    await waitFor(() => named(events, 'result').length === 1)
    // 本轮在登记计时到点之前就结束了：结束时登记。
    expect(named(events, 'tool_result')).toEqual([{ tool_use_id: 'call_once', parentToolUseId: null, is_error: false,
      content: expect.stringContaining('已登记：60 秒后') }])
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'tool_result')).toHaveLength(1)
    expect(named(events, 'scheduled_turn_input')).toEqual([{ text: '提醒喝水', promptId: 'agy:2', trigger: 'scheduled_wakeup' }])
  })

  test('output agy pushes after a prompt does not hold up the next prompt and is not lost: arriving between prompts it becomes its own wake-up', async () => {
    const { proc, fake, events } = launchBg({ prompts: [
      { events: [text('一')], after: [{ delayMs: 800 }, text('迟到的输出')] },
      { events: [text('二')] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('第一条')
    await waitFor(() => named(events, 'result').length === 1)
    const sent = Date.now()
    proc.sendUserText('第二条')
    await waitFor(() => named(events, 'result').length === 2)
    expect(Date.now() - sent).toBeLessThan(600)
    expect(fake.log().some(entry => entry.type === 'acp-after-done')).toBe(false)
    expect(named(events, 'scheduled_turn_input')).toEqual([])
    await waitFor(() => named(events, 'result').length === 3, 3_000)
    expect(named(events, 'scheduled_turn_input')).toEqual([{ text: 'Antigravity CLI 自行唤醒，继续处理后台工作', promptId: 'agy:3', trigger: 'bg_task_resume' }])
    expect(named(events, 'assistant_text').at(-1)).toEqual({ uuid: 'agy:3:text1', text: '迟到的输出', parentToolUseId: null })
    expect(named(events, 'result')[2]).toMatchObject({ subtype: 'success', is_error: false, usage: null })
  })

  test('outside a prompt, thoughts alone and late updates of tools from a finished prompt open no wake-up', async () => {
    const read = { Path: '/w/a.txt' }
    const ask = { questions: [{ question: '继续吗？', options: ['是', '否'], is_multi_select: false }] }
    const { proc, fake, events } = launchBg({ prompts: [{
      events: [tool('call_r', 'read_file', read), toolUpdate('call_r', 'read_file', read, 'completed', ran('a')),
        tool('call_q', 'ask_question', ask), text('读完了。')],
      after: [{ delayMs: 100 }, thought('要不要再看看'), thought('不用了'),
        toolUpdate('call_r', 'read_file', read, 'completed', ran('a')), toolUpdate('call_q', 'ask_question', ask, 'completed')],
    }] })
    proc.sendInitialize()
    proc.sendUserText('读文件')
    await waitFor(() => named(events, 'result').length === 1)
    const seen = events.length
    await waitFor(() => fake.log().some(entry => entry.type === 'acp-after-done'))
    await sleep(BG_TIMING.autonomousQuietMs + 100)
    expect(named(events, 'scheduled_turn_input')).toEqual([])
    expect(events.slice(seen)).toEqual([])
  })

  test('a message steered during a wake-up joins it: the prompt goes out at once, consumption is reported, and the wake-up ends when that prompt returns', async () => {
    const { proc, fake, events } = launchBg({ prompts: [
      { events: [text('好的。')], after: [{ delayMs: 100 }, text('后台有新情况。')] },
      { events: [text('收到新消息。')] },
    ] }, { autonomousQuietMs: 3_000 })
    proc.sendInitialize()
    proc.sendUserText('开始')
    await waitFor(() => named(events, 'assistant_text').some(entry => entry.text === '后台有新情况。'))
    expect(named(events, 'scheduled_turn_input')).toHaveLength(1)
    const asked = Date.now()
    expect(await proc.steerUserText('新消息', [], 'input-wake')).toBe(true)
    await waitFor(() => named(events, 'result').length === 2, 2_500)
    // 以并入的 prompt 返回为结束，不等 3 秒的静默期；唤醒没有再单独结算一次。
    expect(Date.now() - asked).toBeLessThan(1_500)
    expect(named(events, 'result')).toHaveLength(2)
    expect(named(events, 'user_input_consumed')).toEqual([{ inputId: 'input-wake' }])
    expect(promptsOf(fake.log()).map(textOf)).toEqual(['开始', '新消息'])
    const consumed = order(events, ([name]) => name === 'user_input_consumed')
    const batchEnd = order(events, ([name]) => name === 'input_batch_end')
    const reply = order(events, ([name, payload]) => name === 'assistant_text' && payload.text === '收到新消息。')
    expect(consumed).toBeGreaterThan(order(events, ([name, payload]) => name === 'assistant_text' && payload.text === '后台有新情况。'))
    expect(batchEnd).toBeGreaterThan(consumed)
    expect(reply).toBeGreaterThan(batchEnd)
    expect(reply).toBeLessThan(lastIndexOf(events, 'result'))
    // 唤醒里有一段没有用量：整轮为 MISS，不拿这个 prompt 的用量充数。
    expect(named(events, 'result')[1]).toMatchObject({ subtype: 'success', is_error: false, usage: null })
    expect(named(events, 'turn_started').map(started => started.turn_id)).toEqual(['agy:1', 'agy:2'])
    expect(named(events, 'scheduled_turn_input')).toHaveLength(1)
  })

  test('a steer agy rejects during a wake-up is reported as not delivered and the wake-up carries on, ending after its quiet period as a success', async () => {
    const { proc, fake, events } = launchBg({ prompts: [
      { events: [text('好的。')], after: [{ delayMs: 100 }, text('后台有新情况。')] },
      { reject: { code: -32602, message: 'Invalid prompt' } },
    ] }, { autonomousQuietMs: 400 })
    proc.sendInitialize()
    proc.sendUserText('开始')
    await waitFor(() => named(events, 'assistant_text').some(entry => entry.text === '后台有新情况。'))
    expect(await proc.steerUserText('坏消息', [], 'input-bad')).toBe(true)
    await waitFor(() => named(events, 'turn_input_error').length === 1)
    expect(named(events, 'turn_input_error')[0]).toMatchObject({ inputId: 'input-bad' })
    expect(named(events, 'user_input_consumed')).toEqual([])
    await waitFor(() => named(events, 'result').length === 2, 2_500)
    expect(named(events, 'result')[1]).toMatchObject({ subtype: 'success', is_error: false, usage: null })
    expect(promptsOf(fake.log()).map(textOf)).toEqual(['开始', '坏消息'])
  })

  test('a new message sent during a wake-up (Session already opened its card) joins the wake-up as its prompt instead of ending it early', async () => {
    const { proc, fake, events } = launchBg({ prompts: [
      { events: [text('好的。')], after: [{ delayMs: 100 }, text('后台有新情况。')] },
      { events: [text('回答新消息。')] },
    ] }, { autonomousQuietMs: 3_000 })
    proc.sendInitialize()
    proc.sendUserText('开始')
    await waitFor(() => named(events, 'assistant_text').some(entry => entry.text === '后台有新情况。'))
    const sent = Date.now()
    proc.sendUserText('新消息')
    await waitFor(() => named(events, 'result').length === 2, 2_500)
    expect(Date.now() - sent).toBeLessThan(1_500)
    expect(promptsOf(fake.log()).map(textOf)).toEqual(['开始', '新消息'])
    // 再发一次 turn_started：Session 据此认领为这条消息开好的卡。
    expect(named(events, 'turn_started').map(started => started.turn_id)).toEqual(['agy:1', 'agy:2', 'agy:2'])
    expect(named(events, 'scheduled_turn_input')).toHaveLength(1)
    // 回复在这一轮唯一的 result 之前：不会有唤醒的 result 抢先把用户这一轮的卡收尾。
    const reply = order(events, ([name, payload]) => name === 'assistant_text' && payload.text === '回答新消息。')
    expect(reply).toBeGreaterThan(-1)
    expect(reply).toBeLessThan(lastIndexOf(events, 'result'))
    expect(named(events, 'result')).toHaveLength(2)
    expect(named(events, 'result')[1]).toMatchObject({ subtype: 'success', is_error: false, usage: null })
    await sleep(BG_TIMING.autonomousQuietMs + 100)
    expect(named(events, 'result')).toHaveLength(2)
  })

  test('a subagent started in a pure wake-up is settled as inferred when a later wake-up with no other known cause ends', async () => {
    const args = { Role: '唤醒助手', Prompt: '查点东西', TypeName: 'self' }
    const { proc, events } = launchBg({ prompts: [
      { events: [text('好的。')],
        after: [{ delayMs: 100 }, text('派一个子 Agent。'), tool('call_w', 'invoke_subagent', args),
          toolUpdate('call_w', 'invoke_subagent', args, 'completed'), { delayMs: 700 }, text('子 Agent 回报了。')] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('开始')
    // 第一次唤醒（agy:2）结束时它自己启动的子 Agent 不结算。
    await waitFor(() => named(events, 'result').length === 2, 3_000)
    expect(named(events, 'bg_task_settled')).toEqual([])
    // 之后一次说不出别的来由的唤醒（agy:3）结束：按推断结算，并写明是推断。
    await waitFor(() => named(events, 'result').length === 3, 3_000)
    expect(named(events, 'scheduled_turn_input').map(input => input.promptId)).toEqual(['agy:2', 'agy:3'])
    const settled = named(events, 'bg_task_settled')
    expect(settled).toEqual([{ task_id: 'call_w', tool_use_id: 'call_w', status: 'completed', summary: expect.stringContaining('按已结束结算') }])
  })

  test('a subagent started in a pure wake-up is also settled when agy wakes silently with only thoughts and no visible output', async () => {
    const args = { Role: '静默唤醒助手', Prompt: '后台检查状态', TypeName: 'self' }
    const { proc, events } = launchBg({ prompts: [
      { events: [text('好的。')],
        after: [{ delayMs: 100 }, text('派一个子 Agent。'), tool('call_ws', 'invoke_subagent', args),
          toolUpdate('call_ws', 'invoke_subagent', args, 'completed'), { delayMs: 700 }, thought('子 Agent 已完成，无需输出')] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('开始')
    await waitFor(() => named(events, 'result').length === 2, 3_000)
    expect(named(events, 'bg_task_settled')).toEqual([])
    await waitFor(() => named(events, 'bg_task_settled').length === 1, 3_000)
    expect(named(events, 'scheduled_turn_input')).toHaveLength(1)
    expect(named(events, 'bg_task_settled')).toEqual([
      { task_id: 'call_ws', tool_use_id: 'call_ws', status: 'completed', summary: expect.stringContaining('按已结束结算') },
    ])
  })

  test('agy exiting by itself after a stop settles the background commands it was running', async () => {
    const daemon = { CommandLine: 'npm run dev', WaitMsBeforeAsync: 500, IsDaemon: true, toolSummary: 'Dev server' }
    const { proc, events } = launchBg({ prompts: [
      { events: [tool('call_d', 'run_command', daemon), text('服务起来了。')] },
      { events: [{ waitForCancel: true }], onCancel: 'exit' },
    ] })
    proc.sendInitialize()
    proc.sendUserText('起服务')
    await waitFor(() => named(events, 'result').length === 1)
    expect(await proc.backgroundProcessCount()).toBe(1)
    proc.sendUserText('再干点别的')
    await waitFor(() => named(events, 'turn_started').length === 2)
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 2, 3_000)
    expect(named(events, 'result')[1]).toMatchObject({ subtype: 'interrupted' })
    await waitFor(() => named(events, 'bg_task_settled').length === 1, 3_000)
    expect(named(events, 'bg_task_settled')).toEqual([{ task_id: 'call_d', tool_use_id: 'call_d', status: 'stopped', summary: 'Antigravity CLI 进程已退出' }])
    expect(await proc.backgroundProcessCount()).toBe(0)
    expect(proc.isAlive()).toBe(true)
  })

  test('after a stopped wake-up, a background command that ends on its own opens a fresh wake-up instead of retiring agy', async () => {
    const daemon = { CommandLine: 'sleep 1; echo ok', WaitMsBeforeAsync: 500, IsDaemon: true, toolSummary: 'Short daemon' }
    const { proc, fake, events } = launchBg({ prompts: [
      { events: [tool('call_d', 'run_command', daemon), text('已在后台。')],
        after: [{ delayMs: 100 }, text('先醒一下。'), { delayMs: 300 },
          toolUpdate('call_d', 'run_command', daemon, 'completed', exited(0, 'ok')), text('命令结束了。')] },
    ] }, { autonomousQuietMs: 3_000 })
    proc.sendInitialize()
    proc.sendUserText('开始')
    await waitFor(() => named(events, 'scheduled_turn_input').length === 1)
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 2, 2_500)
    expect(named(events, 'result')[1]).toMatchObject({ subtype: 'interrupted' })
    await waitFor(() => named(events, 'scheduled_turn_input').length === 2, 2_500)
    expect(named(events, 'scheduled_turn_input')[1]).toEqual({ text: '后台命令结束：Short daemon', promptId: 'agy:3', trigger: 'bg_task_resume' })
    expect(fake.log().some(entry => entry.type === 'acp-stdin-closed')).toBe(false)
    expect(named(events, 'bg_task_settled')).toEqual([expect.objectContaining({ task_id: 'call_d', status: 'completed' })])
  })

  test('stop during a wake-up sends session/cancel and settles the wake-up as interrupted; the process stays for the next message', async () => {
    const { proc, fake, events } = launchBg({ prompts: [
      { events: [text('好的。')], after: [{ delayMs: 100 }, text('后台有新情况。')] },
      { events: [text('继续。')] },
    ] }, { autonomousQuietMs: 3_000 })
    proc.sendInitialize()
    proc.sendUserText('开始')
    await waitFor(() => named(events, 'scheduled_turn_input').length === 1)
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 2, 2_500)
    expect(named(events, 'result')[1]).toMatchObject({ subtype: 'interrupted', is_error: true })
    await waitFor(() => fake.log().some(entry => entry.type === 'acp-cancel'))
    expect(requestsOf(fake.log(), 'session/cancel').map(message => message.params)).toEqual([{ sessionId: 'sess-1' }])
    proc.sendUserText('继续')
    await waitFor(() => named(events, 'result').length === 3)
    expect(named(events, 'result')[2]).toMatchObject({ subtype: 'success', is_error: false })
    expect(spawnsOf(fake.log())).toHaveLength(1)
    expect(named(events, 'exit')).toEqual([])
  })

  test('wake-up output that keeps coming right after a stop retires that agy instead of opening another wake-up; the next message resumes the session in a new process', async () => {
    const { proc, fake, events } = launchBg({ prompts: [
      { events: [text('好的。')], after: [{ delayMs: 100 }, text('后台有新情况。'), { delayMs: 500 }, text('还在继续输出。')] },
      { events: [text('续上了。')] },
    ] }, { autonomousQuietMs: 3_000 })
    proc.sendInitialize()
    proc.sendUserText('开始')
    await waitFor(() => named(events, 'scheduled_turn_input').length === 1)
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 2, 2_500)
    expect(named(events, 'result')[1]).toMatchObject({ subtype: 'interrupted', is_error: true })
    // 宽限内 agy 还在输出（没理会 session/cancel）：停掉这个进程（先关 stdin），不当作新的唤醒。
    await waitFor(() => fake.log().some(entry => entry.type === 'acp-stdin-closed' && entry.index === 0), 3_000)
    expect(named(events, 'scheduled_turn_input')).toHaveLength(1)
    expect(named(events, 'assistant_text').map(entry => entry.text)).not.toContain('还在继续输出。')
    expect(named(events, 'result')).toHaveLength(2)
    expect(named(events, 'exit')).toEqual([])
    expect(proc.isAlive()).toBe(true)
    proc.sendUserText('下一条')
    await waitFor(() => named(events, 'result').length === 3, 8_000)
    expect(named(events, 'result')[2]).toMatchObject({ subtype: 'success', is_error: false })
    const log = fake.log()
    expect(spawnsOf(log)).toHaveLength(2)
    expect(requestsOf(log, 'session/resume').map(message => message.params.sessionId)).toEqual(['sess-1'])
  }, 15_000)

  test('a subagent started in a prompt settles when that prompt ends; one started during a wake-up stays open until the next prompt ends', async () => {
    const args = (role: string) => ({ Role: role, Prompt: `${role}的任务`, TypeName: 'self' })
    const { proc, events } = launchBg({ prompts: [
      { events: [tool('call_a', 'invoke_subagent', args('前台')), toolUpdate('call_a', 'invoke_subagent', args('前台'), 'completed'),
        text('子 Agent 报告完毕。')],
      after: [{ delayMs: 100 }, text('后台再派一个。'), tool('call_w', 'invoke_subagent', args('唤醒')),
        toolUpdate('call_w', 'invoke_subagent', args('唤醒'), 'completed')] },
      { events: [text('汇总完毕。')] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('派子 Agent')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'bg_task_settled')).toEqual([{ task_id: 'call_a', tool_use_id: 'call_a', status: 'completed', summary: '' }])
    expect(order(events, ([name]) => name === 'bg_task_settled')).toBeLessThan(order(events, ([name]) => name === 'result'))

    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'scheduled_turn_input')).toEqual([expect.objectContaining({ promptId: 'agy:2', trigger: 'bg_task_resume' })])
    expect(named(events, 'bg_task_started').map(task => task.task_id)).toEqual(['call_a', 'call_w'])
    expect(named(events, 'result')[1]).toMatchObject({ subtype: 'success', is_error: false })
    // 回合外唤醒没有「子 Agent 已结束」的保证：唤醒结束时不结算它。
    expect(named(events, 'bg_task_settled').map(task => task.task_id)).toEqual(['call_a'])

    proc.sendUserText('汇总一下')
    await waitFor(() => named(events, 'result').length === 3)
    expect(named(events, 'bg_task_settled')).toEqual([
      { task_id: 'call_a', tool_use_id: 'call_a', status: 'completed', summary: '' },
      { task_id: 'call_w', tool_use_id: 'call_w', status: 'completed', summary: '' },
    ])
    const settled = order(events, ([name, payload]) => name === 'bg_task_settled' && payload.task_id === 'call_w')
    expect(settled).toBeGreaterThan(order(events, ([name, payload]) => name === 'turn_started' && payload.turn_id === 'agy:3'))
    expect(settled).toBeLessThan(lastIndexOf(events, 'result'))
  })
})

describe('AgyProcess questions (ask_question → elicitation)', () => {
  const schema = {
    type: 'object',
    properties: {
      q1: { type: 'string', title: '选哪个颜色？', oneOf: [{ const: '1', title: '(Recommended) Red' }, { const: '2', title: 'Blue' }] },
      q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: 选哪个颜色？' },
    },
  }
  const askArgs = { questions: [{ is_multi_select: false, options: ['(Recommended) Red', 'Blue'], question: '选哪个颜色？' }] }
  const askScript = (after: object[] = [text('收到。')]) => ({ events: [
    tool('call_q', 'ask_question', askArgs), toolUpdate('call_q', 'ask_question', askArgs, 'pending'),
    { request: { method: 'elicitation/create', params: { toolCallId: 'call_q', mode: 'form', message: 'The agent has a question.', requestedSchema: schema } } },
    toolUpdate('call_q', 'ask_question', askArgs, 'completed'), ...after,
  ] })

  test('the hidden ask_question becomes an AskUserQuestion panel; the picked option goes back as its native const', async () => {
    const { proc, fake, events } = launch({ prompts: [askScript()] })
    proc.sendInitialize()
    proc.sendUserText('问我一个问题')
    await waitFor(() => named(events, 'can_use_tool').length === 1)
    const input = { questions: [{ id: 'q1', question: '选哪个颜色？', multiSelect: false, options: [{ label: '(Recommended) Red' }, { label: 'Blue' }] }] }
    expect(named(events, 'tool_use')).toEqual([{ id: 'call_q', name: 'AskUserQuestion', input, parentToolUseId: null }])
    const [request] = named(events, 'can_use_tool')
    expect(request).toEqual({ request_id: expect.stringMatching(/^agy-ask-/), tool_use_id: 'call_q', tool_name: 'AskUserQuestion', input })
    proc.sendPermissionResponse(request.request_id, 'allow', { updatedInput: { ...input, answers: { '选哪个颜色？': '(Recommended) Red' } } })
    await waitFor(() => named(events, 'result').length === 1)
    expect(answersOf(fake.log())).toEqual([{ jsonrpc: '2.0', id: '1', result: { action: 'accept', content: { q1: '1' } } }])
    expect(named(events, 'tool_result')).toEqual([{ tool_use_id: 'call_q', content: JSON.stringify({ answers: { '选哪个颜色？': '(Recommended) Red' } }),
      is_error: false, parentToolUseId: null }])
    expect(named(events, 'result')[0].is_error).toBe(false)
  })

  test('free text goes to the Other field, a delegated worker answers by property key, a refusal declines, and stop cancels a pending question', async () => {
    const { proc, fake, events } = launch({ prompts: [askScript(), askScript(), askScript(), { ...askScript(), cancelEvents: [] }] })
    proc.sendInitialize()
    const ask = async (index: number) => {
      await waitFor(() => named(events, 'can_use_tool').length === index)
      return named(events, 'can_use_tool')[index - 1]
    }
    proc.sendUserText('一')
    proc.sendPermissionResponse((await ask(1)).request_id, 'allow', { updatedInput: { answers: { '选哪个颜色？': '绿色' } } })
    await waitFor(() => named(events, 'result').length === 1)
    proc.sendUserText('二')
    proc.sendPermissionResponse((await ask(2)).request_id, 'allow', { updatedInput: { answers: { q1: 'Blue' } } })
    await waitFor(() => named(events, 'result').length === 2)
    proc.sendUserText('三')
    proc.sendPermissionResponse((await ask(3)).request_id, 'deny', { denyMessage: '不想回答' })
    await waitFor(() => named(events, 'result').length === 3)
    expect(answersOf(fake.log()).map(answer => answer.result)).toEqual([
      { action: 'accept', content: { q1_other: '绿色' } },
      { action: 'accept', content: { q1: '2' } },
      { action: 'decline' },
    ])
    expect(named(events, 'tool_result').at(-1)).toEqual({ tool_use_id: 'call_q', content: '不想回答', is_error: true, parentToolUseId: null })

    proc.sendUserText('四')
    await ask(4)
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 4)
    expect(answersOf(fake.log()).at(-1).result).toEqual({ action: 'cancel' })
    expect(named(events, 'tool_result').at(-1)).toEqual({ tool_use_id: 'call_q', content: 'Question cancelled', is_error: true, parentToolUseId: null })
    expect(named(events, 'result')[3]).toMatchObject({ subtype: 'interrupted' })
  })

  test('without user input every question is declined and never reaches the host', async () => {
    const { proc, fake, events } = launch({ prompts: [askScript([text('没人回答，按默认继续。')])] }, { allowUserInput: false })
    proc.sendInitialize()
    proc.sendUserText('问我')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'can_use_tool')).toEqual([])
    expect(named(events, 'tool_use')).toEqual([])
    expect(answersOf(fake.log()).map(answer => answer.result)).toEqual([{ action: 'decline' }])
  })

  test('an answer the form cannot carry is refused on the spot without answering agy; the question stays open for another answer', async () => {
    const optionsOnly = { type: 'object', properties: { q1: { type: 'string', title: '选哪个？', oneOf: [{ const: '1', title: '甲' }, { const: '2', title: '乙' }] } } }
    const { proc, fake, events } = launch({ prompts: [{ events: [
      { request: { method: 'elicitation/create', params: { toolCallId: 'call_o', mode: 'form', message: 'q', requestedSchema: optionsOnly } } },
      text('收到'),
    ] }] })
    proc.sendInitialize()
    proc.sendUserText('问')
    await waitFor(() => named(events, 'can_use_tool').length === 1)
    const requestId = named(events, 'can_use_tool')[0].request_id
    let refused: unknown = null
    try { proc.sendPermissionResponse(requestId, 'allow', { updatedInput: { answers: { '选哪个？': '丙' } } }) }
    catch (error) { refused = error }
    // 不丢掉一部分、也不替调用方拒绝：主会话据此拒绝该提问，委派调用的 answer 据此报错。
    expect(refused).toBeInstanceOf(AgyAnswerNotRepresentableError)
    expect(refused).toBeInstanceOf(AnswerNotRepresentableError)
    expect((refused as Error).message).toBe('「选哪个？」只能从选项中选择，没有自由回答：丙')
    await sleep(50)
    expect(answersOf(fake.log())).toEqual([])
    expect(named(events, 'tool_result')).toEqual([])
    expect(named(events, 'turn_input_error')).toEqual([])
    proc.sendPermissionResponse(requestId, 'allow', { updatedInput: { answers: { '选哪个？': '乙' } } })
    await waitFor(() => named(events, 'result').length === 1)
    expect(answersOf(fake.log()).map(answer => answer.result)).toEqual([{ action: 'accept', content: { q1: '2' } }])
    expect(named(events, 'result')[0].is_error).toBe(false)
  })

  test('a permission request is approved only once; otherwise rejected once, cancelled only without one-time options, never "always allow"', async () => {
    const permission = (options: object[]) => ({ request: { method: 'session/request_permission', params: {
      toolCall: { toolCallId: 'call_p', title: 'mcp tool' }, options } } })
    const { proc, fake, events } = launch({ prompts: [{ events: [
      permission([{ optionId: 'always', kind: 'allow_always', name: 'Always' }, { optionId: 'once', kind: 'allow_once', name: 'Once' }]),
      permission([{ optionId: 'always', kind: 'allow_always', name: 'Always' }, { optionId: 'no', kind: 'reject_once', name: 'No' }]),
      permission([{ optionId: 'always', kind: 'allow_always', name: 'Always' }, { optionId: 'never', kind: 'reject_always', name: 'Never' }]),
      text('完成'),
    ] }] })
    proc.sendInitialize()
    proc.sendUserText('用工具')
    await waitFor(() => named(events, 'result').length === 1)
    expect(answersOf(fake.log()).map(answer => answer.result)).toEqual([
      { outcome: { outcome: 'selected', optionId: 'once' } },
      // 拒绝这一次只影响这次调用（ACP 规范），不写 agy 设置。
      { outcome: { outcome: 'selected', optionId: 'no' } },
      // 只有「总是」类选项时两者都会写设置：回 cancelled。
      { outcome: { outcome: 'cancelled' } },
    ])
    expect(named(events, 'can_use_tool')).toEqual([])
  })

  test('schema and answer helpers cover multi-select and plain enums', () => {
    const multi = agyQuestionsFromSchema({ properties: {
      q1: { type: 'array', title: '要哪些？', items: { anyOf: [{ const: 'a', title: '苹果' }, { const: 'b', title: '香蕉' }] } },
      q1_other: { type: 'string' },
      q2: { type: 'string', description: '城市', enum: ['北京', '上海'] },
      q3: { type: 'string', title: '备注' },
    } })
    expect(multi).toEqual([
      { key: 'q1', otherKey: 'q1_other', question: '要哪些？', multi: true, options: [{ value: 'a', label: '苹果' }, { value: 'b', label: '香蕉' }] },
      { key: 'q2', otherKey: null, question: '城市', multi: false, options: [{ value: '北京', label: '北京' }, { value: '上海', label: '上海' }] },
      { key: 'q3', otherKey: null, question: '备注', multi: false, options: [] },
    ])
    expect(agyElicitationContent(multi, { '要哪些？': '苹果, 香蕉，葡萄', 城市: '上海', 备注: '无' }))
      .toEqual({ q1: ['a', 'b'], q1_other: '葡萄', q2: '上海', q3: '无' })
    // 只能选项、没有自由回答字段：选项之外的文字表达不了，不能悄悄丢掉。
    const noOther = agyQuestionsFromSchema({ properties: { q1: { type: 'array', title: '要哪些？', items: { enum: ['苹果', '香蕉'] } } } })
    expect(() => agyElicitationContent(noOther, { '要哪些？': '苹果, 葡萄' })).toThrow(AgyAnswerNotRepresentableError)
    expect(() => agyElicitationContent(multi, { 城市: '广州' })).toThrow('「城市」只能从选项中选择，没有自由回答：广州')
    expect(agyElicitationContent(noOther, { '要哪些？': '香蕉' })).toEqual({ q1: ['香蕉'] })
    // 选项名本身带逗号、顿号：先认出完整的选项名，其余才按分隔符切开。
    const commas = agyQuestionsFromSchema({ properties: { q1: { type: 'array', title: '去哪些城市？', items: { anyOf: [
      { const: 'x', title: '北京, 上海' }, { const: 'y', title: '广州、深圳' }, { const: 'z', title: '杭州' }] } }, q1_other: { type: 'string' } } })
    expect(agyElicitationContent(commas, { '去哪些城市？': '北京, 上海，广州、深圳、杭州' })).toEqual({ q1: ['x', 'y', 'z'] })
    expect(agyElicitationContent(commas, { '去哪些城市？': '杭州, 成都，北京, 上海' })).toEqual({ q1: ['z', 'x'], q1_other: '成都' })
    expect(agyQuestionsFromSchema(null)).toEqual([])
  })
})

describe('AgyProcess manual compaction', () => {
  test('sends /compact in the same session; the context reading is cleared and the compaction usage is not counted', async () => {
    const { proc, fake, events } = launch({ prompts: [{ events: [usageUpdate(20_000)] }, { events: [usageUpdate(4_000)] }] })
    proc.sendInitialize()
    await proc.initializationPromise()
    // 还没收到过输入的新会话没有可压缩的内容。
    const nothing = await settle(proc.compactThread())
    expect(nothing).toBeInstanceOf(NothingToCompactError)
    expect(String(nothing)).toContain('Antigravity 会话还没有对话内容，无需压缩')
    proc.sendUserText('先做一轮')
    await waitFor(() => named(events, 'result').length === 1)
    expect(proc.lastContextTokens).toBe(20_000)
    const total = proc.lastTotalUsage
    await proc.compactThread()
    expect(named(events, 'context_compacted')).toEqual([{ threadId: 'sess-1', phase: 'end', sourceType: 'agy' }])
    // 压缩这次调用的读数（999999）不是压缩后的上下文。
    expect(proc.lastContextTokens).toBeNull()
    expect(proc.lastTotalUsage).toEqual(total)
    expect(fake.log().filter(entry => entry.type === 'acp-compact')).toEqual([{ type: 'acp-compact', sessionId: 'sess-1' }])
    proc.sendUserText('再做一轮')
    await waitFor(() => named(events, 'result').length === 2)
    expect(proc.lastContextTokens).toBe(4_000)
    expect(spawnsOf(fake.log())).toHaveLength(1)
  })

  test('a resumed conversation can be compacted before its first prompt; compaction is refused while a turn runs; a failed /compact reports the native error', async () => {
    const fake = fakeCase({ compact: { error: { code: -32603, message: 'compaction failed upstream' } }, prompts: [{ events: [{ delayMs: 300 }] }] })
    const { proc, events } = start(fake, { launch: { kind: 'resume', source: { provider: 'agy', sessionId: 'conv-r', cwd: fake.dir } } })
    proc.sendInitialize()
    await proc.initializationPromise()
    const failed = String(await settle(proc.compactThread()))
    expect(failed).toContain('Antigravity CLI /compact失败：compaction failed upstream (code -32603)')
    expect(named(events, 'context_compacted')).toEqual([])
    proc.sendUserText('一轮')
    await waitFor(() => named(events, 'turn_started').length === 1)
    expect(String(await settle(proc.compactThread()))).toContain('正在执行任务')
    await waitFor(() => named(events, 'result').length === 1)
  })

  test('stop cancels the compaction at once; agy ignoring the cancel gets its process replaced before the next prompt', async () => {
    const quick = launch({ compact: { waitForCancel: true }, prompts: [{}, { events: [text('照常')] }] })
    quick.proc.sendInitialize()
    quick.proc.sendUserText('先做一轮')
    await waitFor(() => named(quick.events, 'result').length === 1)
    const compaction = settle(quick.proc.compactThread())
    await waitFor(() => quick.fake.log().some(entry => entry.type === 'acp-compact'))
    quick.proc.sendInterrupt()
    expect(String(await compaction)).toContain(AGY_COMPACT_INTERRUPTED)
    quick.proc.sendUserText('下一条')
    await waitFor(() => named(quick.events, 'result').length === 2)
    expect(spawnsOf(quick.fake.log())).toHaveLength(1)

    const stuck = launch({ compact: { waitForCancel: true, onCancel: 'ignore' }, prompts: [{}, { events: [text('新进程')] }] })
    stuck.proc.sendInitialize()
    stuck.proc.sendUserText('先做一轮')
    await waitFor(() => named(stuck.events, 'result').length === 1)
    const stuckCompaction = settle(stuck.proc.compactThread())
    await waitFor(() => stuck.fake.log().some(entry => entry.type === 'acp-compact'))
    stuck.proc.sendInterrupt()
    expect(String(await stuckCompaction)).toContain(AGY_COMPACT_INTERRUPTED)
    stuck.proc.sendUserText('下一条')
    await waitFor(() => named(stuck.events, 'result').length === 2, 8_000)
    expect(named(stuck.events, 'result')[1].is_error).toBe(false)
    const log = stuck.fake.log()
    expect(spawnsOf(log)).toHaveLength(2)
    expect(requestsOf(log, 'session/resume')[0].params.sessionId).toBe('sess-1')
  }, 15_000)

  test('kill() during a compaction ends it and stops the process before resolving', async () => {
    const { proc, fake, events } = launch({ compact: { waitForCancel: true, onCancel: 'ignore' }, prompts: [{}] })
    proc.sendInitialize()
    proc.sendUserText('先做一轮')
    await waitFor(() => named(events, 'result').length === 1)
    const compaction = settle(proc.compactThread())
    await waitFor(() => fake.log().some(entry => entry.type === 'acp-compact'))
    await proc.kill(400)
    expect(String(await compaction)).toContain(AGY_COMPACT_STOPPED)
    const { pid } = spawnsOf(fake.log())[0]!
    expect(() => process.kill(pid!, 0)).toThrow()
    expect(named(events, 'exit')).toEqual([expect.objectContaining({ expected: true })])
  })
})

describe('AgyProcess failures and lifecycle', () => {
  test('an exit in the middle of a turn becomes an error result and an unexpected exit', async () => {
    const { proc, events } = launch({ prompts: [{ events: [text('半截'), { stderr: 'panic: stream broke\n' }, { exit: 3 }] }] })
    proc.sendInitialize()
    proc.sendUserText('开始')
    await waitFor(() => named(events, 'exit').length === 1)
    expect(named(events, 'result')[0]).toMatchObject({ is_error: true })
    expect(named(events, 'result')[0].error).toContain('退出码 3')
    expect(named(events, 'exit')[0]).toMatchObject({ code: 3, expected: false, reason: expect.stringContaining('panic: stream broke') })
    expect(proc.isAlive()).toBe(false)
    expect(() => proc.sendUserText('x')).toThrow('已关闭')
  })

  test('a prompt that fails with a JSON-RPC error or an unusual stop reason becomes an error result and the process stays usable', async () => {
    const { proc, events } = launch({ prompts: [
      { error: { code: -32603, message: 'RESOURCE_EXHAUSTED: quota exhausted' } },
      { stopReason: 'max_tokens', events: [text('写到一半')] },
      { events: [text('恢复正常')] },
    ] })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    expect(named(events, 'result')[0]).toMatchObject({ is_error: true, subtype: 'error', usage: null })
    expect(named(events, 'result')[0].error).toBe('本轮失败：RESOURCE_EXHAUSTED: quota exhausted (code -32603)')
    proc.sendUserText('二')
    await waitFor(() => named(events, 'result').length === 2)
    expect(named(events, 'result')[1]).toMatchObject({ is_error: true, subtype: 'max_tokens', error: '本轮输出达到上限（max_tokens）' })
    proc.sendUserText('三')
    await waitFor(() => named(events, 'result').length === 3)
    expect(named(events, 'result')[2].is_error).toBe(false)
    expect(named(events, 'exit')).toEqual([])
  })

  test('an idle process that exits on its own is reported as an unexpected exit with its stderr', async () => {
    const { proc, fake, events } = launch({ prompts: [{ events: [{ stderr: 'fatal: lost connection\n' }] }] })
    proc.sendInitialize()
    proc.sendUserText('一')
    await waitFor(() => named(events, 'result').length === 1)
    process.kill(spawnsOf(fake.log())[0]!.pid!, 'SIGKILL')
    await waitFor(() => named(events, 'exit').length === 1)
    expect(named(events, 'exit')[0]).toMatchObject({ expected: false, signal: 'SIGKILL', reason: expect.stringContaining('fatal: lost connection') })
  })

  test('a respawn whose handshake fails during cm stops the failed agy; the next message starts a clean process and runs', async () => {
    const { proc, fake, events } = launch({
      prompts: [{ events: [{ waitForCancel: true }], onCancel: 'ignore' }, { events: [text('新进程照常回答。')] }],
      // 第 1 个进程：原来的；第 2 个：cm 换进程续接，session/resume 失败；第 3 个：下一条消息的新进程。
      spawns: [{}, { resumeError: { code: -32603, message: 'Internal error: bad resume' } }, {}],
    })
    proc.sendInitialize()
    proc.sendUserText('卡住')
    await waitFor(() => promptsOf(fake.log()).length === 1)
    proc.sendInterrupt()
    await waitFor(() => named(events, 'result').length === 1, 4_000)
    expect(String(await settle(proc.compactThread()))).toContain('Antigravity CLI 续接会话失败：Internal error: bad resume (code -32603)')
    const failed = spawnsOf(fake.log())[1]!
    await waitFor(() => { try { process.kill(failed.pid!, 0); return false } catch { return true } }, 4_000)
    const started = Date.now()
    proc.sendUserText('下一条')
    await waitFor(() => named(events, 'result').length === 2, 8_000)
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(named(events, 'result')[1]).toMatchObject({ is_error: false })
    expect(named(events, 'exit')).toEqual([])
    expect(spawnsOf(fake.log())).toHaveLength(3)
    expect(proc.isAlive()).toBe(true)
  }, 15_000)

  test('a failed first handshake stops its agy at once, before anyone calls kill()', async () => {
    const { proc, fake } = launch({ initializeError: { code: -32603, message: 'internal error' } })
    proc.sendInitialize()
    await settle(proc.initializationPromise())
    const { pid } = spawnsOf(fake.log())[0]!
    await waitFor(() => { try { process.kill(pid!, 0); return false } catch { return true } }, 4_000)
  })

  test('kill() resolves after the process exits and escalates to SIGKILL when closing stdin and SIGTERM are ignored', async () => {
    const { proc, fake, events } = launch({ ignoreStdinClose: true, ignoreSigterm: true })
    proc.sendInitialize()
    await proc.initializationPromise()
    await proc.kill(300)
    expect(named(events, 'exit')).toEqual([expect.objectContaining({ expected: true })])
    expect(fake.log().some(entry => entry.type === 'acp-sigterm-ignored')).toBe(true)
    expect(proc.isAlive()).toBe(false)
    expect(() => proc.sendUserText('x')).toThrow('已关闭')
    // 再次 kill 不再发 exit。
    await proc.kill(300)
    expect(named(events, 'exit')).toHaveLength(1)
  })
})

describe('agy acp connection', () => {
  test('a response settles before a notification that follows it in the same stdout chunk', async () => {
    const server = join(root, 'order-server.js')
    writeFileSync(server, [
      "const readline = require('node:readline')",
      "readline.createInterface({ input: process.stdin }).on('line', line => {",
      "  const message = JSON.parse(line)",
      "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { ok: true } }) + '\\n'",
      "    + JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {} }) + '\\n')",
      "}).on('close', () => process.exit(0))",
    ].join('\n'))
    const order: string[] = []
    const conn = new AgyAcpConnection({ command: process.execPath, args: [server], cwd: root, env: { PATH: process.env.PATH },
      handlers: { onNotification: () => { order.push('notification') } } })
    await new Promise<void>(resolve => conn.call('ping', {}, () => { order.push('response'); resolve() }))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(order).toEqual(['response', 'notification'])
    expect(await conn.stop({ stdinMs: 500, termMs: 500, killMs: 500 })).toBe(true)
  })

  test('stderr is decoded as a stream: a character split across two pipe reads stays intact', async () => {
    const server = join(root, 'split-stderr.js')
    const text = 'AGY_ERROR: {"short_error":"认证失败，请重新登录"}'
    const cut = Buffer.from('AGY_ERROR: {"short_error":"认', 'utf8').length + 1
    writeFileSync(server, [
      `const bytes = Buffer.from(${JSON.stringify(text)}, 'utf8')`,
      `process.stderr.write(bytes.subarray(0, ${cut}))`,
      `setTimeout(() => process.stderr.write(bytes.subarray(${cut}), () => process.exit(1)), 150)`,
    ].join('\n'))
    const conn = new AgyAcpConnection({ command: process.execPath, args: [server], cwd: root, env: { PATH: process.env.PATH } })
    await conn.done
    expect(conn.stderr).toBe(text)
    expect(agyStderrTail(conn.stderr)).toEqual(['认证失败，请重新登录'])
  })
})

describe('agy protocol helpers', () => {
  test('stderr tail shows short_error from AGY_ERROR lines, and a location refusal gets the proxy hint', () => {
    expect(agyStderrTail('noise\nAGY_ERROR: {"short_error":"quota exceeded","status":429}\n')).toEqual(['noise', 'quota exceeded'])
    const location = agyFailureText('Antigravity CLI 新建会话失败', ['User location is not currently available in your location (403)'])
    expect(location).toContain('谷歌按出口 IP 判断地区')
  })

  test('usage follows the measured ACP response: input excludes cache hits; total is input + cache read + output', () => {
    expect(agyUsage({ inputTokens: 4311, outputTokens: 64, cachedReadTokens: 21946, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 26321 }))
      .toEqual({ input_tokens: 4311, output_tokens: 64, cache_read_input_tokens: 21946, cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0, total_tokens: 26321 })
    expect(agyUsage({})).toBeNull()
    expect(agyUsage(null)).toBeNull()
    expect(agyUsage({ inputTokens: -1, outputTokens: 'x' })).toBeNull()
  })

  test('tool normalization maps shell and file tools to the existing renderers and leaves the rest untouched', () => {
    expect(normalizeAgyTool('run_command', { CommandLine: 'ls', Cwd: '/w', toolSummary: '列目录' }))
      .toEqual({ name: 'Bash', input: { CommandLine: 'ls', Cwd: '/w', toolSummary: '列目录', command: 'ls', cwd: '/w', description: '列目录' } })
    expect(normalizeAgyTool('run_command', { CommandLine: '# desc: 看看\nls', description: '已有' }).input.description).toBe('已有')
    expect(normalizeAgyTool('view_file', { AbsolutePath: '/a.ts' })).toMatchObject({ name: 'Read', input: { file_path: '/a.ts' } })
    expect(normalizeAgyTool('write_to_file', { TargetFile: '/b.ts', CodeContent: 'x' })).toMatchObject({ name: 'Write', input: { file_path: '/b.ts', content: 'x' } })
    expect(normalizeAgyTool('replace_file_content', { TargetFile: '/c.ts' })).toMatchObject({ name: 'Edit', input: { file_path: '/c.ts' } })
    expect(normalizeAgyTool('multi_replace_file_content', { TargetFile: '/d.ts' }).name).toBe('Edit')
    expect(normalizeAgyTool('grep_search', { Query: 'x' })).toEqual({ name: 'grep_search', input: { Query: 'x' } })
    expect(normalizeAgyTool('list_dir', undefined)).toEqual({ name: 'list_dir', input: {} })
  })

  test('agy-specific tools get their own renderers with the native input unchanged; search, plan hand-off, artifacts and 1.5.20 file tools are normalized', () => {
    const own: Array<[string, string, Record<string, unknown>]> = [
      ['schedule', 'AgySchedule', { DurationSeconds: 15, Prompt: 'X' }],
      ['manage_task', 'AgyManageTask', { Action: 'kill', TaskId: 'task-1' }],
      ['manage_subagents', 'AgyManageSubagents', { Action: 'list' }],
      ['send_message', 'AgySendMessage', { Recipient: 'worker', Message: '继续' }],
      ['define_subagent', 'AgyDefineSubagent', { Name: 'reviewer', Instructions: '审查改动' }],
      ['run_workflow', 'AgyRunWorkflow', { Script: 'print(1)' }],
      ['enter_plan_mode', 'AgyEnterPlanMode', { reason: '需要重新规划' }],
    ]
    for (const [name, rendered, input] of own) {
      const before = structuredClone(input)
      expect(normalizeAgyTool(name, input)).toEqual({ name: rendered, input: before })
      expect(input).toEqual(before)
    }
    expect(normalizeAgyTool('search_web', { query: 'bun test', domain: 'bun.sh' }))
      .toEqual({ name: 'WebSearch', input: { query: 'bun test', domain: 'bun.sh' } })
    expect(normalizeAgyTool('exit_plan_mode', { plan: '1. 改代码' })).toEqual({ name: 'ExitPlanMode', input: { plan: '1. 改代码' } })
    // 带 ArtifactMetadata 的写文件是给用户看的产物。
    expect(normalizeAgyTool('write_file', { Path: '/brain/plan.md', Content: '# 计划',
      ArtifactMetadata: { Summary: 'S', UserFacing: true, RequestFeedback: true } }))
      .toEqual({ name: 'AgyArtifact', input: { file_path: '/brain/plan.md', content: '# 计划', summary: 'S', userFacing: true, requestFeedback: true } })
    expect(normalizeAgyTool('write_file', { Path: '/w/a.txt', Content: 'hi' }))
      .toEqual({ name: 'Write', input: { Path: '/w/a.txt', Content: 'hi', file_path: '/w/a.txt', content: 'hi' } })
    expect(normalizeAgyTool('edit_file', { Path: '/w/a.txt', Target: 'a', Replacement: 'b' }))
      .toEqual({ name: 'Edit', input: { Path: '/w/a.txt', Target: 'a', Replacement: 'b', file_path: '/w/a.txt', old_string: 'a', new_string: 'b' } })
  })

  test('update_steps lists become plan steps; schedules read as a short description', () => {
    expect(agyStepsPlan(STEPS_INPUT)).toEqual(STEPS_PLAN)
    expect(agyStepsPlan({})).toBeNull()
    expect(agyStepsPlan(undefined)).toBeNull()
    expect(agyScheduleDescription({ DurationSeconds: 15 })).toBe('15 秒后')
    expect(agyScheduleDescription({ DurationSeconds: 300 })).toBe('5 分钟后')
    expect(agyScheduleDescription({ DurationSeconds: 7200 })).toBe('2 小时后')
    expect(agyScheduleDescription({ CronExpression: '* * * * *', MaxIterations: 1, IsDaemon: true })).toBe('cron * * * * *（最多 1 次，常驻）')
    expect(agyScheduleDescription({ CronExpression: '0 9 * * 1' })).toBe('cron 0 9 * * 1')
    expect(agyScheduleDescription({})).toBe('定时任务')
  })

  test('attachments are appended once as [file:] lines; images are recognised by their bytes', () => {
    expect(agyPromptWithFiles('看看 [file: /a.png]', ['/a.png', '/b.txt', '/b.txt'])).toBe('看看 [file: /a.png]\n\n[file: /b.txt]')
    expect(agyPromptWithFiles('', ['/a.png'])).toBe('[file: /a.png]')
    expect(agyImageMimeType(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]))).toBe('image/png')
    expect(agyImageMimeType(Buffer.from('GIF89a......'))).toBe('image/gif')
    expect(agyImageMimeType(Buffer.from('RIFF....WEBPVP8 '))).toBe('image/webp')
    expect(agyImageMimeType(Buffer.from('hello'))).toBeNull()
  })
})
