import { describe, expect, test } from 'bun:test'

import {
  applyBgTaskStarted,
  applyBgTaskProgress,
  applyBgTaskUpdated,
  promotePendingOnAdvance,
  applyBgTaskSettled,
  applyBgToolUse,
  applyBgToolResult,
  isBgTerminal,
  hasActiveBgTask,
  isAwaitedBgTask,
  backgroundTaskDetailCard,
  backgroundTaskPage,
  backgroundTransferNote,
  backgroundTasksPanel,
  backgroundTaskSummary,
  emptyBgStore,
  elapsedBucket,
  liveElapsed,
  LIVE_ELAPSED_SECOND_FOOTER_TICK_MS,
  type BgTaskEntry,
  type BgStore,
} from './background'
import { CARD_JSON_SAFE_BYTES, ELEMENTS, serializedCardBytes } from './elements'

const mk = (over: Partial<BgTaskEntry> & Pick<BgTaskEntry, 'id' | 'status'>): BgTaskEntry => ({
  type: 'subagent',
  description: 'd',
  startedAt: 0,
  steps: [],
  ...over,
})

describe('elapsedBucket', () => {
  test('maps live elapsed time to stable labels and exact next boundaries', () => {
    expect(elapsedBucket(-1)).toEqual({ label: '<30s', nextDelayMs: 30_000 })
    expect(elapsedBucket(0)).toEqual({ label: '<30s', nextDelayMs: 30_000 })
    expect(elapsedBucket(29_999)).toEqual({ label: '<30s', nextDelayMs: 1 })
    expect(elapsedBucket(30_000)).toEqual({ label: '<1m', nextDelayMs: 30_000 })
    expect(elapsedBucket(59_999)).toEqual({ label: '<1m', nextDelayMs: 1 })
    expect(elapsedBucket(60_000)).toEqual({ label: '<3m', nextDelayMs: 120_000 })
    expect(elapsedBucket(180_000)).toEqual({ label: '<5m', nextDelayMs: 120_000 })
    expect(elapsedBucket(300_000)).toEqual({ label: '<10m', nextDelayMs: 300_000 })
    expect(elapsedBucket(600_000)).toEqual({ label: '10m+', nextDelayMs: 600_000 })
    expect(elapsedBucket(1_199_999)).toEqual({ label: '10m+', nextDelayMs: 1 })
    expect(elapsedBucket(1_200_000)).toEqual({ label: '20m+', nextDelayMs: 600_000 })
    expect(elapsedBucket(3_600_000)).toEqual({ label: '1h+', nextDelayMs: 600_000 })
    expect(elapsedBucket(4_200_000)).toEqual({ label: '1.1h+', nextDelayMs: 600_000 })
    expect(elapsedBucket(10_800_000)).toEqual({ label: '3h+', nextDelayMs: 600_000 })
  })

  test('normalizes non-finite input instead of producing a zero-delay timer loop', () => {
    expect(elapsedBucket(Number.NaN)).toEqual({ label: '<30s', nextDelayMs: 30_000 })
    expect(elapsedBucket(Number.POSITIVE_INFINITY)).toEqual({ label: '<30s', nextDelayMs: 30_000 })
  })
})

describe('liveElapsed', () => {
  test('bucket mode delegates to elapsedBucket', () => {
    expect(liveElapsed(45_000, 'bucket')).toEqual(elapsedBucket(45_000))
    expect(liveElapsed(45_000)).toEqual(elapsedBucket(45_000))
  })

  test('second mode uses a single duration unit and preserves refresh boundaries', () => {
    expect(liveElapsed(0, 'second')).toEqual({ label: '0s', nextDelayMs: LIVE_ELAPSED_SECOND_FOOTER_TICK_MS })
    expect(liveElapsed(999, 'second')).toEqual({ label: '0s', nextDelayMs: 1000 })
    expect(liveElapsed(1_500, 'second')).toEqual({ label: '1s', nextDelayMs: 1000 })
    expect(liveElapsed(45_000, 'second')).toEqual({ label: '45s', nextDelayMs: 1000 })
    expect(liveElapsed(60_000, 'second')).toEqual({ label: '1m', nextDelayMs: 1000 })
    expect(liveElapsed(90_000, 'second')).toEqual({ label: '1.5m', nextDelayMs: 1000 })
    // 边界:599_999ms 仍每秒刷新,600_000ms(整 10m)切档位。
    expect(liveElapsed(599_999, 'second')).toEqual({ label: '10m', nextDelayMs: 1000 })
    // 超 10m:不再按秒,改 5m 颗粒度档位(10m+ / 15m+ / 20m+…),只在 5m 边界 push。
    expect(liveElapsed(600_000, 'second')).toEqual({ label: '10m+', nextDelayMs: 300_000 })
    expect(liveElapsed(899_999, 'second')).toEqual({ label: '10m+', nextDelayMs: 1 })
    expect(liveElapsed(900_000, 'second')).toEqual({ label: '15m+', nextDelayMs: 300_000 })
    expect(liveElapsed(1_200_000, 'second')).toEqual({ label: '20m+', nextDelayMs: 300_000 })
    expect(liveElapsed(3_600_000, 'second')).toEqual({ label: '1h+', nextDelayMs: 300_000 })
    expect(liveElapsed(4_200_000, 'second')).toEqual({ label: '1.1h+', nextDelayMs: 300_000 })
    expect(liveElapsed(10_800_000, 'second')).toEqual({ label: '3h+', nextDelayMs: 300_000 })
  })
})

describe('applyBgTaskStarted — 白名单直入 active / 前台落 pending', () => {
  test('子代理替换临时任务 ID 时保留模型，原生补报只接纳非空模型名', () => {
    let store = applyBgTaskStarted(emptyBgStore(), {
      task_id: 'tool', tool_use_id: 'tool', task_type: 'subagent', description: '审查', model: ' sonnet ',
    })
    store = applyBgTaskStarted(store, { task_id: 'sdk', tool_use_id: 'tool', description: '审查' })
    expect(store.active).toHaveLength(1)
    expect(store.active[0]).toMatchObject({ id: 'sdk', model: 'sonnet' })
    store = applyBgTaskUpdated(store, { task_id: 'sdk', patch: { model: 'claude-sonnet-4-6' } })
    for (const model of ['  ', undefined, 123 as unknown as string]) {
      store = applyBgTaskUpdated(store, { task_id: 'sdk', patch: { model } })
    }
    expect(store.active[0].model).toBe('claude-sonnet-4-6')
  })

  test('任务从观察池提升时接受模型和任务正文补报', () => {
    const store = applyBgTaskStarted(emptyBgStore(), { task_id: 'u1', description: '审查' })
    const promoted = applyBgTaskUpdated(store, { task_id: 'u1', patch: { model: ' gpt-5\n', prompt: '核对接口', is_backgrounded: true } })
    expect(promoted.active[0].model).toBe('gpt-5')
    expect(promoted.active[0].prompt).toBe('核对接口')
  })

  test('workflow 白名单直入 active 并标 isBackgrounded', () => {
    let s = emptyBgStore()
    s = applyBgTaskStarted(s, { task_id: 'w1', task_type: 'local_workflow', description: '跑 spec', workflow_name: 'spec' }, 1000)
    expect(s.active).toHaveLength(1)
    expect(s.pending).toHaveLength(0)
    expect(s.active[0]).toMatchObject({ id: 'w1', type: 'workflow', status: 'running', startedAt: 1000, workflowName: 'spec', isBackgrounded: true })
  })

  test('monitor 白名单直入 active', () => {
    const s = applyBgTaskStarted(emptyBgStore(), { task_id: 'm1', task_type: 'local_monitor', description: '盯盘' })
    expect(s.active[0].type).toBe('monitor')
    expect(s.active[0].isBackgrounded).toBe(true)
    expect(s.pending).toHaveLength(0)
  })

  test('前台 shell(Bash 命令)进 pending,active 空,不标 isBackgrounded', () => {
    const s = applyBgTaskStarted(emptyBgStore(), { task_id: 'b1', task_type: 'local_bash', description: 'build' })
    expect(s.active).toHaveLength(0)
    expect(s.pending).toHaveLength(1)
    expect(s.pending[0]).toMatchObject({ id: 'b1', type: 'shell', status: 'running' })
    expect(s.pending[0].isBackgrounded).toBeUndefined()
  })

  test('前台子 Agent 直接展示', () => {
    const s = applyBgTaskStarted(emptyBgStore(), { task_id: 'a1', description: '搜索', subagent_type: 'Explore' })
    expect(s.pending).toHaveLength(0)
    expect(s.active[0]).toMatchObject({ id: 'a1', type: 'subagent', subagentType: 'Explore' })
  })

  test('DSH agent 类型直接显示为子 Agent', () => {
    const s = applyBgTaskStarted(emptyBgStore(), { task_id: 'dsh', task_type: 'agent', description: '检查' })
    expect(s.pending).toHaveLength(0)
    expect(s.active[0].type).toBe('subagent')
  })

  test('SDK 后补子 Agent 类型时立即从观察池展示', () => {
    const unknown = applyBgTaskStarted(emptyBgStore(), { task_id: 'child', description: '检查' })
    expect(unknown.pending).toHaveLength(1)
    const known = applyBgTaskStarted(unknown, { task_id: 'child', description: '检查', subagent_type: 'Explore' })
    expect(known.pending).toHaveLength(0)
    expect(known.active[0].type).toBe('subagent')
  })

  test('SDK task id 回填沿用启动工具的状态与步骤，续跑重新计时', () => {
    let s = applyBgTaskStarted(emptyBgStore(), { task_id: 'tool', tool_use_id: 'tool', task_type: 'subagent', description: '检查' }, 100)
    s = applyBgToolUse(s, 'tool', 'read', 'Read', { file_path: '/repo/a.ts' })
    s = applyBgTaskStarted(s, { task_id: 'sdk-task', tool_use_id: 'tool', description: '检查代码' }, 200)
    expect(s.active).toHaveLength(1)
    expect(s.active[0]).toMatchObject({ id: 'sdk-task', type: 'subagent', startedAt: 100 })
    expect(s.active[0].steps).toHaveLength(1)
    s = applyBgTaskSettled(s, { task_id: 'sdk-task', status: 'completed', summary: '已完成' }, 300)
    s = applyBgTaskStarted(s, { task_id: 'sdk-task', tool_use_id: 'tool', task_type: 'subagent', description: '续跑' }, 400)
    expect(s.active[0]).toMatchObject({ startedAt: 400, status: 'running', steps: [] })
    expect(s.active[0].endTime).toBeUndefined()
    expect(s.active[0].summary).toBeUndefined()
  })

  test('local_ 前缀归一化:local_bash→shell / local_agent→subagent / local_workflow→workflow', () => {
    expect(applyBgTaskStarted(emptyBgStore(), { task_id: 'b', task_type: 'local_bash', description: 'x' }).pending[0].type).toBe('shell')
    expect(applyBgTaskStarted(emptyBgStore(), { task_id: 'a', task_type: 'local_agent', description: 'x' }).active[0].type).toBe('subagent')
    expect(applyBgTaskStarted(emptyBgStore(), { task_id: 'w', task_type: 'local_workflow', description: 'x' }).active[0].type).toBe('workflow')
  })

  test('重复 task_id 不堆叠,补全字段但留在原池 + 保留 status/startedAt', () => {
    // pending 里的前台 task 再次收到 started:补全字段,不提升
    const s0: BgStore = {
      active: [],
      pending: [mk({ id: 't1', type: 'unknown', description: '旧', status: 'running', startedAt: 1000, usage: { total_tokens: 100, tool_uses: 2, duration_ms: 1000 } })],
    }
    const s = applyBgTaskStarted(s0, { task_id: 't1', task_type: 'shell', description: '新描述' }, 9999)
    expect(s.pending).toHaveLength(1)
    expect(s.active).toHaveLength(0)
    expect(s.pending[0].description).toBe('新描述')
    expect(s.pending[0].type).toBe('shell')
    expect(s.pending[0].startedAt).toBe(1000)  // 不被覆盖
    expect(s.pending[0].usage?.total_tokens).toBe(100)
  })
})

describe('applyBgTaskProgress — active/pending 双池刷新', () => {
  test('刷 active 里的 task', () => {
    const s0: BgStore = { active: [mk({ id: 't1', status: 'running', subagentType: 'Explore' })], pending: [] }
    const s = applyBgTaskProgress(s0, { task_id: 't1', usage: { total_tokens: 500, tool_uses: 3, duration_ms: 2000 }, last_tool_name: 'Grep', summary: '命中 3 处' })
    expect(s.active[0].usage?.total_tokens).toBe(500)
    expect(s.active[0].lastToolName).toBe('Grep')
    expect(s.active[0].summary).toBe('命中 3 处')
  })

  test('刷 pending 里的前台 task(提升前攒数据)', () => {
    const s0: BgStore = { active: [], pending: [mk({ id: 't1', status: 'running' })] }
    const s = applyBgTaskProgress(s0, { task_id: 't1', summary: '跑着' })
    expect(s.pending[0].summary).toBe('跑着')
  })

  test('pending → running 状态提升', () => {
    const s0: BgStore = { active: [], pending: [mk({ id: 't1', status: 'pending' })] }
    const s = applyBgTaskProgress(s0, { task_id: 't1' })
    expect(s.pending[0].status).toBe('running')
  })

  test('未知 task_id no-op', () => {
    const s: BgStore = { active: [mk({ id: 't1', status: 'running' })], pending: [] }
    expect(applyBgTaskProgress(s, { task_id: 'tX' })).toBe(s)
  })

  test('进度刷新不改写行标题(最后一步不能顶掉任务说明)', () => {
    let s = applyBgTaskStarted(emptyBgStore(), { task_id: 't1', task_type: 'subagent', description: '检查登录流程' }, 1000)
    s = applyBgTaskProgress(s, { task_id: 't1', description: 'Bash sleep 240', summary: '正在执行 sleep' })
    expect(s.active[0].title).toBe('检查登录流程')
    expect(s.active[0].description).toBe('Bash sleep 240')
    expect(s.active[0].summary).toBe('正在执行 sleep')
    expect(backgroundTaskSummary(s.active[0])).toContain('检查登录流程')
    expect(backgroundTaskSummary(s.active[0])).not.toContain('Bash sleep 240')
  })
})

describe('applyBgTaskUpdated — is_backgrounded 提升 + 原池 patch', () => {
  test('is_backgrounded:true 把 pending 前台 task 提升到 active,带 steps', () => {
    const s0: BgStore = {
      active: [],
      pending: [mk({ id: 't1', type: 'shell', toolUseId: 'p', description: 'build', status: 'running', steps: [{ toolUseId: 'tu', tool: 'Bash', brief: 'old' }] })],
    }
    const s = applyBgTaskUpdated(s0, { task_id: 't1', patch: { is_backgrounded: true } })
    expect(s.pending).toHaveLength(0)
    expect(s.active).toHaveLength(1)
    expect(s.active[0].isBackgrounded).toBe(true)
    expect(s.active[0].steps).toHaveLength(1)  // steps 带过来
  })

  test('已在 active 的 task 收 is_backgrounded:true 不重复添加(原地标记)', () => {
    const s0: BgStore = { active: [mk({ id: 't1', status: 'running' })], pending: [] }
    const s = applyBgTaskUpdated(s0, { task_id: 't1', patch: { is_backgrounded: true, status: 'paused', error: 'oom' } })
    expect(s.active).toHaveLength(1)
    expect(s.active[0].isBackgrounded).toBe(true)
    expect(s.active[0].status).toBe('paused')
    expect(s.active[0].error).toBe('oom')
  })

  test('pending 里的非提升 patch(改 status)不提升', () => {
    const s0: BgStore = { active: [], pending: [mk({ id: 't1', status: 'running' })] }
    const s = applyBgTaskUpdated(s0, { task_id: 't1', patch: { status: 'paused' } })
    expect(s.pending).toHaveLength(1)
    expect(s.active).toHaveLength(0)
    expect(s.pending[0].status).toBe('paused')
  })

  test('未知 task_id no-op(不凭空造)', () => {
    const s: BgStore = { active: [], pending: [] }
    expect(applyBgTaskUpdated(s, { task_id: 'tX', patch: { is_backgrounded: true } })).toBe(s)
  })

  test('late patch 不能把任务标题改成操作步骤', () => {
    let s = applyBgTaskStarted(emptyBgStore(), { task_id: 't1', task_type: 'subagent', description: '检查登录流程' }, 1000)
    s = applyBgTaskUpdated(s, { task_id: 't1', patch: { description: 'Bash sleep 240' } })
    expect(s.active[0].description).toBe('Bash sleep 240')
    expect(backgroundTaskSummary(s.active[0])).toContain('检查登录流程')
  })
})

describe('applyBgTaskSettled — 前台丢弃 / active 结算墓碑', () => {
  test('pending 前台 task 结算 → 直接丢,不进 active', () => {
    const s0: BgStore = { active: [], pending: [mk({ id: 't1', status: 'running', startedAt: 1000 })] }
    const s = applyBgTaskSettled(s0, { task_id: 't1', status: 'completed' }, 8000)
    expect(s.active).toHaveLength(0)
    expect(s.pending).toHaveLength(0)
  })

  test('active 后台 task 结算 → 墓碑 + endTime', () => {
    const s0: BgStore = { active: [mk({ id: 't1', status: 'running', startedAt: 1000 })], pending: [] }
    const s = applyBgTaskSettled(s0, { task_id: 't1', status: 'completed', usage: { total_tokens: 1, tool_uses: 1, duration_ms: 7000 } }, 8000)
    expect(s.active[0]).toMatchObject({ status: 'completed', endTime: 8000 })
    expect(s.active[0].usage?.duration_ms).toBe(7000)
  })

  test('failed/stopped → failed/killed', () => {
    const s0: BgStore = {
      active: [
        mk({ id: 't1', status: 'running', startedAt: 1000 }),
        mk({ id: 't2', status: 'running', startedAt: 1000 }),
      ],
      pending: [],
    }
    let s = applyBgTaskSettled(s0, { task_id: 't1', status: 'failed' }, 8000)
    s = applyBgTaskSettled(s, { task_id: 't2', status: 'stopped' }, 8000)
    expect(s.active.map(t => t.status)).toEqual(['failed', 'killed'])
  })

  test('未知 task 终态 no-op(不补建墓碑,避免冒充后台任务)', () => {
    const s: BgStore = { active: [], pending: [] }
    expect(applyBgTaskSettled(s, { task_id: 'tZ', status: 'completed', summary: 'done' }, 8000)).toBe(s)
  })
})

describe('applyBgToolUse / applyBgToolResult — 双池 steps 累积', () => {
  test('parentToolUseId 匹配的 task 追加 step;主线程(null)/不匹配跳过', () => {
    let s: BgStore = { active: [mk({ id: 't1', toolUseId: 'parent_1', status: 'running' })], pending: [] }
    s = applyBgToolUse(s, 'parent_1', 'tu_1', 'Grep', { pattern: 'auth', path: 'src' })
    expect(s.active[0].steps).toHaveLength(1)
    expect(s.active[0].steps[0]).toMatchObject({ toolUseId: 'tu_1', tool: 'Grep' })
    expect(s.active[0].steps[0].brief).toContain('auth')
    // 主线程工具(null)跳过
    expect(applyBgToolUse(s, null, 'tu_2', 'Bash', { command: 'ls' })).toBe(s)
    // 不匹配的 parent 跳过
    expect(applyBgToolUse(s, 'other_parent', 'tu_3', 'Read', { file_path: '/x' })).toBe(s)
  })

  test('pending 里的前台子 agent 也累积 steps(提升前攒过程)', () => {
    let s: BgStore = { active: [], pending: [mk({ id: 't1', toolUseId: 'p', status: 'running' })] }
    s = applyBgToolUse(s, 'p', 'tu_1', 'Grep', { pattern: 'auth', path: 'src' })
    expect(s.pending[0].steps).toHaveLength(1)
  })

  test('tool_result 按 tool_use_id 回填结果到对应 step(双池)', () => {
    let s: BgStore = { active: [], pending: [mk({ id: 't1', toolUseId: 'p', status: 'running' })] }
    s = applyBgToolUse(s, 'p', 'tu_1', 'Grep', { pattern: 'auth', path: 'src' })
    s = applyBgToolResult(s, 'p', 'tu_1', '命中 3 处', false)
    expect(s.pending[0].steps[0].brief).toBe('Grep "auth" in src → 命中 3 处')
  })

  test('Bash step 的 brief 走 shell-command 解析:PowerShell 包装显示 desc 说明', () => {
    // Windows 子 agent 的命令被包进 powershell.exe -Command '...',steps 里
    // 应显示中文说明,不显示 powershell.exe 路径 / # desc 注释。
    let s: BgStore = { active: [mk({ id: 't1', toolUseId: 'p', status: 'running' })], pending: [] }
    s = applyBgToolUse(s, 'p', 'tu', 'Bash', {
      command: `'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' -Command '# desc: 查看 xyq 项目模板状态\nGet-ChildItem "C:\\xyq" -Recurse'`,
    })
    expect(s.active[0].steps[0].brief).toBe('Bash 查看 xyq 项目模板状态')
    expect(s.active[0].steps[0].brief).not.toContain('powershell')
    expect(s.active[0].steps[0].brief).not.toContain('# desc')
  })

  test('tool_result 错误加 ❌', () => {
    let s: BgStore = { active: [mk({ id: 't1', toolUseId: 'p', status: 'running' })], pending: [] }
    s = applyBgToolUse(s, 'p', 'tu', 'Bash', { command: 'npm test' })
    s = applyBgToolResult(s, 'p', 'tu', 'tests failed', true)
    expect(s.active[0].steps[0].brief).toContain('❌')
    expect(s.active[0].steps[0].brief).toContain('tests failed')
  })

  test('Read 在步骤入库前过滤成功和失败结果，保留路径、范围与状态', () => {
    const secret = 'PRIVATE_FILE_SENTINEL'
    for (const pool of ['active', 'pending'] as const) {
      let store: BgStore = { active: [], pending: [] }
      store[pool] = [mk({ id: 'reader', toolUseId: 'parent', status: 'running' })]
      const samples = [
        { tool: 'Read', input: { file_path: 'a.ts', offset: 0, limit: 10 }, content: 'a'.repeat(100) + secret },
        { tool: 'Read', input: { path: 'b.pdf', pages: '3-7' }, content: [{ type: 'text', text: secret }] },
        { tool: 'mcp__filesystem__read_file', input: { path: 'c.txt' }, content: { text: secret } },
      ]
      for (const { tool, input, content } of samples) {
        for (const failed of [false, true]) {
          const id = String(store[pool][0].steps.length)
          store = applyBgToolUse(store, 'parent', id, tool, { ...input, extra: secret })
          store = applyBgToolResult(store, 'parent', id, content, failed)
          expect(store[pool][0].steps.at(-1)?.brief).toEndWith(failed ? '→ ❌ 读取失败' : '→ 已读取')
        }
      }
      const reader = store[pool][0]
      expect(reader.steps[0].brief).toBe('Read a.ts · offset 0 · limit 10 → 已读取')
      expect(reader.steps[3].brief).toBe('Read b.pdf · pages 3-7 → ❌ 读取失败')
      expect(JSON.stringify(reader)).not.toContain(secret)
      expect(JSON.stringify(backgroundTaskDetailCard(reader, 30_000, 'opaque'))).not.toContain(secret)
    }
  })

  test('DSH 结构化工具结果可在后台和观察池中显示，保留错误信息', () => {
    for (const pool of ['active', 'pending'] as const) {
      let s: BgStore = { active: [], pending: [] }
      s[pool] = [mk({ id: 'dsh-child', toolUseId: 'parent', status: 'running' })]
      s = applyBgToolUse(s, 'parent', 'bash', 'Bash', { command: 'echo child' })
      s = applyBgToolResult(s, 'parent', 'bash', [
        { type: 'text', text: 'started background job bash-1' },
        { type: 'text', text: 'second line' },
      ], false)
      expect(s[pool][0].steps[0].brief).toContain('started background job bash-1 second line')
      s = applyBgToolUse(s, 'parent', 'failed', 'Bash', { command: 'false' })
      s = applyBgToolResult(s, 'parent', 'failed', [{ type: 'text', text: 'command failed' }], true)
      expect(s[pool][0].steps[1].brief).toContain('❌ command failed')
    }
  })

  test('steps 只保留最近 12 步，长输入仍有摘要和结果', () => {
    let s: BgStore = { active: [mk({ id: 't1', toolUseId: 'p', status: 'running' })], pending: [] }
    for (let i = 0; i < 50; i++) {
      s = applyBgToolUse(s, 'p', `tu_${i}`, 'Read', { file_path: `/very/long/path/to/file/number/${i}/source.ts` })
    }
    expect(s.active[0].steps).toHaveLength(12)
    expect(s.active[0].steps[0].brief).toContain('number/38')
    expect(s.active[0].steps.at(-1)!.brief).toContain('number/49')
    s = applyBgToolUse(s, 'p', 'long', 'Read', { file_path: '🍎'.repeat(1_000) })
    s = applyBgToolResult(s, 'p', 'long', '完成', false)
    expect(s.active[0].steps.at(-1)!.brief).toContain('… → 已读取')
    expect(JSON.stringify(s.active[0].steps)).not.toContain('\\ud83c')
  })

  test('子 Agent 前后台切换保留同一项及工具步骤', () => {
    let s = emptyBgStore()
    s = applyBgTaskStarted(s, { task_id: 'a1', task_type: 'local_agent', description: '搜索', subagent_type: 'Explore', tool_use_id: 'p' })
    s = applyBgToolUse(s, 'p', 'tu_1', 'Grep', { pattern: 'auth', path: 'src' })
    s = applyBgToolResult(s, 'p', 'tu_1', '命中', false)
    expect(s.active).toHaveLength(1)
    expect(s.active[0].steps).toHaveLength(1)
    // 后台化 → 提升,steps 带到 active
    s = applyBgTaskUpdated(s, { task_id: 'a1', patch: { is_backgrounded: true } })
    expect(s.active).toHaveLength(1)
    expect(s.active[0].steps).toHaveLength(1)
    expect(s.pending).toHaveLength(0)
  })
})

describe('端到端:前台命令全程不进 active(治「随便跑个命令就冒一项」)', () => {
  test('前台 Bash:started→pending,settled→丢,active 全程空,不建卡', () => {
    let s = emptyBgStore()
    s = applyBgTaskStarted(s, { task_id: 'b1', task_type: 'local_bash', description: 'echo hi' })
    expect(hasActiveBgTask(s.active)).toBe(false)  // active 空,不该建卡
    s = applyBgTaskSettled(s, { task_id: 'b1', status: 'completed' })
    expect(s.active).toHaveLength(0)
    expect(s.pending).toHaveLength(0)
    expect(hasActiveBgTask(s.active)).toBe(false)
  })

  test('前台命令被 Ctrl+B 后台化 → 入卡 → 结算墓碑', () => {
    let s = emptyBgStore()
    s = applyBgTaskStarted(s, { task_id: 'b2', task_type: 'local_bash', description: '长跑构建' })
    expect(hasActiveBgTask(s.active)).toBe(false)
    s = applyBgTaskUpdated(s, { task_id: 'b2', patch: { is_backgrounded: true } })
    expect(hasActiveBgTask(s.active)).toBe(true)  // 后台化后该建卡
    s = applyBgTaskSettled(s, { task_id: 'b2', status: 'completed' })
    expect(s.active[0].status).toBe('completed')
    expect(hasActiveBgTask(s.active)).toBe(false)  // 终态,不再活跃
  })

  test('workflow 天生后台:started 即入 active', () => {
    const s = applyBgTaskStarted(emptyBgStore(), { task_id: 'w1', task_type: 'local_workflow', description: 'spec', workflow_name: 'spec' })
    expect(hasActiveBgTask(s.active)).toBe(true)
  })
})

describe('isBgTerminal / hasActiveBgTask', () => {
  test('终态判定', () => {
    expect(isBgTerminal(mk({ id: 'x', status: 'completed' }))).toBe(true)
    expect(isBgTerminal(mk({ id: 'x', status: 'failed' }))).toBe(true)
    expect(isBgTerminal(mk({ id: 'x', status: 'killed' }))).toBe(true)
    expect(isBgTerminal(mk({ id: 'x', status: 'running' }))).toBe(false)
    expect(isBgTerminal(mk({ id: 'x', status: 'paused' }))).toBe(false)
  })
  test('hasActiveBgTask', () => {
    expect(hasActiveBgTask([mk({ id: 'a', status: 'completed' }), mk({ id: 'b', status: 'failed' })])).toBe(false)
    expect(hasActiveBgTask([mk({ id: 'a', status: 'completed' }), mk({ id: 'b', status: 'running' })])).toBe(true)
    expect(hasActiveBgTask([])).toBe(false)
  })
})

describe('isAwaitedBgTask — 用户还在等的后台工作', () => {
  test('已结束、已暂停、常驻任务与监控没有人在等，其余都算', () => {
    const running = (over: Partial<BgTaskEntry> = {}) => mk({ id: 'x', status: 'running', ...over })
    for (const status of ['completed', 'failed', 'killed', 'paused'] as const) {
      expect(isAwaitedBgTask(mk({ id: 'x', status }))).toBe(false)
    }
    expect(isAwaitedBgTask(running({ type: 'shell', daemon: true }))).toBe(false)
    expect(isAwaitedBgTask(running({ type: 'monitor' }))).toBe(false)
    for (const task of [running(), running({ waiting: true }), running({ type: 'shell' }), running({ type: 'workflow' })]) {
      expect(isAwaitedBgTask(task)).toBe(true)
    }
  })
})

describe('子 Agent 等待自己的后台工作 — 行保持运行中', () => {
  const store = (over: Partial<BgTaskEntry> = {}): BgStore => ({
    active: [mk({ id: 't1', status: 'running', startedAt: 1000, isBackgrounded: true, ...over })],
    pending: [],
  })

  test('转入等待：不是终态，之前记下的结束时刻作废，标题写明在等', () => {
    const s = applyBgTaskUpdated(store({ status: 'completed', endTime: 5000 }), {
      task_id: 't1', patch: { status: 'running', waiting: true, is_backgrounded: true },
    })
    expect(s.active[0]).toMatchObject({ status: 'running', waiting: true, isBackgrounded: true })
    expect(s.active[0].endTime).toBeUndefined()
    expect(isBgTerminal(s.active[0])).toBe(false)
    expect(backgroundTaskSummary(s.active[0])).toBe('⏳ 🤖等待自己的后台任务 · d')
  })

  test('前台子 Agent 转入等待时提升进任务卡', () => {
    const s = applyBgTaskUpdated(
      { active: [], pending: [mk({ id: 't1', status: 'running', startedAt: 1000 })] },
      { task_id: 't1', patch: { waiting: true, is_backgrounded: true } },
    )
    expect(s.pending).toHaveLength(0)
    expect(s.active[0]).toMatchObject({ status: 'running', waiting: true, isBackgrounded: true })
  })

  test('同一任务再次开始运行：等待结束，回到正在执行', () => {
    const s = applyBgTaskStarted(store({ waiting: true }), { task_id: 't1', task_type: 'local_agent', description: 'd', is_backgrounded: true }, 9000)
    expect(s.active).toHaveLength(1)
    expect(s.active[0].status).toBe('running')
    expect(s.active[0].waiting).toBeUndefined()
    expect(backgroundTaskSummary(s.active[0])).toBe('⏳ 🤖正在执行 · d')
  })

  test('结算或只收到终态 patch：等待结束', () => {
    const settled = applyBgTaskSettled(store({ waiting: true }), { task_id: 't1', status: 'completed', summary: '报告' }, 9000)
    expect(settled.active[0]).toMatchObject({ status: 'completed', endTime: 9000, summary: '报告' })
    expect(settled.active[0].waiting).toBeUndefined()
    const killed = applyBgTaskUpdated(store({ waiting: true }), { task_id: 't1', patch: { status: 'killed', end_time: 9000 } })
    expect(killed.active[0]).toMatchObject({ status: 'killed', endTime: 9000 })
    expect(killed.active[0].waiting).toBeUndefined()
    expect(backgroundTaskSummary(killed.active[0])).toBe('🛑 🤖已终止 · d')
  })

  test('与等待无关的 patch 不改等待状态', () => {
    const s = applyBgTaskUpdated(store({ waiting: true }), { task_id: 't1', patch: { description: '新说明' } })
    expect(s.active[0].waiting).toBe(true)
    expect(s.active[0].status).toBe('running')
  })
})

function metadata(card: ReturnType<typeof backgroundTaskDetailCard>) {
  return card.body.elements[0].columns[0].elements[0].content
}

describe('主卡末尾的后台任务', () => {
  const button = (detailId: string, content = '详情') => ({
    tag: 'button', text: { tag: 'plain_text', content },
    behaviors: [{ type: 'callback', value: { kind: 'background_detail', detail_id: detailId } }],
  })

  function counts(background: number[], children: number[]): string {
    const group = (values: number[]) => ['blue', 'green', 'red']
      .map((color, i) => `<font color='${color}'>${values[i]}</font>`).join(' ')
    return `⏳ 后台线程 ${group(background)}　🤖 子代理 ${group(children)}`
  }

  test('折叠栏只标两类名称和各自的三个数字，状态、用时和模型档位置于任务名下方', () => {
    const child = mk({
      id: '01a01228-ebc1-7593-95b3-3175513ed9a4', status: 'running', title: '审查\n登录',
      model: 'claude-opus-5-5', effort: 'high', description: '最新进展', summary: '详细信息', prompt: '任务输入',
    })
    const process = mk({ id: 'shell', type: 'shell', status: 'failed', description: '构建', endTime: 7_000, error: '命令错误' })
    const panel = backgroundTasksPanel([{ task: child, detailId: 'a' }, { task: process, detailId: 'b' }], 45_990)
    expect(panel.tag).toBe('collapsible_panel')
    expect(panel.expanded).toBe(false)
    expect(panel.element_id).toBe(ELEMENTS.backgroundTasks)
    expect(panel.element_id).toMatch(/^[a-zA-Z][a-zA-Z0-9_]{0,19}$/)
    expect(panel.header.title).toEqual({
      tag: 'markdown',
      content: counts([0, 0, 1], [1, 0, 0]),
    })
    expect(panel.header.background_color).toBe('grey-50')
    expect(panel.border).toEqual({ color: 'grey-100', corner_radius: '8px' })
    expect(panel.elements).toHaveLength(2)
    for (const [i, [title, metadata, id]] of [
      ['⏳  构建', "<text_tag color='red'>失败</text_tag> <font color='grey'>7s · 后台命令</font>", 'b'],
      ['🤖  审查 登录', "<text_tag color='blue'>执行中</text_tag> <font color='grey'>45s · Opus 5.5/high</font>", 'a'],
    ].entries()) {
      expect(panel.elements[i]).toMatchObject({
        tag: 'column_set', columns: [
          { elements: [
            { tag: 'div', text: { tag: 'plain_text', lines: 2, content: title } },
            { tag: 'markdown', content: metadata, text_size: 'notation' },
          ] },
          { vertical_align: 'center', elements: [{ ...button(id), size: 'small' }] },
        ],
      })
    }
    for (const hidden of [child.id, '最新进展', '详细信息', '任务输入', '命令错误']) {
      expect(JSON.stringify(panel)).not.toContain(hidden)
    }
  })

  test('超长脚本、任务输入、输出和工具步骤不改变折叠栏的任何出站字节', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      task: mk({ id: String(i), type: i % 2 ? 'shell' : 'subagent', status: 'running', title: '检查登录接口的异常处理' }),
      detailId: String(i).padStart(32, '0'),
    }))
    const original = backgroundTaskPage(rows, 42_000)
    const text = '详情正文'.repeat(40_000)
    const full = rows.map(({ task, detailId }) => ({
      task: { ...task, command: text, prompt: text, reply: text, description: text, summary: text, error: text,
        steps: [{ tool: 'Bash', toolUseId: 'tool', brief: text, command: text }] },
      detailId,
    }))
    expect(backgroundTaskPage(full, 42_000)).toEqual(original)
  })

  test('保留零计数，模型回填前只写类型，终态优先取后端用时', () => {
    const task = mk({ id: 'a', status: 'completed', endTime: 4_000, usage: { total_tokens: 100, tool_uses: 2, duration_ms: 2_500 } })
    const panel = backgroundTasksPanel([{ task, detailId: 'opaque' }], 100_000)
    expect(panel.header.title.content).toBe(counts([0, 0, 0], [0, 1, 0]))
    expect(JSON.stringify(panel.elements)).toContain('2.5s · 子 Agent')
    expect(JSON.stringify(panel.elements)).not.toContain('tokens')
    expect(metadata(backgroundTaskDetailCard(task, 100_000))).toContain('工具 2 次 · 100 tokens')
  })

  test('长标题和长模型名保留完整字符，省略后仍有时长，详情保留原始模型名', () => {
    const model = 'a'.repeat(17) + '🍎b'
    const task = mk({ id: 'a', status: 'running', description: 'a'.repeat(38) + '🍎b', model })
    const panel = backgroundTasksPanel([{ task, detailId: 'opaque' }], 90_000)
    const data = JSON.stringify(panel)
    expect(data).toContain('1.5m · ' + 'a'.repeat(17) + '…')
    expect(data).not.toContain('\\ud83c')
    expect(metadata(backgroundTaskDetailCard(task, 90_000))).toContain(model)
  })

  test('长任务名可使用第二行，推理档位不随模型名截短，详情保留原名', () => {
    const title = '核对续接前后模型变化与实际推理强度，检查后台面板、任务详情和已完成记录在手机上的布局'
    const model = 'a-very-long-model-name'
    const task = mk({ id: 'a', status: 'running', title, model, effort: 'xhigh' })
    const panel = backgroundTasksPanel([{ task, detailId: 'a' }], 15_000)
    const row = panel.elements[0] as any
    expect(row.columns[0].elements[0].text).toMatchObject({ lines: 2, content: `🤖  ${title}` })
    expect(row.columns[0].elements[1].content).toContain('…/xhigh')
    const detail = metadata(backgroundTaskDetailCard(task, 15_000))
    expect(detail).toContain(`模型 ${model}`)
    expect(detail).toContain('推理强度 xhigh')
    expect(JSON.stringify(backgroundTasksPanel([{ task: { ...task, effort: undefined }, detailId: 'a' }], 0)))
      .not.toContain('MISS')
  })

  test('子代理档位可迟到更正，空值不覆盖，同一 ID 开新任务时不能沿用上一任务的档位', () => {
    const start = { task_id: 'child', task_type: 'local_agent', description: '检查' }
    let store = applyBgTaskStarted(emptyBgStore(), { ...start, effort: ' high ' })
    store = applyBgTaskStarted(store, { ...start, model: 'm' })
    expect(store.active[0].effort).toBe('high')
    store = applyBgTaskUpdated(store, { task_id: 'child', patch: { effort: 'low' } })
    for (const effort of [' ', undefined, 123 as unknown as string]) {
      store = applyBgTaskUpdated(store, { task_id: 'child', patch: { effort } })
    }
    expect(store.active[0].effort).toBe('low')
    store = applyBgTaskSettled(store, { task_id: 'child', status: 'completed' })
    expect(applyBgTaskStarted(store, start).active[0].effort).toBeUndefined()
  })

  test('大列表的长标题、状态和不可信模型名称保留布局及卡片余量', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      task: mk({ id: String(i), status: 'running', description: '核实登录状态'.repeat(12),
        waiting: i === 0, model: i ? 'gpt-6-luna' : '<at id=all>**x**' }),
      detailId: 'a'.repeat(32),
    }))
    const panel = backgroundTasksPanel(rows, 91_000)
    const json = JSON.stringify(panel)
    expect(json).toContain("color='blue'>执行中</text_tag>")
    expect(json).not.toContain('<at id=all>')
    expect(json).not.toContain('**x**')
    expect(json).toContain('…')
    expect(serializedCardBytes(panel)).toBeLessThan(13_000)
  })

  test('等待和待执行归蓝，已中断归红，已完成归绿', () => {
    const rows = [
      mk({ id: 'a', status: 'running', waiting: true }),
      mk({ id: 'b', status: 'paused' }),
      mk({ id: 'c', status: 'pending' }),
      mk({ id: 'd', status: 'completed', waiting: true }),
    ].map(task => ({ task, detailId: task.id }))
    const panel = backgroundTasksPanel(rows, 0)
    expect(panel.header.title.content).toBe(counts([0, 0, 0], [2, 1, 1]))
    for (const [i, text] of ['执行中', '执行中', '已中断', '已完成'].entries()) {
      expect(JSON.stringify(panel.elements[i])).toContain(`>${text}</text_tag>`)
    }
    expect(backgroundTasksPanel([rows[1]], 0).header.title.content).toBe(counts([0, 0, 0], [0, 0, 1]))
  })

  test('按整份列表统计，超过容量时优先显示失败和等待，同组保持原顺序', () => {
    const rows = [
      ...Array.from({ length: 12 }, (_, i) => mk({ id: String(i), status: 'completed' })),
      mk({ id: 'run', status: 'running', type: 'shell' }),
      mk({ id: 'wait', status: 'running', waiting: true }),
      mk({ id: 'stop', status: 'killed', type: 'shell' }),
      mk({ id: 'fail', status: 'failed', type: 'shell' }),
    ].map(task => ({ task, detailId: task.id }))
    const { panel, remaining, preview } = backgroundTaskPage(rows, 0, { detailId: 'more', limit: 3 })
    expect(panel.header.title.content).toBe(counts([1, 0, 2], [1, 12, 0]))
    expect(preview).toBe('🤖1·⏳1 ❌2')
    expect(panel.elements).toHaveLength(4)
    for (const [i, id] of ['fail', 'wait', 'run'].entries()) {
      expect(JSON.stringify(panel.elements[i])).toContain(`"detail_id":"${id}"`)
    }
    expect(panel.elements[3]).toEqual({ ...button('more', '查看其余 13 项'), type: 'primary_text', size: 'tiny' })
    expect(remaining).toEqual(['stop', ...Array.from({ length: 12 }, (_, i) => String(i))])
    expect(rows[0].detailId).toBe('0')
  })

  test('旧卡在各类蓝色数字前标明转交，绿色和红色计数及原有详情不变', () => {
    const stopped = { task: mk({ id: 'k', status: 'killed' }), detailId: 'k' }
    const failed = { task: mk({ id: 'f', status: 'failed' }), detailId: 'f' }
    expect(backgroundTasksPanel([stopped], 0).header.title.content).toBe(counts([0, 0, 0], [0, 0, 1]))
    const done = { task: mk({ id: 'd', type: 'shell', status: 'completed' }), detailId: 'd' }
    const original = [stopped, failed, done]
    const panel = backgroundTasksPanel(original, 0, { background: 1, subagents: 2 })
    expect(panel.header.title.content).toBe(counts([1, 1, 0], [2, 0, 2]).replaceAll("<font color='blue'>", "↪<font color='blue'>"))
    expect(panel.elements).toEqual(backgroundTasksPanel(original, 0).elements)
    const one = backgroundTasksPanel(original, 0, { background: 4, subagents: 0 })
    expect(one.header.title.content).toBe(counts([4, 1, 0], [0, 0, 2]).replace("<font color='blue'>4", "↪<font color='blue'>4"))
  })

  test('全部转走时灰色栏保留两类运行数字，无折叠列表和任何回调', () => {
    const moved = { background: 3, subagents: 10 }
    const note = backgroundTransferNote(moved)
    expect(note.tag).toBe('column_set')
    expect(note.background_style).toBe('grey-50')
    expect(note.columns[0].elements[0].content).toBe(backgroundTasksPanel([], 0, moved).header.title.content)
    expect(note.columns[0].elements[0].content).toContain("↪<font color='blue'>10</font>")
    expect(JSON.stringify(note)).not.toMatch(/callback|behaviors|detail_id|button|查看其余|详情/)
  })

  test('未知的 SDK 状态仍有详情入口，不计为正在执行或完成', () => {
    const task = mk({ id: 'a', status: 'new-status' as BgTaskEntry['status'] })
    const panel = backgroundTasksPanel([{ task, detailId: 'a' }], 0)
    expect(panel.header.title.content).toBe(counts([0, 0, 0], [0, 0, 1]))
    expect(JSON.stringify(panel.elements)).toContain("<text_tag color='red'>状态未知</text_tag>")
    expect(JSON.stringify(panel.elements)).toContain('"detail_id":"a"')
  })
})

describe('任务详情：独立卡片', () => {
  const detail = (task: BgTaskEntry) => backgroundTaskDetailCard(task, 45_000, 'opaque')

  test('右上角刷新按钮只回传本次运行的不透明标识，不暴露任务参数和原生 ID', () => {
    const task = mk({ id: 'internal', status: 'completed', prompt: '核对数据' })
    const card = detail(task)
    expect(card.body.elements[0].columns[1]).toEqual({
      tag: 'column', width: 'auto', vertical_align: 'top', elements: [{
        tag: 'button', type: 'default', size: 'small',
        text: { tag: 'plain_text', content: '刷新' },
        behaviors: [{ type: 'callback', value: { kind: 'background_detail_refresh', detail_id: 'opaque' } }],
      }],
    })
    expect(JSON.stringify(card)).not.toContain('internal')
    expect(JSON.stringify(backgroundTaskDetailCard(task, 0))).not.toContain('background_detail_refresh')
  })

  test('后台脚本按原样展示，内嵌围栏、缩进和重定向不丢，卡片提及无效', () => {
    const command = '# desc: 生成样例\ncat <<EOF\n  ```html\n  <strong>a & b</strong>\n  ```\nEOF\necho "<at id=all>" > out'
    const task = mk({ id: 'job', type: 'shell', status: 'completed', description: '生成样例', command, summary: '已生成' })
    const content = detail(task).body.elements[1].content
    expect(content).toContain('**执行脚本**\n````\n' + command.replace('<at', '<\u200bat') + '\n````\n\n**结果**\n已生成')
    expect(content).not.toContain('<at id=all>')
    expect(JSON.stringify(backgroundTasksPanel([{ task, detailId: 'opaque' }], 0))).not.toContain('cat <<EOF')
  })

  test('子代理的多行回复、任务结果和实际工具脚本可同时查看，相同回复只显示一次', () => {
    const reply = '已检查回调。\n发现一个遗漏。'
    let store = applyBgTaskStarted(emptyBgStore(), {
      task_id: 'child', tool_use_id: 'p', task_type: 'local_agent', description: '检查登录流程',
      effort: 'medium', prompt: '核对回调。\n详细说明发现的问题。',
    })
    store = applyBgToolUse(store, 'p', 'tu', 'Bash', { command: '# desc: 检查参数\nrg callback src\necho done' })
    store = applyBgToolResult(store, 'p', 'tu', '命中 3 处', false)
    store = applyBgTaskProgress(store, { task_id: 'child', description: '检查跳转地址', summary: '回调已定位' })
    store = applyBgTaskUpdated(store, { task_id: 'child', patch: { reply } })
    const card = detail(store.active[0])
    expect(metadata(card)).toContain('推理强度 medium')
    expect(card.body.elements[1].content).toContain('**进度**\n检查跳转地址\n回调已定位')
    expect(card.body.elements[1].content).toContain('Bash 检查参数 → 命中 3 处\n```\nrg callback src\necho done\n```')
    const final = applyBgTaskSettled(store, { task_id: 'child', status: 'completed', summary: '检查完成' })
    const body = detail(final.active[0]).body.elements[1].content
    expect(body).toContain('**子代理回复**\n' + reply)
    expect(body).toContain('**结果**\n检查完成')
    expect(detail({ ...final.active[0], summary: reply }).body.elements[1].content.match(/已检查回调/g)).toHaveLength(1)
  })

  test('超长脚本、回复、说明、错误和结果同时出现时，各有可读内容且整卡在容量内', () => {
    const long = '🍎 & <x>\n'.repeat(10_000)
    const t = mk({
      id: 'a', status: 'failed', description: '仍有失败项', title: '检查构建', model: '**<at id=all>**',
      prompt: '要求 ' + long, reply: '回复 ' + long, command: 'echo ' + long, error: '错误 ' + long, summary: '总结 ' + long,
      steps: [{ toolUseId: 'last', tool: 'Read', brief: '核对输出' }],
    })
    const card = backgroundTaskDetailCard(t, 0, 'a'.repeat(32))
    const content = card.body.elements[1].content
    expect(serializedCardBytes(card)).toBeLessThanOrEqual(CARD_JSON_SAFE_BYTES)
    expect(metadata(card)).not.toContain('<at id=all>')
    expect(content).toContain('\n```\n\n_脚本过长，已截断。_')
    for (const value of ['要求 🍎', 'echo 🍎', '错误 🍎', '回复 🍎', '总结 🍎', '核对输出']) expect(content).toContain(value)
    expect(JSON.stringify(card)).not.toContain('\\ud83c')
  })

  test('先显示任务，再显示进度，未提供正文时用启动说明，不被后续动作覆盖', () => {
    let store = applyBgTaskStarted(emptyBgStore(), { task_id: 'child', task_type: 'subagent', description: '检查登录流程' })
    store = applyBgTaskProgress(store, { task_id: 'child', description: '读取登录模块', summary: '已找到入口' })
    const body = detail(store.active[0]).body.elements[1].content
    expect(body).toContain('**任务说明**\n检查登录流程')
    expect(body).toContain('**进度**\n读取登录模块\n已找到入口')
    expect(body.indexOf('**任务说明**')).toBeLessThan(body.indexOf('**进度**'))
    expect(body.match(/检查登录流程/g)).toHaveLength(1)
  })

  test('补报任务标题时，旧名称不冒充进度，已经收到的进度也不会丢', () => {
    let store = applyBgTaskStarted(emptyBgStore(), { task_id: 'child', task_type: 'subagent', description: 'worker' })
    store = applyBgTaskUpdated(store, { task_id: 'child', patch: { title: '检查登录流程' } })
    const body = detail(store.active[0]).body.elements[1].content
    expect(body).toContain('**任务说明**\n检查登录流程')
    expect(body).not.toContain('**进度**')
    store = applyBgTaskProgress(store, { task_id: 'child', description: '已找到入口' })
    store = applyBgTaskUpdated(store, { task_id: 'child', patch: { title: '核对回调地址' } })
    expect(detail(store.active[0]).body.elements[1].content).toContain('**进度**\n已找到入口')
  })

  test('迟到的任务正文保留在本次运行，收到空补报仍可查看，复用同一 ID 时不串任务', () => {
    const start = { task_id: 'child', task_type: 'subagent', description: '检查登录流程' }
    let store = applyBgTaskStarted(emptyBgStore(), start)
    store = applyBgTaskUpdated(store, { task_id: 'child', patch: { prompt: '核对回调地址和鉴权参数' } })
    store = applyBgTaskStarted(store, { ...start, prompt: '  ' })
    store = applyBgTaskUpdated(store, { task_id: 'child', patch: { prompt: '' } })
    store = applyBgTaskSettled(store, { task_id: 'child', status: 'completed', summary: '检查通过' })
    const body = detail(store.active[0]).body.elements[1].content
    expect(body).toContain('**任务说明**\n核对回调地址和鉴权参数')
    expect(body).toContain('**结果**\n检查通过')
    expect(body).not.toContain('**进度**')
    store = applyBgTaskStarted(store, { ...start, description: '检查退出流程' })
    const next = detail(store.active[0]).body.elements[1].content
    expect(next).toContain('**任务说明**\n检查退出流程')
    expect(next).not.toContain('核对回调地址和鉴权参数')
  })

  test('长标题保持单行，详情保留错误、结果和最近动作，最新一步在前', () => {
    const panel = detail(mk({
      id: 'long', status: 'failed', description: '很长的说明\n'.repeat(30), error: '读取失败', summary: '部分结果',
      steps: [1, 2, 3, 4].map(i => ({ toolUseId: String(i), tool: 'Read', brief: `检查步骤 ${i}` })),
    }))
    expect(panel.header.title.content).not.toContain('\n')
    expect(panel.header.title.content.length).toBeLessThan(60)
    const body = panel.body.elements[1].content
    expect(body).toContain('读取失败')
    expect(body).toContain('部分结果')
    expect(body).toContain('检查步骤 1')
    expect(body.indexOf('检查步骤 4')).toBeLessThan(body.indexOf('检查步骤 1'))
    expect(body).toContain('检查步骤 4')
  })
  test('结果与失败原因按卡片 JSON 字节截断，详情整卡不超预算', () => {
    const steps = [1, 2, 3].map(i => ({ toolUseId: String(i), tool: 'Bash', brief: `检查步骤 ${i} ${'说明'.repeat(150)}` }))
    for (const summary of [
      `${'中文结论段落，包含“引号”与换行。\n'.repeat(3_000)}结果尾`,
      `${'English result line with "quotes" and <tags> & more.\n'.repeat(3_000)}结果尾`,
    ]) {
      for (const error of [undefined, `失败原因 ${'E'.repeat(30_000)}原因尾`]) {
        const t = mk({ id: 'big', type: 'subagent', status: error ? 'failed' : 'completed', description: '审查', summary, error,
          prompt: '任务说明'.repeat(200), steps })
        const content = detail(t).body.elements[1].content
        expect(serializedCardBytes(detail(t))).toBeLessThanOrEqual(CARD_JSON_SAFE_BYTES)
        expect(content).not.toContain('结果尾')
        expect(content).not.toContain('原因尾')
        expect(content.match(/…\n\n_结果超过卡片安全上限，已截断。_/g)).toHaveLength(error ? 2 : 1)
        // 结果仍用掉大半预算，不是按字数一刀切到很短。
        expect(Buffer.byteLength(content)).toBeGreaterThan(18_000)
        if (error) expect(Math.max(...content.match(/E{100,}/g)!.map(run => run.length))).toBeLessThanOrEqual(6_000)
      }
    }
    // 没超预算的结果完整展示。
    const done = detail(mk({ id: 'small', status: 'completed', summary: `${'完整'.repeat(2_000)}结果尾` })).body.elements[1].content
    expect(done).toContain('结果尾')
    expect(done).not.toContain('已截断')
  })

  test('运行中详情显示模型全名、用时和进度', () => {
    const task = mk({ id: 'child', status: 'running', description: '搜索认证', model: 'claude-opus-5-5-20260901', subagentType: 'Explore', summary: '命中 3 处' })
    const card = detail(task)
    expect(card.schema).toBe('2.0')
    expect(card.header.title.content).toBe('⏳ 🤖正在执行 · 搜索认证')
    expect(card.config.summary.content).toBe(card.header.title.content)
    expect(card.body.elements.map(element => element.tag)).toEqual(['column_set', 'markdown'])
    const body = [metadata(card), card.body.elements[1].content].join('\n')
    expect(body).not.toContain('快照')
    for (const value of ['Explore', '模型 claude-opus-5-5-20260901', '已用 45s', '进度', '命中 3 处']) {
      expect(body).toContain(value)
    }
  })

  test('完成任务在详情显示实际耗时', () => {
    const t = mk({ id: 't1', type: 'shell', description: 'build', status: 'completed', startedAt: 0, usage: { total_tokens: 10, tool_uses: 1, duration_ms: 10_800_000 } })
    const panel = detail(t)
    expect(metadata(panel)).toContain('用时 3h')
  })

  test('失败状态在标题可见，详情保留耗时', () => {
    const t = mk({ id: 't1', status: 'failed', startedAt: 0, usage: { total_tokens: 1, tool_uses: 1, duration_ms: 12000 } })
    const panel = detail(t)
    expect(panel.header.title.content).toContain('失败')
    expect(metadata(panel)).toContain('12s')
  })

  test('运行中摘要可见，不堆砌用量元数据', () => {
    const t = mk({ id: 't1', type: 'subagent', description: 'd', status: 'running', subagentType: 'Explore', usage: { total_tokens: 1200, tool_uses: 8, duration_ms: 1000 }, summary: '命中 3 处' })
    const panel = detail(t)
    const body = panel.body.elements[1]
    expect(body.content).not.toContain('1.2K tok')
    expect(body.content).toContain('命中 3 处')
    expect(body.content).toContain('进度')
  })

  test('详情包含任务说明和最近动作', () => {
    let s: BgStore = { active: [mk({ id: 't1', type: 'subagent', toolUseId: 'p', description: '搜索', status: 'running', subagentType: 'Explore', prompt: '找 auth 代码' })], pending: [] }
    s = applyBgToolUse(s, 'p', 'tu_1', 'Grep', { pattern: 'auth', path: 'src' })
    s = applyBgToolResult(s, 'p', 'tu_1', '命中 3 处', false)
    const panel = detail(s.active[0])
    const body = panel.body.elements[1]
    expect(body.content).toContain('Grep')
    expect(body.content).toContain('命中 3 处')
    expect(body.content).not.toContain('执行过程')
    expect(body.content).toContain('找 auth 代码')
  })

  test('标题用 ⏳ 和 🤖 区分后台进程与子 Agent', () => {
    const processPanel = detail(mk({ id: 'shell', type: 'shell', description: '构建', status: 'failed' }))
    const childPanel = detail(mk({ id: 'child', type: 'subagent', description: '检查', status: 'failed' }))
    expect(processPanel.header.title.content).toContain('❌ ⏳失败')
    expect(childPanel.header.title.content).toContain('❌ 🤖失败')
    // 后台进程的图标就是「进行中」的 ⏳：同一个图标只写一次。
    const runningProcessPanel = detail(mk({ id: 'run', type: 'shell', description: '构建', status: 'running' }))
    expect(runningProcessPanel.header.title.content).toBe('⏳正在执行 · 构建')
    // 详情里的类别同样用图标，具体类型（后台命令）仍写中文。
    expect(metadata(processPanel)).toContain('⏳ · 后台命令')
    expect(metadata(childPanel)).toContain('🤖')
    expect(metadata(childPanel)).not.toContain('子 Agent')
  })

  test('卡片空间足够时多行说明和终态结果都完整展示', () => {
    const panel = detail(mk({
      id: 'long-content', type: 'subagent', description: '检查', status: 'completed',
      prompt: `先检查\n  ${'任务细节 '.repeat(200)}任务末尾标记`,
      summary: `${'完整结果 '.repeat(1000)}结果末尾标记`,
    }))
    const body = panel.body.elements[1].content
    expect(body).toContain('先检查\n  任务细节')
    expect(body).toContain('任务末尾标记')
    expect(body).toContain('结果末尾标记')

    const oversized = detail(mk({
      id: 'oversized-result', type: 'subagent', description: '检查', status: 'completed',
      summary: `${'完整结果 '.repeat(2000)}结果截断标记`,
    }))
    const oversizedBody = oversized.body.elements[1].content
    expect(oversizedBody).toContain('结果超过卡片安全上限，已截断')
    expect(oversizedBody).not.toContain('结果截断标记')
  })
})

describe('promotePendingOnAdvance — 主线程推进判后台', () => {
  test('pending 里的 shell task 在主线程推进时提升到 active,标 isBackgrounded', () => {
    const s0 = applyBgTaskStarted(emptyBgStore(), { task_id: 'b1', task_type: 'local_bash', description: 'codex 出图' })
    expect(s0.active).toHaveLength(0)
    expect(s0.pending).toHaveLength(1)
    const s1 = promotePendingOnAdvance(s0)
    expect(s1.pending).toHaveLength(0)
    expect(s1.active).toHaveLength(1)
    expect(s1.active[0]).toMatchObject({ id: 'b1', isBackgrounded: true, status: 'running' })
  })

  test('空 pending 返回原引用(无推进 no-op)', () => {
    const s = emptyBgStore()
    expect(promotePendingOnAdvance(s)).toBe(s)
  })

  test('多个 pending task 全部提升,active 原有保留', () => {
    let s = applyBgTaskStarted(emptyBgStore(), { task_id: 'b1', task_type: 'local_bash', description: 'a' })
    s = applyBgTaskStarted(s, { task_id: 'b2', task_type: 'local_agent', subagent_type: 'Explore', description: 'b' })
    const r = promotePendingOnAdvance(s)
    expect(r.active).toHaveLength(2)
    expect(r.pending).toHaveLength(0)
    expect(r.active.map(t => t.id).sort()).toEqual(['b1', 'b2'])
    expect(r.active.find(t => t.id === 'b1')?.isBackgrounded).toBe(true)
    expect(r.active.find(t => t.id === 'b2')?.type).toBe('subagent')
  })

  test('前台 task 先结算被从 pending 丢,推进时不会被提', () => {
    // 前台生命周期:started(pending) → settled(从 pending 丢);主线程推进时 pending 已空
    let s = applyBgTaskStarted(emptyBgStore(), { task_id: 'f1', task_type: 'local_bash', description: 'echo' })
    s = applyBgTaskSettled(s, { task_id: 'f1', status: 'completed' })
    expect(s.pending).toHaveLength(0)
    const r = promotePendingOnAdvance(s)
    expect(r.active).toHaveLength(0)
  })

  test('SDK 显式标记 is_backgrounded:false 的并发前台 Bash 在主线程推进时不误提升，除非收到 task_updated 后台化', () => {
    let s = applyBgTaskStarted(emptyBgStore(), {
      task_id: 'fg-1', task_type: 'local_bash', description: 'git status', is_backgrounded: false,
    })
    expect(s.active).toHaveLength(0)
    expect(s.pending[0].explicitForeground).toBe(true)
    // 同一轮并行第 2 个工具触发 onMainThreadAdvance，不能把明确的前台命令误提升入 active
    s = promotePendingOnAdvance(s)
    expect(s.active).toHaveLength(0)
    expect(s.pending).toHaveLength(1)
    // 用户按 Ctrl+B 或 SDK 后台化时仍正常提升
    s = applyBgTaskUpdated(s, { task_id: 'fg-1', patch: { is_backgrounded: true } })
    expect(s.pending).toHaveLength(0)
    expect(s.active[0]).toMatchObject({ id: 'fg-1', isBackgrounded: true })
    expect(s.active[0].explicitForeground).toBeUndefined()
  })

  test('SDK 显式标记 is_backgrounded:true 的后台 Bash 直接入 active，无需等后续主线程推进', () => {
    const s = applyBgTaskStarted(emptyBgStore(), {
      task_id: 'bg-1', task_type: 'local_bash', description: 'long render', is_backgrounded: true,
    })
    expect(s.pending).toHaveLength(0)
    expect(s.active).toHaveLength(1)
    expect(s.active[0]).toMatchObject({ id: 'bg-1', type: 'shell', isBackgrounded: true })
  })

  test('monitor_mcp、monitor_ws、in_process_teammate 归一化到正确任务类型', () => {
    const m1 = applyBgTaskStarted(emptyBgStore(), { task_id: 'm1', task_type: 'monitor_mcp', description: 'mcp watch' })
    expect(m1.active[0]).toMatchObject({ type: 'monitor', daemon: true, isBackgrounded: true })
    const m2 = applyBgTaskStarted(emptyBgStore(), { task_id: 'm2', task_type: 'monitor_ws', description: 'ws watch' })
    expect(m2.active[0]).toMatchObject({ type: 'monitor', daemon: true, isBackgrounded: true })
    const mate = applyBgTaskStarted(emptyBgStore(), { task_id: 'tm1', task_type: 'in_process_teammate', description: 'worker' })
    expect(mate.active[0]).toMatchObject({ type: 'subagent' })
  })
})
