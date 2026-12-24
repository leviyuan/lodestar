// 用真机探测（Claude Agent SDK 0.3.346 / Claude Code 2.1.346）记录的原始消息序列回放完成加急。
// 后台 Bash：tool_use → background_tasks_changed → task_started(is_backgrounded) → tool_result → 正文 → result；
// 结束时：task_updated(completed) → task_notification → background_tasks_changed([]) → init → 正文 → result。
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { resetFeishuMock, sentCards, sentTexts, urgentPushes } from './feishu-test-mock'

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

/** 没有任务结算在前的自主轮次（子 Agent 中途的话、Agent 之间的消息）：裸 init 之后第一条主线程输出才开卡。 */
async function autonomousTurn(session: any, feed: (msgs: any[]) => Promise<void>, body: any[]): Promise<string> {
  await feed([init, body[0]])
  await until(() => session.currentTurn !== null)
  const msgId = session.currentTurn.messageId
  await feed(body.slice(1))
  await until(() => idle(session))
  return msgId
}

// 真机探测（Claude Code 2.1.357）：子 Agent 自己启动的后台命令还在跑时它结束一轮。原生照发它的
// task_updated(completed) 与 task_notification，电平里只剩那条命令、另用 waiting_task_ids 列出子 Agent；
// 命令结束后原生唤醒它（同一 task_id、新的 run_id），再汇报一次才是真正结束。
const agentEntry = (id: string) => ({ task_id: id, task_type: 'local_agent', subagent_type: 'general-purpose' })
const ownedEntry = (id: string, owner: string) => ({ task_id: id, task_type: 'local_bash', parent_task_id: owner })
const levelOf = (tasks: any[], waiting?: string[]) =>
  sys('background_tasks_changed', { tasks, ...(waiting ? { waiting_task_ids: waiting } : {}) })
const ownedLaunch = (owner: string, child: string) => [
  levelOf([agentEntry(owner), ownedEntry(child, owner)]),
  sys('task_started', { ...ownedEntry(child, owner), owned_by_subagent: true, is_backgrounded: true, description: 'build' }),
]
const interimStop = (owner: string, tu: string, child: string) => [
  sys('task_updated', { task_id: owner, patch: { status: 'completed', end_time: 1 } }),
  sys('task_notification', { task_id: owner, tool_use_id: tu, status: 'completed', summary: 'build started, waiting for it' }),
  levelOf([ownedEntry(child, owner)], [owner]),
]
const ownedDone = (owner: string, child: string) => [
  sys('task_updated', { task_id: child, patch: { status: 'completed', end_time: 2 } }),
  sys('task_notification', { task_id: child, status: 'completed', owned_by_subagent: true }),
  levelOf([], [owner]),
]
const wake = (owner: string, tu: string) => [
  levelOf([agentEntry(owner)]),
  sys('task_started', { ...agentEntry(owner), tool_use_id: tu, is_backgrounded: true, description: 'work' }),
]
const finalReport = (owner: string, tu: string) => [
  sys('task_updated', { task_id: owner, patch: { status: 'completed', end_time: 3 } }),
  sys('task_notification', { task_id: owner, tool_use_id: tu, status: 'completed', summary: 'all done', summary_is_report: true }),
  levelOf([]),
]

const MIN = 60_000
/** 空闲提醒的计时器还有多久到点；没在计时为 null。 */
const reminderIn = (session: any): number | null =>
  session.backgroundWaitReminderTimer ? session.backgroundWaitReminderDueAt - Date.now() : null
/** 计时器到点。 */
const fireReminder = (session: any) => {
  clearTimeout(session.backgroundWaitReminderTimer)
  session.backgroundWaitReminderTimer = null
  session.onBackgroundWaitReminderDue()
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

test('an earlier request\'s subagent still blocks later requests and the turns in between: only its final report pushes', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    expect(urgentPushes).toEqual([])
    // 用户又问了一句：这一轮答完了，但更早请求派出的子 Agent 还在跑，任务没有完工。
    const second = await userTurn(session, feed, [text('still running'), result()])
    expect(urgentPushes).toEqual([])
    expect(session.completionPushPending?.messageId).toBe(second)
    // 子 Agent 发来消息触发的自主轮次同样不推送。
    const relay = await autonomousTurn(session, feed, [text('the agent asked a question, answered it'), result()])
    expect(urgentPushes).toEqual([])
    expect(session.completionPushPending?.messageId).toBe(relay)
    const last = await resumeTurn(session, feed, [...done('worker', 'spawn'), level([])], [text('report'), result()])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
    expect(session.completionPushPending).toBeNull()
  } finally { session.dispose() }
})

test('a subagent ending a turn while its own background command runs has not finished: only its final report pushes', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    // 子 Agent 起了一条后台命令就结束了这一轮：原生把这段话当通知交给主 Agent，主 Agent 另开一轮转述。
    await feed([...ownedLaunch('worker', 'build'), ...interimStop('worker', 'spawn', 'build')])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running', waiting: true, isBackgrounded: true }])
    expect(session.backgroundTasks[0].endTime).toBeUndefined()
    expect(session.bgResumePending).toBe(false)
    const interim = await autonomousTurn(session, feed, [text('the agent is waiting for its build'), result()])
    expect(urgentPushes).toEqual([])
    expect(session.completionPushPending?.messageId).toBe(interim)
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running', waiting: true }])
    // 命令结束，原生唤醒同一个子 Agent：它又在执行。
    await feed([...ownedDone('worker', 'build'), ...wake('worker', 'spawn')])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running' }])
    expect(session.backgroundTasks[0].waiting).toBeUndefined()
    // 欠着的推送没有被当成新工作冲掉，也没有提前发出。
    expect(session.completionPushPending?.messageId).toBe(interim)
    expect(urgentPushes).toEqual([])
    const last = await resumeTurn(session, feed, finalReport('worker', 'spawn'), [text('report'), result()])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed', summary: 'all done' }])
    expect(session.completionPushPending).toBeNull()
  } finally { session.dispose() }
})

test('a notification marked as waiting on other agents does not end the task', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    await feed([
      sys('task_updated', { task_id: 'worker', patch: { status: 'completed', end_time: 1 } }),
      sys('task_notification', { task_id: 'worker', tool_use_id: 'spawn', status: 'completed', summary: 'waiting for the reviewer', waiting_on_agents: true }),
      levelOf([], ['worker']),
    ])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running', waiting: true }])
    expect(session.backgroundTasks[0].endTime).toBeUndefined()
    await autonomousTurn(session, feed, [text('the agent is waiting for a reviewer'), result()])
    expect(urgentPushes).toEqual([])
    const last = await resumeTurn(session, feed, finalReport('worker', 'spawn'), [text('report'), result()])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
  } finally { session.dispose() }
})

test('a subagent waiting on agents it started brings no report turn: the owed push, its request and the reminder all survive', async () => {
  const { session, feed } = setup()
  try {
    const first = await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    expect(session.completionPushPending?.messageId).toBe(first)
    const origin = session.backgroundTasks[0].originTurnNo
    const generation = session.backgroundWorkGeneration
    // 原生先发这一轮的 completed，随后的通知才说明它在等自己派出的 Agent；主 Agent 不会为这一轮另开汇报轮。
    await feed([
      sys('task_updated', { task_id: 'worker', patch: { status: 'completed', end_time: 1 } }),
      sys('task_notification', { task_id: 'worker', tool_use_id: 'spawn', status: 'completed', summary: 'waiting for the reviewer', waiting_on_agents: true }),
      levelOf([], ['worker']),
    ])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running', waiting: true, originTurnNo: origin }])
    // 回到等待不是新启动的工作：欠着的通知没有被冲掉，也没有提前发出。
    expect(session.backgroundWorkGeneration).toBe(generation)
    expect(session.completionPushPending?.messageId).toBe(first)
    await session.deliverCompletionNotice()
    expect(urgentPushes).toEqual([])
    // 它等的 Agent 可能一直不回来：空闲满十分钟照常提醒。
    expect(reminderIn(session)).toBeLessThanOrEqual(10 * MIN)
    session.clearBackgroundWaitReminder()
    await session.deliverBackgroundWaitReminder()
    expect(urgentPushes).toEqual([[first, ['ou_user']]])
    const last = await resumeTurn(session, feed, finalReport('worker', 'spawn'), [text('report'), result()])
    expect(urgentPushes).toEqual([[first, ['ou_user']], [last, ['ou_user']]])
  } finally { session.dispose() }
})

test('a waiting subagent the SDK never wakes again is settled from the live list and the owed push goes out', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    await feed([...ownedLaunch('worker', 'build'), ...interimStop('worker', 'spawn', 'build')])
    const interim = await autonomousTurn(session, feed, [text('the agent is waiting for its build'), result()])
    expect(urgentPushes).toEqual([])
    // 命令结束了，原生却没有再唤醒子 Agent：电平里它名下已没有工作、也不在等待名单里。
    await feed([sys('task_notification', { task_id: 'build', status: 'completed', owned_by_subagent: true }), levelOf([])])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed' }])
    expect(session.backgroundTasks[0].waiting).toBeUndefined()
    expect(session.completionNoticeTimer).not.toBeNull()
    session.clearCompletionNoticeTimer()
    await session.deliverCompletionNotice()
    expect(urgentPushes).toEqual([[interim, ['ou_user']]])
  } finally { session.dispose() }
})

test('a waiting subagent that is stopped with only a status patch stops blocking', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    await feed([...ownedLaunch('worker', 'build'), ...interimStop('worker', 'spawn', 'build')])
    const interim = await autonomousTurn(session, feed, [text('the agent is waiting for its build'), result()])
    await feed([sys('task_updated', { task_id: 'worker', patch: { status: 'killed', end_time: 9 } })])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'killed' }])
    expect(session.backgroundTasks[0].waiting).toBeUndefined()
    expect(urgentPushes).toEqual([])
    session.clearCompletionNoticeTimer()
    await session.deliverCompletionNotice()
    expect(urgentPushes).toEqual([[interim, ['ou_user']]])
  } finally { session.dispose() }
})

test('no idle reminder while a subagent is still working; one that waits on its own command gets it', async () => {
  const { session, feed } = setup()
  try {
    const first = await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    expect(session.completionPushPending?.messageId).toBe(first)
    // 子 Agent 正在执行：它结束后会回来汇报并照常推送。空闲满十分钟不提醒，只在它长时间没有任何动静时才核对。
    expect(reminderIn(session)).toBeGreaterThan(29 * MIN)
    await session.deliverBackgroundWaitReminder()
    expect(urgentPushes).toEqual([])
    // 它停下来等自己的后台命令：这条命令可能不会结束，从这时起空闲满十分钟即提醒。
    await feed([...ownedLaunch('worker', 'build'), ...interimStop('worker', 'spawn', 'build')])
    expect(reminderIn(session)).toBeGreaterThan(9 * MIN)
    expect(reminderIn(session)).toBeLessThanOrEqual(10 * MIN)
    // 被唤醒后又在执行：到点不提醒，顺延到它静默满时长之后。
    await feed([...ownedDone('worker', 'build'), ...wake('worker', 'spawn')])
    fireReminder(session)
    await tick(20)
    expect(urgentPushes).toEqual([])
    expect(reminderIn(session)).toBeGreaterThan(29 * MIN)
    // 再次转入等待并一直空闲：提醒一次。
    await feed([...ownedLaunch('worker', 'build2'), ...interimStop('worker', 'spawn', 'build2')])
    expect(reminderIn(session)).toBeLessThanOrEqual(10 * MIN)
    session.clearBackgroundWaitReminder()
    await session.deliverBackgroundWaitReminder()
    expect(urgentPushes).toEqual([[first, ['ou_user']]])
    // 真正结束后汇报那一轮照常推送。
    await feed([...ownedDone('worker', 'build2'), ...wake('worker', 'spawn')])
    const last = await resumeTurn(session, feed, finalReport('worker', 'spawn'), [text('report'), result()])
    expect(urgentPushes).toEqual([[first, ['ou_user']], [last, ['ou_user']]])
  } finally { session.dispose() }
})

test('a running subagent next to a background command: the reminder starts only once the command is all that is left', async () => {
  const { session, feed } = setup()
  try {
    const first = await userTurn(session, feed, [
      ...launch('srv', 'tuSrv'),
      toolUse('spawn', 'Agent', { description: 'work', prompt: 'p', run_in_background: true }),
      level([['srv', 'local_bash'], ['worker', 'local_agent']]),
      sys('task_started', { task_id: 'worker', tool_use_id: 'spawn', task_type: 'local_agent', is_backgrounded: true, description: 'work' }),
      { ...toolResult('spawn'), tool_use_result: { status: 'async_launched', agentId: 'worker', isAsync: true } },
      text('launched'), result(),
    ])
    expect(session.backgroundTasks.map((task: any) => [task.id, task.status])).toEqual([['srv', 'running'], ['worker', 'running']])
    expect(reminderIn(session)).toBeGreaterThan(29 * MIN)
    await session.deliverBackgroundWaitReminder()
    expect(urgentPushes).toEqual([])
    // 子 Agent 被停掉、没有续跑轮来重新计时：只剩那条可能不会结束的命令，从这一刻起空闲满十分钟提醒。
    await feed([sys('task_updated', { task_id: 'worker', patch: { status: 'killed', end_time: 9 } })])
    expect(session.backgroundTasks.map((task: any) => [task.id, task.status])).toEqual([['srv', 'running'], ['worker', 'killed']])
    expect(reminderIn(session)).toBeGreaterThan(9 * MIN)
    expect(reminderIn(session)).toBeLessThanOrEqual(10 * MIN)
    session.clearBackgroundWaitReminder()
    await session.deliverBackgroundWaitReminder()
    expect(urgentPushes).toEqual([[first, ['ou_user']]])
  } finally { session.dispose() }
})

test('a subagent that shows no sign of life for half an hour gets one reminder', async () => {
  const { session, feed } = setup()
  try {
    const first = await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    expect(reminderIn(session)).toBeGreaterThan(29 * MIN)
    // 期间它有过动静（进度、工具调用）：计时到点时顺延，不提醒。
    session.backgroundWaitSince = Date.now() - 31 * MIN
    session.backgroundActivityAt = Date.now() - 31 * MIN
    await feed([sys('task_progress', { task_id: 'worker', usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 }, last_tool_name: 'Bash' })])
    fireReminder(session)
    await tick(20)
    expect(urgentPushes).toEqual([])
    expect(reminderIn(session)).toBeGreaterThan(29 * MIN)
    // 它内部的工具调用同样算动静，即使归属的是它派出的、任务卡上没有对应行的下一层 Agent。
    session.backgroundActivityAt = Date.now() - 31 * MIN
    await feed([toolUse('inner', 'Bash', { command: 'make' }, 'nested-agent-tool')])
    fireReminder(session)
    await tick(20)
    expect(urgentPushes).toEqual([])
    expect(reminderIn(session)).toBeGreaterThan(29 * MIN)
    // 半小时没有任何动静：可能卡住，也可能漏收了结束事件。提醒一次。
    session.backgroundActivityAt = Date.now() - 31 * MIN
    fireReminder(session)
    await until(() => urgentPushes.length === 1)
    expect(urgentPushes).toEqual([[first, ['ou_user']]])
    // 同一任务链只提醒一次；它真的结束时汇报那一轮照常推送。
    fireReminder(session)
    await tick(20)
    expect(urgentPushes).toHaveLength(1)
    const last = await resumeTurn(session, feed, [...done('worker', 'spawn'), level([])], [text('report'), result()])
    expect(urgentPushes).toEqual([[first, ['ou_user']], [last, ['ou_user']]])
  } finally { session.dispose() }
})

test('a subagent silent for half an hour no longer blocks a later request, and the push owed for it goes out', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    // 第二个请求答完时子 Agent 刚有过动静：任务没完，先欠着。
    const second = await userTurn(session, feed, [text('answer'), result()])
    expect(urgentPushes).toEqual([])
    expect(session.completionPushPending?.messageId).toBe(second)
    // 之后它半小时没有任何动静：结束拿不准，不再拦着这个更晚的请求，计时到点后补发欠下的通知。
    session.backgroundActivityAt = Date.now() - 31 * MIN
    fireReminder(session)
    expect(session.completionNoticeTimer).not.toBeNull()
    session.clearCompletionNoticeTimer()
    await session.deliverCompletionNotice()
    expect(urgentPushes).toEqual([[second, ['ou_user']]])
    // 再来的请求答完即推送。
    const third = await userTurn(session, feed, [text('another answer'), result()])
    expect(urgentPushes).toEqual([[second, ['ou_user']], [third, ['ou_user']]])
  } finally { session.dispose() }
})

test('a subagent left waiting on a command that never ends: its own request only gets the reminder, later requests push again after half an hour of silence', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    // 子 Agent 起了一条不会结束的后台命令（比如开发服务器）就停下了，主 Agent 另开一轮转述。
    await feed([...ownedLaunch('worker', 'server'), ...interimStop('worker', 'spawn', 'server')])
    const interim = await autonomousTurn(session, feed, [text('the agent left a server running'), result()])
    expect(urgentPushes).toEqual([])
    // 它自己那个请求一直被拦着：空闲满十分钟提醒一次。
    expect(reminderIn(session)).toBeLessThanOrEqual(10 * MIN)
    session.clearBackgroundWaitReminder()
    await session.deliverBackgroundWaitReminder()
    expect(urgentPushes).toEqual([[interim, ['ou_user']]])
    // 不久后的另一个请求：那条命令也许很快结束、子 Agent 还会回来汇报，先欠着。
    const second = await userTurn(session, feed, [text('answer'), result()])
    expect(urgentPushes).toHaveLength(1)
    expect(session.completionPushPending?.messageId).toBe(second)
    expect(reminderIn(session)).toBeLessThanOrEqual(10 * MIN)
    // 后台半小时没有任何动静：那条命令多半不会结束，不再拦着更晚的请求，欠下的通知补发。
    session.backgroundActivityAt = Date.now() - 31 * MIN
    fireReminder(session)
    expect(session.completionNoticeTimer).not.toBeNull()
    session.clearCompletionNoticeTimer()
    await session.deliverCompletionNotice()
    expect(urgentPushes).toEqual([[interim, ['ou_user']], [second, ['ou_user']]])
    // 再来的请求答完即推送；子 Agent 那一行仍是等待中，它自己那个请求照旧拦着。
    const third = await userTurn(session, feed, [text('another answer'), result()])
    expect(urgentPushes).toEqual([[interim, ['ou_user']], [second, ['ou_user']], [third, ['ou_user']]])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running', waiting: true }])
    expect(session.hasNoticeBlockingBackgroundWork(1)).toBe(true)
  } finally { session.dispose() }
})

// 真机探测（Claude Code 2.1.357）：定时任务触发（CronCreate、动态 /loop）只在命令生命周期帧上标出来源，随后是
// 没有宿主输入的 init、这一轮的输出与 result，最后是同一条命令的 completed；流里没有 user 行，也没有提示词。
const fire = (id: string, source = 'schedule_wakeup') => ({ type: 'command_lifecycle', command_uuid: id, state: 'started', wakeup_source: source })
const fireDone = (id: string) => ({ type: 'command_lifecycle', command_uuid: id, state: 'completed' })
async function scheduledTurn(session: any, feed: (msgs: any[]) => Promise<void>, id: string, body: any[], source?: string) {
  await feed([fire(id, source), init])
  await until(() => session.currentTurn !== null)
  const { messageId, trigger } = session.currentTurn
  const card = JSON.stringify(sentCards.at(-1))
  await feed([...body, fireDone(id)])
  await until(() => idle(session))
  return { messageId, trigger, card }
}

for (const source of ['schedule_wakeup', 'loop_wakeup']) {
  test(`a scheduler fire (${source}) opens the ⏰ card and its close pushes like any finished turn`, async () => {
    const { session, feed } = setup()
    try {
      const first = await userTurn(session, feed, [text('scheduled'), result()])
      const wake = await scheduledTurn(session, feed, 'fire-1', [text('patrol ok'), result()], source)
      expect(wake.trigger).toBe('scheduled_wakeup')
      expect(wake.card).toContain('⏰ 定时任务触发')
      expect(wake.card).not.toContain('🔁 后台任务完成')
      expect(urgentPushes).toEqual([[first, ['ou_user']], [wake.messageId, ['ou_user']]])
    } finally { session.dispose() }
  })
}

test('a scheduler fire that lands inside a running turn is folded into it: no second card', async () => {
  const { session, feed } = setup()
  try {
    await session.onUserMessage('do it', [], 'ou_user', 'om_fold')
    await until(() => session.currentTurn !== null)
    const open = session.currentTurn.messageId
    const turns = session.turnCounter
    await feed([init, text('working'), fire('fire-1'), text('saw the reminder too'), result(), fireDone('fire-1')])
    await until(() => idle(session))
    expect(session.turnCounter).toBe(turns)
    expect(urgentPushes).toEqual([[open, ['ou_user']]])
  } finally { session.dispose() }
})

test('a scheduled check-in while the request\'s background command still runs does not push: one idle reminder per fire, then the final report', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...launch('build', 'tuB'), text('started, will check back'), result()])
    expect(urgentPushes).toEqual([])
    // 定时唤醒接着做这次请求的事：构建还在跑，这一轮收尾不算完工。
    const wake1 = await scheduledTurn(session, feed, 'fire-1', [text('still building'), result()])
    expect(wake1.trigger).toBe('scheduled_wakeup')
    expect(urgentPushes).toEqual([])
    expect(session.completionPushPending?.messageId).toBe(wake1.messageId)
    // 之后一直空闲：满十分钟提醒一次，免得这条命令永远不结束时没有任何通知。
    expect(reminderIn(session)).toBeLessThanOrEqual(10 * MIN)
    session.clearBackgroundWaitReminder()
    await session.deliverBackgroundWaitReminder()
    expect(urgentPushes).toEqual([[wake1.messageId, ['ou_user']]])
    // 下一次触发同样不推完成；每次触发各自可以再提醒。
    const wake2 = await scheduledTurn(session, feed, 'fire-2', [text('still building'), result()])
    expect(urgentPushes).toHaveLength(1)
    expect(session.completionPushPending?.messageId).toBe(wake2.messageId)
    expect(reminderIn(session)).toBeLessThanOrEqual(10 * MIN)
    // 构建结束，汇报那一轮才是完工。
    const last = await resumeTurn(session, feed, [...done('build', 'tuB'), level([])], [text('build done'), result()])
    expect(urgentPushes).toEqual([[wake1.messageId, ['ou_user']], [last, ['ou_user']]])
  } finally { session.dispose() }
})

test('a scheduled turn is not held back by a background command left from before the latest request', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...launch('srv', 'tuSrv'), text('dev server started'), result()])
    const second = await userTurn(session, feed, [text('patrol scheduled'), result()])
    expect(urgentPushes).toEqual([[second, ['ou_user']]])
    const wake = await scheduledTurn(session, feed, 'fire-1', [text('patrol ok'), result()])
    expect(urgentPushes).toEqual([[second, ['ou_user']], [wake.messageId, ['ou_user']]])
  } finally { session.dispose() }
})

test('a scheduled check-in while a subagent still works does not push; the subagent\'s report does', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    const second = await userTurn(session, feed, [text('patrol scheduled'), result()])
    const wake = await scheduledTurn(session, feed, 'fire-1', [text('agent still working'), result()])
    expect(urgentPushes).toEqual([])
    expect(session.completionPushPending?.messageId).toBe(wake.messageId)
    const last = await resumeTurn(session, feed, finalReport('worker', 'spawn'), [text('report'), result()])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
    expect(second).not.toBe(last)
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
