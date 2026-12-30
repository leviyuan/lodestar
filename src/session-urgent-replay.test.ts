// 用真机探测（Claude Agent SDK 0.3.346 / Claude Code 2.1.346）记录的原始消息序列回放：每一轮输出落在自己的卡上，
// 常规收尾不自动加急，只推送模型写了通知标签的那一轮。
// 后台 Bash：tool_use → background_tasks_changed → task_started(is_backgrounded) → tool_result → 正文 → result；
// 结束时：task_updated(completed) → task_notification → background_tasks_changed([]) → init → 正文 → result。
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { resetFeishuMock, sentCards, sentTexts, urgentPushes } from './feishu-test-mock'

const { Session } = await import('./session')
const { ClaudeAgentProcess } = await import('./claude-agent-process')
const cardkit = await import('./cardkit')

const originalFetch = globalThis.fetch
const replayCards = new Set<string>()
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
    if (data.card_id) replayCards.add(data.card_id)
    return new Response(JSON.stringify({ code: 0, data }), { headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
})
afterEach(async () => {
  // 回合结束后后台面板仍可能补写摘要和任务。先关掉本用例的写入入口并排空队列，
  // 避免上轮的 PATCH/PUT 消费后续 Card Kit 测试精确编排的响应。
  try { await Promise.all([...replayCards].map(id => cardkit.dispose(id))) }
  finally {
    replayCards.clear()
    globalThis.fetch = originalFetch
  }
})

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
  // 已经跑完过一轮。只有 init 没有 result 等于 Claude 自己的一轮还在跑，之后的用户消息会并入那一轮。
  if (bootInit) for (const message of [init, result()]) proc.handleMessage(message)
  const feed = async (msgs: any[], gap = 5) => { for (const m of msgs) { proc.handleMessage(m); await tick(gap) } }
  // Synchronous SDK bursts are faster than a Feishu card open.
  const burst = (...msgs: any[]) => { for (const m of msgs) proc.handleMessage(m) }
  return { session, proc, feed, burst }
}
const init = { type: 'system', subtype: 'init', session_id: 's1' }
const result = (text = 'ok') => ({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 's1', usage: { input_tokens: 10, output_tokens: 2 } })
/** 带通知标签的收尾回复。 */
const report = (t: string) => text(`${t}\n\n[[notice: 已完成]]`)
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

/** 最后一张主卡的消息 ID（测试替身按发送顺序编号；其他卡片同样占号，所以按卡片内容找）。 */
const lastTurnCard = () => {
  let i = sentCards.length
  while (i > 0 && !JSON.stringify(sentCards[i - 1]).includes('"element_id":"footer"')) i--
  if (!i) throw new Error('no turn card')
  return `om_status_${i}`
}

test('background Bash: neither the launch nor its settlement pushes, the tagged resume report does', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...launch('b1', 'tu1'), text('launched'), result()])
    expect(urgentPushes).toEqual([])
    const resume = await resumeTurn(session, feed, [...done('b1', 'tu1'), level([])], [report('finished'), result()])
    expect(urgentPushes).toEqual([[resume, ['ou_user']]])
    // 没写标签的下一份汇报照常落卡，不推送。
    await userTurn(session, feed, [...launch('b2', 'tu2'), text('launched again'), result()])
    await resumeTurn(session, feed, [...done('b2', 'tu2'), level([])], [text('finished again'), result()])
    expect(urgentPushes).toHaveLength(1)
  } finally { session.dispose() }
})

for (const explicit of [true, false]) {
  test(`autonomous Agent launch during card open preserves the SDK task and its report gets its own card (explicit=${explicit})`, async () => {
    const { session, feed, burst } = setup()
    try {
      await userTurn(session, feed, [text('initial answer'), result()])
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
      const last = await resumeTurn(session, feed, [...done('worker', 'spawn'), level([])], [report('report'), result()])
      expect(urgentPushes).toEqual([[last, ['ou_user']]])
      expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed' }])
    } finally { session.dispose() }
  })
}

test('consecutive autonomous results arriving before the first card opens keep their own cards', async () => {
  const { session, feed, burst } = setup()
  try {
    await userTurn(session, feed, [...launch('first', 'firstTool'), text('waiting'), result()])
    const initial = session.turnCounter
    burst(...done('first', 'firstTool'), level([]), init, ...asyncAgent(true), text('working'), result(),
      ...done('worker', 'spawn'), level([]), init, report('final report'), result())
    await until(() => idle(session))
    expect(session.turnCounter).toBe(initial + 2)
    expect(session.backgroundTasks.map((t: any) => t.status)).toEqual(['completed', 'completed'])
    expect(urgentPushes).toEqual([[lastTurnCard(), ['ou_user']]])
  } finally { session.dispose() }
})

test('a first SDK init opening a user batch cannot swallow the following resume turns', async () => {
  const { session, burst } = setup(false)
  try {
    await session.onUserMessage('start', [], 'ou_user', 'om_user')
    burst(init, ...launch('first', 'firstTool'), text('waiting'), result(),
      ...done('first', 'firstTool'), level([]), init, ...asyncAgent(true), text('working'), result(),
      ...done('worker', 'spawn'), level([]), init, report('report'), result())
    await until(() => idle(session))
    expect(session.turnCounter).toBe(3)
    expect(urgentPushes).toEqual([[lastTurnCard(), ['ou_user']]])
  } finally { session.dispose() }
})

test('a settlement after the last tool result but before card open does not swallow the next report', async () => {
  const { session, feed, burst } = setup()
  try {
    await userTurn(session, feed, [text('initial answer'), result()])
    burst(init, ...launch('work', 'tu'), ...done('work', 'tu'), level([]), text('waiting'), result())
    await until(() => idle(session))
    const waiting = lastTurnCard()
    burst(init, report('report'), result())
    await until(() => idle(session))
    expect(lastTurnCard()).not.toBe(waiting)
    expect(urgentPushes).toEqual([[lastTurnCard(), ['ou_user']]])
  } finally { session.dispose() }
})

test('a launch receipt binds a missing task_started and a final empty level settles it', async () => {
  const { session, feed } = setup()
  try {
    const [use, live, , receipt] = asyncAgent(false)
    await userTurn(session, feed, [use, live, receipt, text('waiting'), result()])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running' }])
    await feed([level([])])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed' }])
    expect(urgentPushes).toEqual([])
  } finally { session.dispose() }
})

const agentStart = (task_id: string, tool_use_id?: string, run_id?: string) =>
  sys('task_started', { ...agentEntry(task_id), tool_use_id, run_id, is_backgrounded: true, description: '检查' })
const agentReceipt = (tool: string, agentId: string, resolvedModel?: string) =>
  ({ ...toolResult(tool), tool_use_result: { status: 'async_launched', agentId, resolvedModel } })
const agentReport = (task_id: string, tool_use_id: string) =>
  sys('task_notification', { task_id, tool_use_id, status: 'completed', summary: `完成 ${task_id}` })

test('parallel starts without tool IDs bind by receipt, preserving early progress and the exact launch buttons', async () => {
  const { session, burst, proc } = setup()
  try {
    await session.onUserMessage('并发', [], 'ou_user', 'om_user')
    burst(init, toolUse('a', 'Agent', { prompt: '任务甲' }), toolUse('b', 'Task', { prompt: '任务乙' }))
    const ids = session.backgroundPanel.page.rows.map((row: any) => row.detailId)
    burst(agentStart('B'), agentStart('A'),
      sys('task_progress', { task_id: 'B', summary: '进度乙' }),
      { ...toolUse('inner', 'Bash', { command: 'echo test' }), agent_id: 'B' },
      { ...toolResult('inner', 'echoed'), agent_id: 'B' })
    await proc.observeSubagent({ hook_event_name: 'PreToolUse', agent_id: 'A', effort: { level: 'medium' } })
    expect(session.activeSubagents()).toBe(2)
    expect(session.backgroundPanel.page.rows).toHaveLength(2)
    expect(session.currentTurn.toolByUseId.has('inner')).toBe(false)
    burst(agentReceipt('a', 'A'), agentReceipt('b', 'B'))
    expect(session.backgroundTasks).toMatchObject([
      { id: 'A', toolUseId: 'a', effort: 'medium', prompt: '任务甲' },
      { id: 'B', toolUseId: 'b', summary: '进度乙', prompt: '任务乙' },
    ])
    expect(session.backgroundTasks[1].steps[0].brief).toContain('echoed')
    expect(session.backgroundPanel.page.rows.map((row: any) => row.detailId)).toEqual(ids)
    burst(agentReport('B', 'b'))
    expect(session.activeSubagents()).toBe(1)
    expect(session.backgroundTasks[0].status).toBe('running')
    burst(agentReport('A', 'a'))
    expect(session.activeSubagents()).toBe(0)
    for (const [index, task] of ['A', 'B'].entries()) {
      await session.showBackgroundTaskDetail(ids[index])
      expect(JSON.stringify(sentCards.at(-1))).toContain(`完成 ${task}`)
    }
    await session.closeTurnCard()
  } finally { session.dispose() }
})

test('a notification can bind parallel launches before their receipts without reviving a finished task', async () => {
  const { session, burst } = setup()
  try {
    await session.onUserMessage('并发', [], 'ou_user', 'om_user')
    burst(init, toolUse('a', 'Agent', { prompt: '甲' }), toolUse('b', 'Agent', { prompt: '乙' }),
      agentStart('B'), agentStart('A'), agentReport('B', 'b'), agentReceipt('a', 'A'), agentReceipt('b', 'B'))
    expect(session.backgroundTasks).toMatchObject([
      { id: 'A', toolUseId: 'a', status: 'running' },
      { id: 'B', toolUseId: 'b', status: 'completed', summary: '完成 B' },
    ])
    expect(session.backgroundPanel.page.rows).toHaveLength(2)
    burst(agentReport('A', 'a'))
    await session.closeTurnCard()
  } finally { session.dispose() }
})

test('a native child message with both IDs can resolve a pending row before the launch receipt', async () => {
  const { session, burst } = setup()
  try {
    await session.onUserMessage('派发', [], 'ou_user', 'om_user')
    burst(init, toolUse('a', 'Agent', { model: 'requested', prompt: '甲' }),
      toolUse('b', 'Agent', { prompt: '乙' }), agentStart('A'), agentStart('B'),
      { type: 'assistant', agent_id: 'A', parent_tool_use_id: 'a',
        message: { model: 'observed', content: [{ type: 'text', text: '进展' }] } })
    expect(session.backgroundTasks[0]).toMatchObject({ id: 'A', prompt: '甲', model: 'observed', reply: '进展' })
    burst(agentReceipt('a', 'A', 'stale'), agentReceipt('b', 'B'))
    expect(session.backgroundTasks).toMatchObject([{ id: 'A', model: 'observed' }, { id: 'B', prompt: '乙' }])
    burst(agentReport('A', 'a'), agentReport('B', 'b'))
    await session.closeTurnCard()
  } finally { session.dispose() }
})

test('a start before the tool and without a tool ID keeps both already-issued buttons after merging', async () => {
  const { session, burst } = setup()
  try {
    await session.onUserMessage('先收到启动', [], 'ou_user', 'om_user')
    burst(init, agentStart('child'), toolUse('spawn', 'Agent', { prompt: '启动说明' }))
    const ids = session.backgroundPanel.page.rows.map((row: any) => row.detailId)
    burst(agentReceipt('spawn', 'child'), agentReport('child', 'spawn'))
    expect(session.backgroundTasks).toHaveLength(1)
    expect(session.backgroundPanel.page.rows).toHaveLength(1)
    for (const id of ids) {
      await session.showBackgroundTaskDetail(id)
      expect(JSON.stringify(sentCards.at(-1))).toContain('启动说明')
      expect(JSON.stringify(sentCards.at(-1))).toContain('完成 child')
    }
    await session.closeTurnCard()
  } finally { session.dispose() }
})

test('old run commands and results cannot reach the main card or change the model after multiple resumes', async () => {
  const { session, burst } = setup()
  try {
    await session.onUserMessage('多次续跑', [], 'ou_user', 'om_user')
    burst(init, agentStart('child', 'x', 'r1'), agentReport('child', 'x'),
      agentStart('child', 'y', 'r2'), agentReport('child', 'y'), agentStart('child', 'z', 'r3'),
      { ...text('本轮进度', 'z'), agent_id: 'child', message: { ...text('本轮进度').message, model: 'new' } })
    for (const [id, agent_id] of [['x', 'child'], ['x', undefined], ['y', 'child'], ['other', 'child']]) {
      const stale = toolUse(`old-${id}`, 'Bash', { command: 'echo not-main' }, id)
      burst({ ...stale, agent_id, message: { ...stale.message, model: 'old' } },
        { ...toolResult(`old-${id}`, 'not-main', id), agent_id })
    }
    burst(agentReport('child', 'x'))
    expect(session.currentTurn.toolByUseId.size).toBe(0)
    expect(session.backgroundTasks).toMatchObject([{ model: 'new', reply: '本轮进度', status: 'running', steps: [] }])
    burst(agentReport('child', 'z'))
    await session.closeTurnCard()
  } finally { session.dispose() }
})

test('a receipt alone registers child hooks; an earlier child model wins over the launch snapshot', async () => {
  const { session, burst, proc } = setup()
  try {
    await session.onUserMessage('缺失启动事件', [], 'ou_user', 'om_user')
    burst(init, toolUse('a', 'Agent', { model: 'request' }), agentReceipt('a', 'A', 'receipt-model'),
      toolUse('b', 'Agent', { model: 'request' }), agentStart('B', 'b'),
      { type: 'assistant', agent_id: 'B', parent_tool_use_id: 'b', message: { model: 'observed', content: [] } },
      agentReceipt('b', 'B', 'outdated'))
    await proc.observeSubagent({ hook_event_name: 'SubagentStop', agent_id: 'A', effort: { level: 'medium' },
      last_assistant_message: '子代理完整报告' })
    expect(session.backgroundTasks).toMatchObject([
      { id: 'A', model: 'receipt-model', effort: 'medium', reply: '子代理完整报告' }, { id: 'B', model: 'observed' },
    ])
    burst(agentReport('A', 'a'), agentReport('B', 'b'))
    await session.closeTurnCard()
  } finally { session.dispose() }
})

test('a late Monitor input promotes a foreground shell, including one identified by the receipt alone', async () => {
  const { session, burst } = setup()
  try {
    await session.onUserMessage('监控', [], 'ou_user', 'om_user')
    burst(init, sys('task_started', { task_id: 'one', task_type: 'local_bash', tool_use_id: 'tool-1', is_backgrounded: false }),
      toolUse('tool-1', 'Monitor', { command: 'monitor 1' }),
      sys('task_started', { task_id: 'two', task_type: 'local_bash', is_backgrounded: true }),
      toolUse('tool-2', 'Monitor', { command: 'monitor 2' }),
      { ...toolResult('tool-2'), tool_use_result: { backgroundTaskId: 'two' } })
    expect(session.pendingBgTasks).toHaveLength(0)
    expect(session.backgroundTasks).toMatchObject([
      { id: 'one', command: 'monitor 1', type: 'monitor', isBackgrounded: true, daemon: true },
      { id: 'two', command: 'monitor 2', type: 'monitor', isBackgrounded: true, daemon: true },
    ])
    expect(session.hasBackgroundedWork()).toBe(false)
    burst(...done('one', 'tool-1'), ...done('two', 'tool-2'))
    await session.closeTurnCard()
  } finally { session.dispose() }
})

test('an early native start keeps its identity even if the Agent tool arrives later', async () => {
  const { session, feed } = setup()
  try {
    const [use, live, start, receipt] = asyncAgent(true)
    await userTurn(session, feed, [live, start, use, receipt, text('waiting'), result()])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running' }])
    const last = await resumeTurn(session, feed, [...done('worker', 'spawn'), level([])], [report('done'), result()])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed' }])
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
    const last = await resumeTurn(session, feed, [...done('worker', 'spawn'), level([])], [report('done'), result()])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed' }])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
  } finally { session.dispose() }
})

test('a completion carrying both ids settles an unbound Agent even without a structured receipt', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [asyncAgent(true)[0], toolResult('spawn'), text('waiting'), result()])
    expect(session.backgroundTasks).toMatchObject([{ id: 'spawn', status: 'running' }])
    const last = await resumeTurn(session, feed, [...done('worker', 'spawn'), level([])], [report('report'), result()])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed' }])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
  } finally { session.dispose() }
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
    const last = await resumeTurn(session, feed, [...done('worker', 'send'), level([])], [report('report'), result()])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed' }])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
  } finally { session.dispose() }
})

for (const tagged of [true, false]) {
  test(`a final report that could not get a card is sent as text and pushed only when tagged (tagged=${tagged})`, async () => {
    const { session, feed, burst } = setup()
    try {
      await userTurn(session, feed, [...launch('first', 'tu'), text('waiting'), result()])
      await feed([...done('first', 'tu'), level([])])
      await session.backgroundSync
      const convert = spyOn(cardkit, 'convertMessageToCard').mockImplementationOnce(async () => { throw new Error('cannot convert') })
      try {
        burst(init, tagged ? report('final report') : text('final report'), result())
        await until(() => idle(session))
      } finally { convert.mockRestore() }
      expect(sentTexts).toHaveLength(1)
      expect(sentTexts[0]).toContain('final report')
      // 手机通知显示的是消息开头，所以通知文字和群名放在首行。
      expect(sentTexts[0].startsWith(`已完成（${session.sessionName}）\n`)).toBe(tagged)
      expect(urgentPushes).toEqual(tagged ? [['om_text', ['ou_user']]] : [])
    } finally { session.dispose() }
  })
}

test('an autonomous chain after restart pushes only the tagged report, to the person who asked', async () => {
  const { session, feed, burst } = setup()
  session.lastUserOpenId = 'ou_user'
  try {
    const [use, , start, receipt] = asyncAgent(true)
    burst(init, ...launch('b1', 'tu1'), use, level([['b1', 'local_bash'], ['worker', 'local_agent']]),
      start, receipt, text('waiting'), result())
    await until(() => idle(session))
    await resumeTurn(session, feed, [...done('worker', 'spawn'), level([['b1', 'local_bash']])], [text('one left'), result()])
    expect(urgentPushes).toEqual([])
    const last = await resumeTurn(session, feed, [...done('b1', 'tu1'), level([])], [report('done'), result()])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
  } finally { session.dispose() }
})

test('a background subagent with its own foreground command keeps one row until its report', async () => {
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
      // 子 Agent 内部的正文不上主卡，里面的标签也不是主 Agent 的请求。
      text('Command completed\n[[notice: 子任务完成]]', 'tuA'),
      ...done('a1', 'tuA'),
      level([]),
    ], [report('agent finished'), result()])
    expect(session.backgroundTasks).toMatchObject([{ id: 'a1', status: 'completed' }])
    expect(urgentPushes).toEqual([[resume, ['ou_user']]])
  } finally { session.dispose() }
})

test('a turn starting while the previous card is still being finalized: each tagged reply pushes its own card', async () => {
  for (const [resumeGap, firstTagged] of [[0, false], [400, false], [0, true]] as const) {
    urgentPushes.length = 0
    const { session, feed } = setup()
    try {
      fetchDelay = 150
      await session.onUserMessage('do it', [], 'ou_user', 'om_user_msg')
      await until(() => session.currentTurn !== null)
      const first = session.currentTurn.messageId
      await feed([init, ...launch('b1', 'tu1'), firstTagged ? report('launched') : text('launched'), result()], 1)
      // 上一张卡的收尾（写卡、读额度）还在途时后台就结束、续跑轮开始。
      await feed([...done('b1', 'tu1'), level([]), init], 1)
      await tick(resumeGap)
      await feed([report('finished'), result()], 1)
      await until(() => idle(session), 15000)
      const last = lastTurnCard()
      expect(last).not.toBe(first)
      expect(urgentPushes).toEqual([...(firstTagged ? [[first, ['ou_user']]] : []), [last, ['ou_user']]] as any)
    } finally { session.dispose() }
  }
}, 30000)

test('a task ending after the last request of a turn: Claude reports in the next turn, on its own card', async () => {
  const { session, feed } = setup()
  try {
    const first = await userTurn(session, feed, [...launch('C', 'tuC'), ...done('C', 'tuC'), text('pipeline still running'), result()])
    await feed([init, sys('thinking_tokens', { estimated_tokens: 10 }), report('C finished: report'), result()])
    await until(() => idle(session))
    expect(lastTurnCard()).not.toBe(first)
    expect(urgentPushes).toEqual([[lastTurnCard(), ['ou_user']]])
  } finally { session.dispose() }
})

test('a task settling before the first output of a resume turn does not swallow that turn\'s card', async () => {
  const { session, feed } = setup()
  try {
    const first = await userTurn(session, feed, [...launch('C', 'tuC'), ...launch('B', 'tuB'), ...done('C', 'tuC'), text('waiting'), result()])
    // C 的续跑轮刚开始（裸 init），B 也结束了。
    await feed([init, ...done('B', 'tuB'), level([]), sys('thinking_tokens', { estimated_tokens: 10 }), text('C finished: report'), result()])
    await until(() => idle(session))
    const resumeC = lastTurnCard()
    expect(resumeC).not.toBe(first)
    expect(session.bgResumePending).toBe(false)
    // B 在 C 这一轮的请求发出后才结束：原生再开一轮汇报 B。
    await feed([init, report('B finished too'), result()])
    await until(() => idle(session))
    expect(lastTurnCard()).not.toBe(resumeC)
    expect(urgentPushes).toEqual([[lastTurnCard(), ['ou_user']]])
  } finally { session.dispose() }
})

test('a subagent ending a turn while its own background command runs stays running until its final report', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    // 子 Agent 起了一条后台命令就结束了这一轮：原生把这段话当通知交给主 Agent，主 Agent 另开一轮转述。
    await feed([...ownedLaunch('worker', 'build'), ...interimStop('worker', 'spawn', 'build')])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running', waiting: true, isBackgrounded: true }])
    expect(session.backgroundTasks[0].endTime).toBeUndefined()
    expect(session.bgResumePending).toBe(false)
    const interim = await autonomousTurn(session, feed, [text('the agent is waiting for its build'), result()])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running', waiting: true }])
    // 命令结束，原生唤醒同一个子 Agent：它又在执行。
    await feed([...ownedDone('worker', 'build'), ...wake('worker', 'spawn')])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running' }])
    expect(session.backgroundTasks[0].waiting).toBeUndefined()
    const last = await resumeTurn(session, feed, finalReport('worker', 'spawn'), [report('report'), result()])
    expect(last).not.toBe(interim)
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed', summary: 'all done' }])
    expect(urgentPushes).toEqual([[last, ['ou_user']]])
  } finally { session.dispose() }
})

test('a notification marked as waiting on other agents does not end the task', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    // 原生先发这一轮的 completed，随后的通知才说明它在等自己派出的 Agent。
    await feed([
      sys('task_updated', { task_id: 'worker', patch: { status: 'completed', end_time: 1 } }),
      sys('task_notification', { task_id: 'worker', tool_use_id: 'spawn', status: 'completed', summary: 'waiting for the reviewer', waiting_on_agents: true }),
      levelOf([], ['worker']),
    ])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'running', waiting: true }])
    expect(session.backgroundTasks[0].endTime).toBeUndefined()
    await resumeTurn(session, feed, finalReport('worker', 'spawn'), [text('report'), result()])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed' }])
    expect(urgentPushes).toEqual([])
  } finally { session.dispose() }
})

test('a waiting subagent the SDK never wakes again is settled from the live list', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    await feed([...ownedLaunch('worker', 'build'), ...interimStop('worker', 'spawn', 'build')])
    await autonomousTurn(session, feed, [text('the agent is waiting for its build'), result()])
    // 命令结束了，原生却没有再唤醒子 Agent：电平里它名下已没有工作、也不在等待名单里。
    await feed([sys('task_notification', { task_id: 'build', status: 'completed', owned_by_subagent: true }), levelOf([])])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'completed' }])
    expect(session.backgroundTasks[0].waiting).toBeUndefined()
  } finally { session.dispose() }
})

test('a waiting subagent stopped with only a status patch is no longer waiting', async () => {
  const { session, feed } = setup()
  try {
    await userTurn(session, feed, [...asyncAgent(true), text('launched'), result()])
    await feed([...ownedLaunch('worker', 'build'), ...interimStop('worker', 'spawn', 'build')])
    await feed([sys('task_updated', { task_id: 'worker', patch: { status: 'killed', end_time: 9 } })])
    expect(session.backgroundTasks).toMatchObject([{ id: 'worker', status: 'killed' }])
    expect(session.backgroundTasks[0].waiting).toBeUndefined()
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
  test(`a scheduler fire (${source}) opens the ⏰ card and pushes only when tagged`, async () => {
    const { session, feed } = setup()
    try {
      await userTurn(session, feed, [text('scheduled'), result()])
      const quiet = await scheduledTurn(session, feed, 'fire-1', [text('patrol ok'), result()], source)
      expect(quiet.trigger).toBe('scheduled_wakeup')
      expect(quiet.card).toContain('⏰ 定时任务触发')
      expect(quiet.card).not.toContain('🔁 后台任务完成')
      expect(urgentPushes).toEqual([])
      const found = await scheduledTurn(session, feed, 'fire-2', [report('patrol found a problem'), result()], source)
      expect(urgentPushes).toEqual([[found.messageId, ['ou_user']]])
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
    await feed([init, text('working'), fire('fire-1'), report('saw the reminder too'), result(), fireDone('fire-1')])
    await until(() => idle(session))
    expect(session.turnCounter).toBe(turns)
    expect(urgentPushes).toEqual([[open, ['ou_user']]])
  } finally { session.dispose() }
})
