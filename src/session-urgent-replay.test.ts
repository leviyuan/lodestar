// 用真机探测（Claude Agent SDK 0.3.346 / Claude Code 2.1.346）记录的原始消息序列回放完成加急。
// 后台 Bash：tool_use → background_tasks_changed → task_started(is_backgrounded) → tool_result → 正文 → result；
// 结束时：task_updated(completed) → task_notification → background_tasks_changed([]) → init → 正文 → result。
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { resetFeishuMock, sentTexts, urgentPushes } from './feishu-test-mock'

const { Session } = await import('./session')
const { ClaudeAgentProcess } = await import('./claude-agent-process')
const cardkit = await import('./cardkit')
const logging = await import('./log')

const originalFetch = globalThis.fetch
let n = 0
let fetchDelay = 0
beforeEach(() => {
  resetFeishuMock()
  fetchDelay = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
    n++
    if (fetchDelay) await new Promise(resolve => setTimeout(resolve, fetchDelay))
    const data = path === '/cards/id_convert' ? { card_id: `card_${n}` } : {}
    return new Response(JSON.stringify({ code: 0, data }), { headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
})
afterEach(() => { globalThis.fetch = originalFetch })

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms))
async function until(cond: () => boolean, ms = 5000) {
  const t0 = Date.now()
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await tick(2) }
}

function setup(bootInit = true) {
  const session = new Session('replay', 'chat_replay') as any
  const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'max' }) as any
  proc.sendUserText = () => {}
  proc.sendInitialize = () => {}
  session.proc = proc
  session.selectedProvider = 'claude'
  session.selectedTokenSourceId = proc.tokenSourceId
  session.wireProc(proc)
  if (bootInit) proc.handleMessage(init)
  const feed = async (msgs: any[], gap = 5) => { for (const m of msgs) { proc.handleMessage(m); await tick(gap) } }
  // Synchronous SDK bursts are faster than a Feishu card open.
  const burst = (...msgs: any[]) => { for (const m of msgs) proc.handleMessage(m) }
  return { session, feed, burst }
}
const init = { type: 'system', subtype: 'init', session_id: 's1' }
const result = (text = 'ok') => ({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 's1', usage: { input_tokens: 10, output_tokens: 2 } })
const text = (t: string, parent: string | null = null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'text', text: t }] } })
const toolUse = (id: string, name: string, input: any, parent: string | null = null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id, name, input }] } })
const toolResult = (id: string, content = 'ok', parent: string | null = null) => ({ type: 'user', parent_tool_use_id: parent, message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })
const sys = (subtype: string, extra: any = {}) => ({ type: 'system', subtype, ...extra })
const level = (tasks: Array<[string, string]>) => sys('background_tasks_changed', { tasks: tasks.map(([task_id, task_type]) => ({ task_id, task_type })) })
const launch = (id: string, tu: string) => [
  toolUse(tu, 'Bash', { command: `# desc: ${id}\nsleep 100`, run_in_background: true }),
  level([[id, 'local_bash']]),
  sys('task_started', { task_id: id, tool_use_id: tu, task_type: 'local_bash', is_backgrounded: true, description: id }),
  toolResult(tu, `Command running in background with ID: ${id}`),
]
const done = (id: string, tu: string) => [
  sys('task_updated', { task_id: id, patch: { status: 'completed', end_time: 1 } }),
  sys('task_notification', { task_id: id, tool_use_id: tu, status: 'completed' }),
]
const asyncAgent = (explicit: boolean) => [
  toolUse('spawn', 'Agent', { description: 'work', prompt: 'p', ...(explicit ? { run_in_background: true } : {}) }),
  level([['worker', 'local_agent']]),
  sys('task_started', { task_id: 'worker', tool_use_id: 'spawn', task_type: 'local_agent', is_backgrounded: true, description: 'work' }),
  { ...toolResult('spawn'), tool_use_result: { status: 'async_launched', agentId: 'worker', isAsync: true } },
]
const idle = (session: any) => session.currentTurn === null && !session.openingTurn && session.turnCloseInflight.size === 0

async function userTurn(session: any, feed: (msgs: any[]) => Promise<void>, body: any[]): Promise<string> {
  await session.onUserMessage('do it', [], 'ou_user', `om_u${n}`)
  await until(() => session.currentTurn !== null)
  const msgId = session.currentTurn.messageId
  await feed([init, ...body])
  await until(() => idle(session))
  return msgId
}

async function resumeTurn(session: any, feed: (msgs: any[]) => Promise<void>, before: any[], body: any[]): Promise<string> {
  await feed([...before, init])
  await until(() => session.currentTurn !== null)
  const msgId = session.currentTurn.messageId
  await feed(body)
  await until(() => idle(session))
  return msgId
}

test('background Bash: the resume turn reporting it gets the only push', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...launch('b1', 'tu1'), text('launched'), result()])
    expect(urgentPushes).toEqual([])
    const resume = await resumeTurn(session, feed, [...done('b1', 'tu1'), level([])], [text('finished'), result()])
    expect(urgentPushes).toEqual([[resume, ['ou_user']]])
  } finally { session.dispose() }
})

for (const explicit of [true, false]) {
  test(`autonomous Agent launch during card open preserves the SDK task and pushes the final report (explicit=${explicit})`, async () => {
    const { session, feed, burst } = setup()
    try {
      await userTurn(session, feed, [text('initial answer'), result()])
      urgentPushes.length = 0
      // Peer input: the first visible event opens the card. The launch receipt
      // can arrive a few milliseconds later, while Feishu is still opening it.
      burst(init, ...asyncAgent(explicit))
      expect(session.openingTurn).toBe(true)
      expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running' }])
      await until(() => session.currentTurn !== null)
      expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running' }])
      await feed([text('waiting'), result()])
      await until(() => idle(session))
      expect(urgentPushes).toEqual([])
      const last = await resumeTurn(session, feed, [...done('worker', 'spawn'), level([])], [text('report'), result()])
      expect(urgentPushes).toEqual([[last, ['ou_user']]])
      expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed' }])
      expect(session.completionPushPending).toBeNull()
    } finally { session.dispose() }
  })
}

test('consecutive autonomous results arriving before the first card opens keep their own cards and only push the last', async () => {
  const { session, feed, burst } = setup()
  try {
    await userTurn(session, feed, [...launch('first', 'firstTool'), text('waiting'), result()])
    const initial = session.turnCounter
    burst(...done('first', 'firstTool'), level([]), init, ...asyncAgent(true), text('working'), result(),
      ...done('worker', 'spawn'), level([]), init, text('final report'), result())
    await until(() => idle(session))
    expect(session.turnCounter).toBe(initial + 2)
    expect(session.backgroundTasks.map((t: any) => t.status)).toEqual(['completed', 'completed'])
    expect(urgentPushes).toEqual([[session.lastClosedTurnMessageId, ['ou_user']]])
    expect(session.completionPushPending).toBeNull()
  } finally { session.dispose() }
})

test('a first SDK init opening a user batch cannot swallow the following resume turns', async () => {
  const { session, burst } = setup(false)
  try {
    await session.onUserMessage('start', [], 'ou_user', 'om_user')
    burst(init, ...launch('first', 'firstTool'), text('waiting'), result(),
      ...done('first', 'firstTool'), level([]), init, ...asyncAgent(true), text('working'), result(),
      ...done('worker', 'spawn'), level([]), init, text('report'), result())
    await until(() => idle(session))
    expect(session.turnCounter).toBe(3)
    expect(urgentPushes).toEqual([[session.lastClosedTurnMessageId, ['ou_user']]])
    expect(session.completionPushPending).toBeNull()
  } finally { session.dispose() }
})

test('a settlement after the last tool result but before card open waits for the next report', async () => {
  const { session, feed, burst } = setup()
  try {
    await userTurn(session, feed, [text('initial answer'), result()])
    urgentPushes.length = 0
    burst(init, ...launch('work', 'tu'), ...done('work', 'tu'), level([]), text('waiting'), result())
    await until(() => idle(session))
    expect(urgentPushes).toEqual([])
    expect(session.completionNoticeTimer).not.toBeNull()
    burst(init, text('report'), result())
    await until(() => idle(session))
    expect(urgentPushes).toEqual([[session.lastClosedTurnMessageId, ['ou_user']]])
  } finally { session.dispose() }
})

test('a launch receipt binds a missing task_started and a final empty level releases the push', async () => {
  const { session, feed } = setup()
  try {
    const [use, live, , receipt] = asyncAgent(false)
    await userTurn(session, feed, [use, live, receipt, text('waiting'), result()])
    expect(urgentPushes).toEqual([])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running' }])
    await feed([level([])])
    session.clearCompletionNoticeTimer()
    await session.deliverCompletionNotice()
    expect(urgentPushes).toEqual([[session.lastClosedTurnMessageId, ['ou_user']]])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed' }])
  } finally { session.dispose() }
})

test('an early native start keeps its identity even if the Agent tool arrives later', async () => {
  const { session, feed } = setup()
  try {
    const [use, live, start, receipt] = asyncAgent(true)
    await userTurn(session, feed, [live, start, use, receipt, text('waiting'), result()])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running' }])
    expect(urgentPushes).toEqual([])
    const last = await resumeTurn(session, feed, [...done('worker', 'spawn'), level([])], [text('done'), result()])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
  } finally { session.dispose() }
})

test('an unrelated shell with no tool id cannot take over a pending Agent launch', async () => {
  const { session, feed } = setup()
  try {
    const [use, , , receipt] = asyncAgent(true)
    await userTurn(session, feed, [use,
      sys('task_started', { task_id: 'shell', task_type: 'local_bash', is_backgrounded: false }),
      ...done('shell', 'other'), receipt, text('waiting'), result()])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running' }])
    expect(urgentPushes).toEqual([])
    const last = await resumeTurn(session, feed, [...done('worker', 'spawn'), level([])], [text('done'), result()])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
  } finally { session.dispose() }
})

test('a completion carrying both ids settles an unbound Agent even without a structured receipt', async () => {
  const { session, feed } = setup()
  const events = spyOn(logging, 'log').mockImplementation(() => {})
  try {
    await userTurn(session, feed, [asyncAgent(true)[0], toolResult('spawn'), text('waiting'), result()])
    expect(urgentPushes).toEqual([])
    expect(events).toHaveBeenCalledWith('session: completion push deferred for active background work provider=claude trigger=user_message blocker=unbound_agent')
    const last = await resumeTurn(session, feed, [...done('worker', 'spawn'), level([])], [text('report'), result()])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed' }])
  } finally { events.mockRestore(); session.dispose() }
})

test('a resumed agent is not affected by a late notification for its previous tool', async () => {
  const { session, feed, burst } = setup()
  try {
    await userTurn(session, feed, [...asyncAgent(true), text('waiting'), result()])
    burst(...done('worker', 'spawn'), level([]), init,
      toolUse('send', 'SendMessage', { to: 'worker', message: 'continue' }),
      level([['worker', 'local_agent']]),
      sys('task_started', { task_id: 'worker', tool_use_id: 'send', task_type: 'local_agent', is_backgrounded: true, run_id: 'r2' }),
      toolResult('send'), text('waiting again'), result())
    await until(() => idle(session))
    // Older CLIs identify the launch tool on notifications. Newer CLIs
    // also tag updates with a run_id, including updates with no tool id.
    await feed([done('worker', 'spawn')[1], ...done('worker', 'spawn').map(m => ({ ...m, run_id: 'r1' }))])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', toolUseId: 'send', status: 'running' }])
    expect(session.completionNoticeTimer).toBeNull()
    const last = await resumeTurn(session, feed, [...done('worker', 'send'), level([])], [text('report'), result()])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
  } finally { session.dispose() }
})

test('a cardless final report takes over the push from the waiting card', async () => {
  const { session, feed, burst } = setup()
  try {
    await userTurn(session, feed, [...launch('first', 'tu'), text('waiting'), result()])
    await feed([...done('first', 'tu'), level([])])
    await session.backgroundSync
    const convert = spyOn(cardkit, 'convertMessageToCard').mockImplementationOnce(async () => { throw new Error('cannot convert') })
    try {
      burst(init, text('final report'), result())
      await until(() => idle(session))
    } finally { convert.mockRestore() }
    expect(sentTexts.some(t => t.includes('final report'))).toBe(true)
    session.clearCompletionNoticeTimer()
    await session.deliverCompletionNotice()
    expect(urgentPushes).toEqual([['om_text', ['ou_user']]])
  } finally { session.dispose() }
})

test('an autonomous chain after restart waits for every child before notifying', async () => {
  const { session, feed, burst } = setup()
  session.lastUserOpenId = 'ou_user'
  try {
    const [use, , start, receipt] = asyncAgent(true)
    burst(init, ...launch('b1', 'tu1'), use, level([['b1', 'local_bash'], ['worker', 'local_agent']]),
      start, receipt, text('waiting'), result())
    await until(() => idle(session))
    await resumeTurn(session, feed, [...done('worker', 'spawn'), level([['b1', 'local_bash']])], [text('one left'), result()])
    expect(urgentPushes).toEqual([])
    const last = await resumeTurn(session, feed, [...done('b1', 'tu1'), level([])], [text('done'), result()])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
  } finally { session.dispose() }
})

test('task_notification replaces the earlier completion timer and duplicate events do not extend it', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...launch('b1', 'tu1'), text('launched'), result()])
    const [updated, notification] = done('b1', 'tu1')
    await feed([updated])
    const short = session.completionNoticeTimer
    expect(short).not.toBeNull()
    expect(session.completionNoticeGraceMs).toBe(10_000)
    await feed([notification])
    const grace = session.completionNoticeTimer
    expect(grace).not.toBeNull()
    expect(grace).not.toBe(short)
    expect(session.completionNoticeGraceMs).toBe(45_000)
    await feed([notification, level([])])
    expect(session.completionNoticeTimer).toBe(grace)
    const report = await resumeTurn(session, feed, [], [text('done'), result()])
    expect(urgentPushes).toEqual([[report, ['ou_user']]])
  } finally { session.dispose() }
})

for (const scenario of ['new user turn', 'expired', 'more work'] as const) {
  test(`a previous idle notice cannot suppress a later report after ${scenario}`, async () => {
    const { session, feed } = setup()
    try {
      const first = await userTurn(session, feed, [...launch('b1', 'tu1'), text('launched'), result()])
      await feed([...done('b1', 'tu1'), level([])])
      session.clearCompletionNoticeTimer()
      await session.deliverCompletionNotice()
      expect(urgentPushes).toEqual([[first, ['ou_user']]])
      expect(session.taskEndNotice.expiresAt).toBeGreaterThan(Date.now())
      if (scenario === 'new user turn') {
        await userTurn(session, feed, [text('next answer'), result()])
        expect(session.taskEndNotice).toBeNull()
      }
      if (scenario === 'expired') session.taskEndNotice.expiresAt = Date.now() - 1
      const before = urgentPushes.length
      const tools = scenario === 'more work' ? [toolUse('read', 'Read', { file_path: '/tmp/x' }), toolResult('read')] : []
      await feed([init, ...tools, text('report'), result()])
      await until(() => idle(session))
      expect(urgentPushes.slice(before)).toEqual([[session.lastClosedTurnMessageId, ['ou_user']]])
    } finally { session.dispose() }
  })
}

test('background subagent (with its own foreground command): the resume turn gets the only push', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [
      toolUse('tuA', 'Agent', { description: 'run', prompt: 'p', run_in_background: true }),
      level([['a1', 'local_agent']]),
      sys('task_started', { task_id: 'a1', tool_use_id: 'tuA', task_type: 'local_agent', is_backgrounded: true, description: 'run' }),
      toolResult('tuA', 'Async agent launched successfully.'),
      text('launched'), result(),
    ])
    const resume = await resumeTurn(session, feed, [
      toolUse('tuS', 'Bash', { command: 'sleep 20' }, 'tuA'),
      sys('task_progress', { task_id: 'a1', tool_use_id: 'tuA' }),
      sys('task_started', { task_id: 'bS', tool_use_id: 'tuS', task_type: 'local_bash', is_backgrounded: false, description: 'sleep' }),
      sys('task_notification', { task_id: 'bS', tool_use_id: 'tuS', status: 'completed' }),
      toolResult('tuS', 'agent-done', 'tuA'),
      text('Command completed', 'tuA'),
      ...done('a1', 'tuA'),
      level([]),
    ], [text('agent finished'), result()])
    expect(urgentPushes).toEqual([[resume, ['ou_user']]])
  } finally { session.dispose() }
})

test('a task ending while the previous card is still being finalized does not push that stale card', async () => {
  for (const resumeGap of [0, 400]) {
    urgentPushes.length = 0
    const { session, feed } = setup()
    try {
      fetchDelay = 150
      await session.onUserMessage('do it', [], 'ou_user', 'om_user_msg')
      await until(() => session.currentTurn !== null)
      await feed([init, ...launch('b1', 'tu1'), text('launched'), result()], 1)
      // 上一张卡的收尾（写卡、读额度）还在途时后台就结束、续跑轮开始。
      await feed([...done('b1', 'tu1'), level([]), init], 1)
      await tick(resumeGap)
      await feed([text('finished'), result()], 1)
      await until(() => idle(session), 15000)
      expect(urgentPushes).toEqual([[session.lastClosedTurnMessageId, ['ou_user']]])
    } finally { session.dispose() }
  }
}, 30000)

test('a task ending after the last request of a turn: Claude reports in the next turn, which gets the only push', async () => {
  const { session, feed } = setup()
  try {
    const first = await userTurn(session, feed, [...launch('C', 'tuC'), ...done('C', 'tuC'), text('pipeline still running'), result()])
    expect(urgentPushes).toEqual([])
    expect(session.completionPushPending?.messageId).toBe(first)
    await feed([init])
    // 后端这一轮已经开始但还没输出：欠账不能在这时打到上一张卡。
    session.clearCompletionNoticeTimer()
    await session.deliverCompletionNotice()
    expect(urgentPushes).toEqual([])
    await feed([sys('thinking_tokens', { estimated_tokens: 10 }), text('C finished: report'), result()])
    await until(() => idle(session))
    expect(session.lastClosedTurnMessageId).not.toBe(first)
    expect(urgentPushes).toEqual([[session.lastClosedTurnMessageId, ['ou_user']]])
  } finally { session.dispose() }
})

test('a task settling before the first output of a resume turn no longer swallows that turn\'s card', async () => {
  const { session, feed } = setup()
  try {
    const first = await userTurn(session, feed, [...launch('C', 'tuC'), ...launch('B', 'tuB'), ...done('C', 'tuC'), text('waiting'), result()])
    expect(urgentPushes).toEqual([])
    // C 的续跑轮刚开始（裸 init），B 也结束了。
    await feed([init, ...done('B', 'tuB'), level([]), sys('thinking_tokens', { estimated_tokens: 10 }), text('C finished: report'), result()])
    await until(() => idle(session))
    const resumeC = session.lastClosedTurnMessageId
    expect(resumeC).not.toBe(first)
    expect(session.bgResumePending).toBe(false)
    // B 在 C 这一轮的请求发出后才结束：原生再开一轮汇报 B，推送跟着它。
    expect(urgentPushes).toEqual([])
    await feed([init, text('B finished too'), result()])
    await until(() => idle(session))
    expect(session.lastClosedTurnMessageId).not.toBe(resumeC)
    expect(urgentPushes).toEqual([[session.lastClosedTurnMessageId, ['ou_user']]])
  } finally { session.dispose() }
})

test('several background tasks of one request: only the resume turn after the last one pushes', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...launch('A', 'tuA'), ...launch('B', 'tuB'), text('both launched'), result()])
    await resumeTurn(session, feed, done('A', 'tuA'), [text('A done, waiting for B'), result()])
    expect(urgentPushes).toEqual([])
    const last = await resumeTurn(session, feed, [...done('B', 'tuB'), level([])], [text('all done'), result()])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
  } finally { session.dispose() }
})

test('a settle folded into the turn (more tool calls follow) still pushes at that turn\'s close', async () => {
  const { session, feed } = setup()
  try {
    const first = await userTurn(session, feed, [
      ...launch('A', 'tuA'), ...done('A', 'tuA'),
      toolUse('tuR', 'Read', { file_path: '/tmp/x' }), toolResult('tuR', 'x'),
      text('done'), result(),
    ])
    expect(urgentPushes).toEqual([[first, ['ou_user']]])
  } finally { session.dispose() }
})

test('an earlier request\'s long-running background task does not block a later request', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...launch('srv', 'tuSrv'), text('server up'), result()])
    expect(urgentPushes).toEqual([])
    const second = await userTurn(session, feed, [text('answer'), result()])
    expect(urgentPushes).toEqual([[second, ['ou_user']]])
  } finally { session.dispose() }
})

test('a queued settle with no resume turn following still pushes the same card once idle', async () => {
  const { session, feed } = setup()
  try {
    const first = await userTurn(session, feed, [...launch('A', 'tuA'), ...done('A', 'tuA'), text('done'), result()])
    expect(urgentPushes).toEqual([])
    expect(session.completionNoticeTimer).not.toBeNull()
    session.clearCompletionNoticeTimer()
    await session.deliverCompletionNotice()
    expect(urgentPushes).toEqual([[first, ['ou_user']]])
  } finally { session.dispose() }
})

test('the agent stopped while a background task keeps running: one reminder after the idle wait, the final report still pushes', async () => {
  const { session, feed } = setup()
  try {
    const first = await userTurn(session, feed, [...launch('srv', 'tuSrv'), text('dev server started'), result()])
    expect(urgentPushes).toEqual([])
    expect(session.backgroundWaitReminderTimer).not.toBeNull()
    session.clearBackgroundWaitReminder()
    await session.deliverBackgroundWaitReminder()
    expect(urgentPushes).toEqual([[first, ['ou_user']]])
    // 同一任务链只提醒一次。
    session.armCompletionNotice()
    expect(session.backgroundWaitReminderTimer).toBeNull()
    await session.deliverBackgroundWaitReminder()
    expect(urgentPushes).toHaveLength(1)
    // 后台真的结束了：汇报那一轮照常推送。
    const resume = await resumeTurn(session, feed, [...done('srv', 'tuSrv'), level([])], [text('server exited'), result()])
    expect(urgentPushes).toEqual([[first, ['ou_user']], [resume, ['ou_user']]])
  } finally { session.dispose() }
})

test('the idle reminder never fires while a turn is running', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...launch('srv', 'tuSrv'), text('started'), result()])
    await session.onUserMessage('next', [], 'ou_user', 'om_next')
    await until(() => session.currentTurn !== null)
    expect(session.backgroundWaitReminderTimer).toBeNull()
    await session.deliverBackgroundWaitReminder()
    expect(urgentPushes).toEqual([])
    await feed([init, text('answer'), result()])
    await until(() => idle(session))
  } finally { session.dispose() }
})
