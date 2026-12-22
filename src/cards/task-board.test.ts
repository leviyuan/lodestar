import { describe, expect, test } from 'bun:test'

import {
  TASK_ITEM_VISIBLE_CHARS,
  TASK_LIST_RESET_DELAY_MS,
  TASK_LIST_STALE_TURNS,
  TASK_LIST_VISIBLE_LIMIT,
  TASK_LIVE_VISIBLE_LIMIT,
  advanceTaskListTurn,
  applyTaskTool,
  applyTaskToolToList,
  asTaskToolName,
  bindTaskList,
  compactTaskBoardFallbackElement,
  newTaskListMirror,
  retireCompletedTasks,
  settleTaskList,
  summarizeTaskBoard,
  taskBoardElement,
  taskBoardLiveElement,
  taskListHasIncomplete,
  taskListLine,
  type TaskBoardEntry,
  type TaskListMirror,
} from './task-board'
import { toolCallElement } from './tool'

describe('asTaskToolName', () => {
  test('识别 4 个 Task 工具,其余返回 null', () => {
    expect(asTaskToolName('TaskCreate')).toBe('TaskCreate')
    expect(asTaskToolName('TaskUpdate')).toBe('TaskUpdate')
    expect(asTaskToolName('TaskList')).toBe('TaskList')
    expect(asTaskToolName('TaskGet')).toBe('TaskGet')
    expect(asTaskToolName('TodoWrite')).toBeNull()
    expect(asTaskToolName('Bash')).toBeNull()
    expect(asTaskToolName('Read')).toBeNull()
  })
})

describe('applyTaskTool — 累积语义', () => {
  test('TaskCreate 从 output 抓 id 逐条追加', () => {
    let board: TaskBoardEntry[] = []
    board = applyTaskTool(board, 'TaskCreate', { subject: '读文件' }, JSON.stringify({ task: { id: 'task_1', subject: '读文件' } }))
    board = applyTaskTool(board, 'TaskCreate', { subject: '改代码' }, JSON.stringify({ task: { id: 'task_2', subject: '改代码' } }))
    expect(board).toEqual([
      { id: 'task_1', subject: '读文件', status: 'pending' },
      { id: 'task_2', subject: '改代码', status: 'pending' },
    ])
  })

  test('TaskCreate 重复 id 不堆叠,而是更新', () => {
    let board: TaskBoardEntry[] = [{ id: 'task_1', subject: '旧', status: 'completed' }]
    board = applyTaskTool(board, 'TaskCreate', { subject: '新' }, JSON.stringify({ task: { id: 'task_1', subject: '新' } }))
    expect(board).toHaveLength(1)
    expect(board[0].subject).toBe('新')
    // 已存在的非 deleted status 不被重置回 pending
    expect(board[0].status).toBe('completed')
  })

  test('TaskUpdate 按 taskId 改 status(防御性读 id/task_id)', () => {
    let board: TaskBoardEntry[] = [{ id: 'task_1', subject: '读文件', status: 'pending' }]
    board = applyTaskTool(board, 'TaskUpdate', { taskId: 'task_1', status: 'in_progress' }, 'Updated')
    expect(board[0].status).toBe('in_progress')
    // task_id 别名也能识别
    board = applyTaskTool(board, 'TaskUpdate', { task_id: 'task_1', status: 'completed' }, 'Updated')
    expect(board[0].status).toBe('completed')
  })

  test('TaskUpdate status=deleted 移除该条', () => {
    let board: TaskBoardEntry[] = [
      { id: 'task_1', subject: 'A', status: 'pending' },
      { id: 'task_2', subject: 'B', status: 'pending' },
    ]
    board = applyTaskTool(board, 'TaskUpdate', { taskId: 'task_1', status: 'deleted' }, 'Deleted')
    expect(board).toEqual([{ id: 'task_2', subject: 'B', status: 'pending' }])
  })

  test('TaskUpdate 未知 id 不造假条目(no-op,等 Create/List 校正)', () => {
    // 曾经的 bug:找不到 id 时用 taskId 当 subject 显示成裸 "1/2/3"。
    // 现在 no-op —— TaskCreate 拿到正确 id 后自然对上,或等 TaskList 校正。
    const board = applyTaskTool([], 'TaskUpdate', { taskId: 'task_9', status: 'in_progress' }, 'Updated')
    expect(board).toEqual([])
  })

  test('TaskCreate 纯文本 output 解析 id(实测 Claude Code 流的是文本非 JSON)', () => {
    // 官方文档说 tool_result 是 JSON {task:{id}},但真实流是
    // "Task #N created successfully: <subject>" 纯文本。必须正则解析 #N。
    let board: TaskBoardEntry[] = []
    board = applyTaskTool(board, 'TaskCreate', { subject: '查询模型' }, 'Task #1 created successfully: 查询模型')
    board = applyTaskTool(board, 'TaskCreate', { subject: '调研口碑' }, 'Task #2 created successfully: 调研口碑')
    expect(board).toEqual([
      { id: '1', subject: '查询模型', status: 'pending' },
      { id: '2', subject: '调研口碑', status: 'pending' },
    ])
  })

  test('TaskCreate 文本 id + TaskUpdate taskId 对得上(不再显示裸 1/2/3)', () => {
    let board: TaskBoardEntry[] = []
    board = applyTaskTool(board, 'TaskCreate', { subject: '查询模型' }, 'Task #1 created successfully: 查询模型')
    // TaskUpdate input taskId="1" 必须命中 TaskCreate 解析出的 id="1"
    board = applyTaskTool(board, 'TaskUpdate', { taskId: '1', status: 'in_progress' }, 'Updated task #1 status')
    expect(board).toEqual([{ id: '1', subject: '查询模型', status: 'in_progress' }])
  })

  test('TaskUpdate 无 status 字段(只改 addBlockedBy 等)不动状态', () => {
    let board: TaskBoardEntry[] = [{ id: '1', subject: 'A', status: 'pending' }]
    board = applyTaskTool(board, 'TaskUpdate', { taskId: '1', addBlockedBy: ['2'] }, 'Updated task #1 blockedBy')
    expect(board[0].status).toBe('pending')
  })

  test('TaskList 全量替换(权威快照,校正之前漂移)', () => {
    let board: TaskBoardEntry[] = [{ id: 'old', subject: '过期', status: 'pending' }]
    board = applyTaskTool(board, 'TaskList', {}, JSON.stringify({ tasks: [
      { id: 'task_1', subject: '读文件', status: 'in_progress' },
      { id: 'task_2', subject: '改代码', status: 'pending' },
    ] }))
    expect(board.map(t => t.id)).toEqual(['task_1', 'task_2'])
    expect(board[0].status).toBe('in_progress')
  })

  test('TaskList 合法空数组清空(no-fallbacks:尊重上游明确结果)', () => {
    const board = applyTaskTool(
      [{ id: 'task_1', subject: 'A', status: 'completed' }],
      'TaskList',
      {},
      JSON.stringify({ tasks: [] }),
    )
    expect(board).toEqual([])
  })

  test('TaskList 无 tasks 字段/解析失败 保留旧 board(数据缺失不兜底成空)', () => {
    const prev: TaskBoardEntry[] = [{ id: 'task_1', subject: 'A', status: 'pending' }]
    expect(applyTaskTool(prev, 'TaskList', {}, 'not json')).toEqual(prev)
    expect(applyTaskTool(prev, 'TaskList', {}, null)).toEqual(prev)
    expect(applyTaskTool(prev, 'TaskList', {}, JSON.stringify({ foo: 1 }))).toEqual(prev)
  })

  test('TaskGet 从 output 补全单条(板里已有则合并)', () => {
    let board: TaskBoardEntry[] = [{ id: 'task_1', subject: '读文件', status: 'in_progress' }]
    board = applyTaskTool(board, 'TaskGet', { taskId: 'task_1' }, JSON.stringify({ task: { id: 'task_1', subject: '读文件', description: '详情', activeForm: '正在读文件' } }))
    expect(board[0]).toMatchObject({ id: 'task_1', description: '详情', activeForm: '正在读文件', status: 'in_progress' })
  })

  test('完整 4 步流累积出正确进度', () => {
    let board: TaskBoardEntry[] = []
    board = applyTaskTool(board, 'TaskCreate', { subject: '读文件' }, JSON.stringify({ task: { id: 'task_1', subject: '读文件' } }))
    board = applyTaskTool(board, 'TaskCreate', { subject: '改代码' }, JSON.stringify({ task: { id: 'task_2', subject: '改代码' } }))
    board = applyTaskTool(board, 'TaskUpdate', { taskId: 'task_1', status: 'in_progress' }, 'Updated')
    expect(summarizeTaskBoard(board)).toBe('2 项 · 进行中 1 · 待办 1')
    board = applyTaskTool(board, 'TaskUpdate', { taskId: 'task_1', status: 'completed' }, 'Updated')
    expect(summarizeTaskBoard(board)).toBe('2 项 · 待办 1 · 完成 1')
  })

  test('isError=true 不污染 board', () => {
    const prev: TaskBoardEntry[] = [{ id: 'task_1', subject: 'A', status: 'pending' }]
    // completeTaskTool 在 isError 时不调 applyTaskTool,这里直接验证:
    // 即使调了,TaskList 坏 output 也不会清空(上一测试覆盖)。本测试确认
    // applyTaskTool 本身是无副作用的纯函数(返回新数组,不改入参)。
    const next = applyTaskTool(prev, 'TaskUpdate', { taskId: 'task_1', status: 'completed' }, 'Updated')
    expect(prev[0].status).toBe('pending') // 入参未被改
    expect(next[0].status).toBe('completed')
  })
})

describe('applyTaskTool — SDK tool_use_result(原生 Output)', () => {
  test('TaskCreate 以结构化结果的 id 为准;metadata._internal 的任务不上板', () => {
    let board: TaskBoardEntry[] = []
    board = applyTaskTool(board, 'TaskCreate', { subject: '读文件', activeForm: '正在读文件' }, 'Task #7 created successfully: 读文件',
      { task: { id: '7', subject: '读文件' } })
    expect(board).toEqual([{ id: '7', subject: '读文件', activeForm: '正在读文件', status: 'pending' }])
    expect(applyTaskTool(board, 'TaskCreate', { subject: '内部', metadata: { _internal: true } },
      'Task #8 created successfully: 内部', { task: { id: '8', subject: '内部' } })).toBe(board)
  })

  test('TaskUpdate 结构化 success=false(找不到任务、删除失败)不改板', () => {
    const board: TaskBoardEntry[] = [{ id: '1', subject: 'A', status: 'pending' }]
    expect(applyTaskTool(board, 'TaskUpdate', { taskId: '1', status: 'completed' }, 'Task not found',
      { success: false, taskId: '1', updatedFields: [], error: 'Task not found' })).toBe(board)
    expect(applyTaskTool(board, 'TaskUpdate', { taskId: '1', status: 'deleted' }, 'Failed to delete task',
      { success: false, taskId: '1', updatedFields: [], error: 'Failed to delete task' })).toBe(board)
    expect(applyTaskTool(board, 'TaskUpdate', { taskId: '1', status: 'completed' }, 'Updated task #1 status',
      { success: true, taskId: '1', updatedFields: ['status'], statusChange: { from: 'pending', to: 'completed' } })[0].status)
      .toBe('completed')
  })

  test('TaskList 结构化快照全量替换,沿用板上的 activeForm/description(快照不带这两项)', () => {
    const board: TaskBoardEntry[] = [
      { id: '1', subject: '重构', activeForm: '正在重构', description: '细节', status: 'pending' },
      { id: '9', subject: '已删', status: 'pending' },
    ]
    const next = applyTaskTool(board, 'TaskList', {}, '#1 [in_progress] 重构', { tasks: [
      { id: '1', subject: '重构', status: 'in_progress', blockedBy: [] },
      { id: '2', subject: '新任务', status: 'pending', blockedBy: ['1'] },
    ] })
    expect(next).toEqual([
      { id: '1', subject: '重构', activeForm: '正在重构', description: '细节', status: 'in_progress' },
      { id: '2', subject: '新任务', status: 'pending' },
    ])
  })

  test('TaskList 原生文本("#N [status] subject" 行、No tasks found)在没有结构化结果时同样权威', () => {
    const board: TaskBoardEntry[] = [{ id: '1', subject: '旧', status: 'pending' }]
    expect(applyTaskTool(board, 'TaskList', {},
      '#1 [completed] 读代码\n#2 [in_progress] 改代码 (worker)\n#3 [pending] 补测试 [blocked by #2]')).toEqual([
      { id: '1', subject: '读代码', status: 'completed' },
      { id: '2', subject: '改代码 (worker)', status: 'in_progress' },
      { id: '3', subject: '补测试', status: 'pending' },
    ])
    expect(applyTaskTool(board, 'TaskList', {}, 'No tasks found')).toEqual([])
    // 有一行认不出就整份不认,保留旧板。
    expect(applyTaskTool(board, 'TaskList', {}, '#1 [completed] 读代码\n不是任务行')).toBe(board)
  })

  test('TaskList 不再列出已清空的旧任务;重新打开过、已在板上的旧编号照常更新', () => {
    const board: TaskBoardEntry[] = [{ id: '2', subject: '乙', status: 'in_progress' }]
    const next = applyTaskTool(board, 'TaskList', {}, null, { tasks: [
      { id: '1', subject: '甲', status: 'completed', blockedBy: [] },
      { id: '2', subject: '乙', status: 'completed', blockedBy: [] },
      { id: '3', subject: '丙', status: 'in_progress', blockedBy: [] },
      { id: '4', subject: '丁', status: 'pending', blockedBy: [] },
    ] }, 3)
    expect(next.map(t => `${t.id}:${t.status}`)).toEqual(['2:completed', '3:in_progress', '4:pending'])
  })

  test('TaskGet 结构化 task=null(原生没有这条)从板上移除;文本结果也能补全', () => {
    const board: TaskBoardEntry[] = [
      { id: '1', subject: 'A', status: 'pending' },
      { id: '2', subject: 'B', status: 'pending' },
    ]
    expect(applyTaskTool(board, 'TaskGet', { taskId: '1' }, 'Task not found', { task: null }))
      .toEqual([{ id: '2', subject: 'B', status: 'pending' }])
    expect(applyTaskTool(board, 'TaskGet', { taskId: '2' }, 'Task #2: B 改名\nStatus: in_progress\nDescription: 说明'))
      .toEqual([board[0], { id: '2', subject: 'B 改名', status: 'in_progress' }])
    expect(applyTaskTool([], 'TaskGet', { taskId: '5' }, null, { task: {
      id: '5', subject: '恢复后补齐', description: '说明', status: 'in_progress', blocks: [], blockedBy: [],
    } })).toEqual([{ id: '5', subject: '恢复后补齐', description: '说明', status: 'in_progress' }])
    // 已清空的已完成任务不回到板上。
    expect(applyTaskTool([], 'TaskGet', { taskId: '1' }, null, { task: {
      id: '1', subject: '旧', description: '', status: 'completed', blocks: [], blockedBy: [],
    } }, 3)).toEqual([])
  })
})

describe('任务列表生命周期 — 对齐原生 TasksV2', () => {
  const create = (id: string, subject: string) => ({
    name: 'TaskCreate' as const, input: { subject }, output: `Task #${id} created successfully: ${subject}`,
    structured: { task: { id, subject } }, isError: false,
  })
  const complete = (id: string) => ({
    name: 'TaskUpdate' as const, input: { taskId: id, status: 'completed' }, output: `Updated task #${id} status`,
    structured: { success: true, taskId: id, updatedFields: ['status'], statusChange: { from: 'pending', to: 'completed' } },
    isError: false,
  })

  test('全部完成开始计时;满 5 秒才清空,记下最大编号;之前有新任务就接着用原清单', () => {
    let list: TaskListMirror = newTaskListMirror('s1')
    list = applyTaskToolToList(list, create('1', '甲'), 1_000)
    expect(list.allCompletedSince).toBeNull()
    list = applyTaskToolToList(list, complete('1'), 2_000)
    expect(list.allCompletedSince).toBe(2_000)
    expect(settleTaskList(list, 2_000 + TASK_LIST_RESET_DELAY_MS - 1)).toBe(list)
    // 5 秒内新建:不清空,完成的留在清单里,计时取消。
    const soon = applyTaskToolToList(list, create('2', '乙'), 3_000)
    expect(soon.board.map(t => t.id)).toEqual(['1', '2'])
    expect(soon.allCompletedSince).toBeNull()
    // 满 5 秒后新建:先清空(编号记到 1),新任务另起一份。
    const later = applyTaskToolToList(list, create('2', '乙'), 2_000 + TASK_LIST_RESET_DELAY_MS)
    expect(later.board.map(t => t.id)).toEqual(['2'])
    expect(later.clearedThrough).toBe(1)
    expect(later.listId).toBe('s1')
  })

  test('清空只认数字编号;出错的结果不改板,但到期的清空照做', () => {
    let list: TaskListMirror = { board: [
      { id: '3', subject: 'a', status: 'completed' },
      { id: 'task_x', subject: 'b', status: 'completed' },
    ], listId: 's1', clearedThrough: 1, allCompletedSince: 0, cleared: [] }
    list = applyTaskToolToList(list, { ...create('4', '丙'), isError: true }, TASK_LIST_RESET_DELAY_MS)
    expect(list.board).toEqual([])
    expect(list.clearedThrough).toBe(3)
    expect(list.allCompletedSince).toBeNull()
    expect(list.cleared.map(t => t.id)).toEqual(['3', 'task_x'])
  })

  test('已清空的任务被原生改回未完成(结构化 success)时按原主题放回;文本结果或改成完成不放回', () => {
    let list: TaskListMirror = newTaskListMirror('s1')
    list = applyTaskToolToList(list, create('1', '甲'), 0)
    list = applyTaskToolToList(list, complete('1'), 0)
    list = settleTaskList(list, TASK_LIST_RESET_DELAY_MS)
    expect(list.board).toEqual([])
    const reopen = {
      name: 'TaskUpdate' as const, input: { taskId: '1', status: 'in_progress' }, output: 'Updated task #1 status',
      structured: { success: true, taskId: '1', updatedFields: ['status'], statusChange: { from: 'completed', to: 'in_progress' } },
      isError: false,
    }
    expect(applyTaskToolToList(list, { ...reopen, structured: undefined }, 10_000).board).toEqual([])
    expect(applyTaskToolToList(list, { ...reopen, input: { taskId: '1', status: 'completed' } }, 10_000).board).toEqual([])
    const reopened = applyTaskToolToList(list, reopen, 10_000)
    expect(reopened.board).toEqual([{ id: '1', subject: '甲', status: 'in_progress' }])
    expect(reopened.cleared).toEqual([])
  })

  test('跨 turn 不清空:还有未完成任务时一直留着', () => {
    let list: TaskListMirror = newTaskListMirror('s1')
    list = applyTaskToolToList(list, create('1', '甲'), 0)
    list = applyTaskToolToList(list, create('2', '乙'), 0)
    list = applyTaskToolToList(list, complete('1'), 0)
    expect(settleTaskList(list, 10 * TASK_LIST_RESET_DELAY_MS)).toBe(list)
    expect(taskListHasIncomplete(list.board)).toBe(true)
  })

  test('bindTaskList:同一会话沿用;没认领就认领;换会话(含 fork 出的新会话)取留存或从空开始;留存里残留的已完成项自动归档;会话 id 未知不动', () => {
    const list: TaskListMirror = { ...newTaskListMirror('s1'), board: [{ id: '1', subject: '甲', status: 'pending' }], clearedThrough: 4 }
    const stored: TaskListMirror = { ...newTaskListMirror('s3'), board: [{ id: '7', subject: '留存', status: 'in_progress' }], clearedThrough: 6 }
    const storedWithDone: TaskListMirror = {
      ...newTaskListMirror('s4'),
      board: [
        { id: '1', subject: '旧完成', status: 'completed' },
        { id: '2', subject: '仍在进行', status: 'in_progress' },
      ],
      clearedThrough: 0,
    }
    const load = (id: string) => id === 's3' ? stored : id === 's4' ? storedWithDone : null
    expect(bindTaskList(list, 's1', load)).toBe(list)
    expect(bindTaskList(list, null, load)).toBe(list)
    expect(bindTaskList({ ...list, listId: null }, 's2', load)).toEqual({ ...list, listId: 's2' })
    expect(bindTaskList(list, 's2', load)).toEqual(newTaskListMirror('s2'))
    expect(bindTaskList(list, 's3', load)).toBe(stored)
    // 旧版本或崩溃前留存中残留的已完成项在恢复时立即归档隐藏。
    const hydrated = bindTaskList(newTaskListMirror(), 's4', load)
    expect(hydrated.board).toEqual([{ id: '2', subject: '仍在进行', status: 'in_progress' }])
    expect(hydrated.clearedThrough).toBe(1)
    expect(retireCompletedTasks(stored)).toBe(stored)
    // 空的未认领镜像(daemon 刚重启)同样先看留存。
    expect(bindTaskList(newTaskListMirror(), 's3', load)).toBe(stored)
    expect(bindTaskList(newTaskListMirror(), 's2', load)).toEqual(newTaskListMirror('s2'))
  })

  test('跨轮结算 advanceTaskListTurn:往轮已完成项归档隐藏,未完成项连续未推进满阈值过期清理,推进旧项刷新整板保鲜', () => {
    let list: TaskListMirror = newTaskListMirror('s1')
    list = applyTaskToolToList(list, create('1', '步骤一'), 0)
    list = applyTaskToolToList(list, create('2', '步骤二'), 0)
    list = applyTaskToolToList(list, create('3', '步骤三'), 0)
    list = applyTaskToolToList(list, complete('1'), 100)

    // 第 1 轮收尾:#1(已完成)立即归档隐藏,#2/#3(未完成)计 1 轮。
    list = advanceTaskListTurn(list)
    expect(list.board.map(t => `${t.id}:${t.status}:${t.staleTurns}`)).toEqual([
      '2:pending:1',
      '3:pending:1',
    ])
    expect(list.clearedThrough).toBe(1)

    // 第 2 轮推进了 #2(跨轮任务):整板跨轮待办保鲜计数清零,#3 不会在多步长流程里提前过期。
    list = applyTaskToolToList(list, complete('2'), 200)
    expect(list.board.find(t => t.id === '3')?.staleTurns).toBeUndefined()
    list = advanceTaskListTurn(list)
    expect(list.board).toEqual([{ id: '3', subject: '步骤三', status: 'pending', staleTurns: 1 }])
    expect(list.clearedThrough).toBe(2)

    // 之后只新建/完成无关新任务 #4,不再触碰 #3:#3 继续老化直至满 TASK_LIST_STALE_TURNS 过期。
    for (let turn = 2; turn < TASK_LIST_STALE_TURNS; turn++) {
      const newId = String(turn + 2)
      list = applyTaskToolToList(list, create(newId, `新任务${newId}`), 300)
      list = applyTaskToolToList(list, complete(newId), 350)
      list = advanceTaskListTurn(list)
      expect(list.board).toEqual([{ id: '3', subject: '步骤三', status: 'pending', staleTurns: turn }])
    }
    list = advanceTaskListTurn(list)
    expect(list.board).toEqual([])
    expect(list.expiredIds).toEqual(['3'])

    // SDK 模式下磁盘仍留着 #1/#2(completed)与 #3(pending):TaskList/TaskGet 不把已归档或已过期项捞回板上。
    const afterList = applyTaskToolToList(list, {
      name: 'TaskList',
      input: {},
      output: '#1 [completed] 步骤一\n#2 [completed] 步骤二\n#3 [pending] 步骤三\n#6 [pending] 全新任务',
      structured: {
        tasks: [
          { id: '1', subject: '步骤一', status: 'completed', blockedBy: [] },
          { id: '2', subject: '步骤二', status: 'completed', blockedBy: [] },
          { id: '3', subject: '步骤三', status: 'pending', blockedBy: [] },
          { id: '6', subject: '全新任务', status: 'pending', blockedBy: [] },
        ],
      },
      isError: false,
    }, 500)
    expect(afterList.board).toEqual([{ id: '6', subject: '全新任务', status: 'pending' }])

    // 若模型显式用 TaskUpdate 重新激活已过期的 #3,仍按原主题放回并移出 expiredIds。
    const reopened = applyTaskToolToList(afterList, {
      name: 'TaskUpdate',
      input: { taskId: '3', status: 'in_progress' },
      output: 'Updated task #3 status',
      structured: { success: true, taskId: '3', updatedFields: ['status'], statusChange: { from: 'pending', to: 'in_progress' } },
      isError: false,
    }, 600)
    expect(reopened.expiredIds).toBeUndefined()
    expect(reopened.board.map(t => `${t.id}:${t.status}`)).toEqual(['6:pending', '3:in_progress'])
  })
})

describe('taskBoardLiveElement — 实时总览面板(footer 正前常驻)', () => {
  test('固定 element_id、默认展开、header 含 📋 任务总览 + 统计、body 列出全部项', () => {
    const board: TaskBoardEntry[] = [
      { id: '1', subject: '读文件', status: 'in_progress' },
      { id: '2', subject: '改代码', status: 'pending' },
    ]
    const el = taskBoardLiveElement(board) as any
    expect(el.tag).toBe('collapsible_panel')
    expect(el.element_id).toBe('task_board_live')
    expect(el.expanded).toBe(true)  // 与 timeline 面板(expanded:false)的关键区别
    expect(el.header.title.content).toBe('📋 任务总览 · 2 项 · 进行中 1 · 待办 1')
    const body: string = el.elements[0].content
    expect(body).toContain('- 🔄 读文件')
    expect(body).toContain('- ⬜ 改代码')
  })

  test('空 board 也渲染(header 显示 空,不抛)—— live 区一旦建立就常驻,空态要能显示', () => {
    const el = taskBoardLiveElement([]) as any
    expect(el.expanded).toBe(true)
    expect(el.header.title.content).toBe('📋 任务总览 · 空')
  })

  test('视口内条目与 timeline 面板一致;超过 TASK_LIVE_VISIBLE_LIMIT 时仿 TUI 优先保留进行中/待办/最近完成并折叠早期项', () => {
    const small: TaskBoardEntry[] = [
      { id: '1', subject: '完成项', status: 'completed' },
      { id: '2', subject: '重构', activeForm: '正在重构', status: 'in_progress' },
    ]
    const liveSmall = taskBoardLiveElement(small) as any
    const timelineSmall = taskBoardElement(0, small, { name: 'TaskList', status: '✅' }) as any
    expect(liveSmall.elements[0].content).toBe(timelineSmall.elements[0].content)

    // 12 项: #1..#7 已完成, #8 进行中, #9..#12 待办 → 视口 8 条保留 #8 + #9..#12 + 最近完成的 #5..#7, 折叠最早的 #1..#4
    const large: TaskBoardEntry[] = [
      ...Array.from({ length: 7 }, (_, idx) => ({ id: String(idx + 1), subject: `已完成${idx + 1}`, status: 'completed' as const })),
      { id: '8', subject: '步骤8', activeForm: '正在执行步骤8', status: 'in_progress' as const },
      ...Array.from({ length: 4 }, (_, idx) => ({ id: String(idx + 9), subject: `待办${idx + 9}`, status: 'pending' as const })),
    ]
    expect(TASK_LIVE_VISIBLE_LIMIT).toBe(8)
    const liveLarge = taskBoardLiveElement(large) as any
    expect(liveLarge.header.title.content).toBe('📋 任务总览 · 12 项 · 进行中 1 · 待办 4 · 完成 7')
    const lines: string[] = liveLarge.elements[0].content.split('\n')
    expect(lines).toEqual([
      '**待办**: 12 项',
      '- ✅ 已完成5',
      '- ✅ 已完成6',
      '- ✅ 已完成7',
      '- 🔄 正在执行步骤8',
      '- ⬜ 待办9',
      '- ⬜ 待办10',
      '- ⬜ 待办11',
      '- ⬜ 待办12',
      '- 已折叠 4 项（完成 4）',
    ])
  })
})

describe('summarizeTaskBoard', () => {
  test('空板', () => {
    expect(summarizeTaskBoard([])).toBe('空')
  })
  test('统计顺序固定:进行中→待办→完成', () => {
    const board: TaskBoardEntry[] = [
      { id: '1', subject: 'a', status: 'completed' },
      { id: '2', subject: 'b', status: 'in_progress' },
      { id: '3', subject: 'c', status: 'pending' },
    ]
    expect(summarizeTaskBoard(board)).toBe('3 项 · 进行中 1 · 待办 1 · 完成 1')
  })
  test('deleted 不计入', () => {
    const board: TaskBoardEntry[] = [
      { id: '1', subject: 'a', status: 'pending' },
      { id: '2', subject: 'b', status: 'deleted' },
    ]
    expect(summarizeTaskBoard(board)).toBe('1 项 · 待办 1')
  })
})

describe('taskBoardElement — 渲染整个 board', () => {
  test('header 含操作名 + board 统计,body 列出全部可见项', () => {
    const board: TaskBoardEntry[] = [
      { id: 'task_1', subject: '读文件', status: 'in_progress' },
      { id: 'task_2', subject: '改代码', status: 'pending' },
    ]
    const el = taskBoardElement(0, board, { name: 'TaskUpdate', status: '✅' }) as any
    expect(el.tag).toBe('collapsible_panel')
    expect(el.element_id).toBe('tool_0')
    expect(el.header.title.content).toBe('✅ 🔧 更新任务: 2 项 · 进行中 1 · 待办 1')
    const body: string = el.elements[0].content
    expect(body).toContain('**待办**: 2 项')
    expect(body).toContain('- 🔄 读文件')
    expect(body).toContain('- ⬜ 改代码')
  })

  test('进行中项优先用 activeForm', () => {
    const board: TaskBoardEntry[] = [
      { id: '1', subject: '重构', activeForm: '正在重构', status: 'in_progress' },
    ]
    const el = taskBoardElement(0, board, { name: 'TaskList', status: '✅' }) as any
    expect(el.elements[0].content).toContain('- 🔄 正在重构')
  })

  test('始终按 #N(创建顺序)排列,不按状态重排', () => {
    // 之前按状态排序(进行中→待办→完成),#1 完成就沉底顺序乱;现按 id 数字升序。
    const board: TaskBoardEntry[] = [
      { id: '1', subject: '完成项', status: 'completed' },
      { id: '2', subject: '进行项', status: 'in_progress' },
      { id: '3', subject: '待办项', status: 'pending' },
    ]
    const el = taskBoardElement(0, board, { name: 'TaskList', status: '✅' }) as any
    const lines: string[] = el.elements[0].content.split('\n')
    const items = lines.filter(l => l.startsWith('- '))
    expect(items[0]).toContain('完成项')  // #1
    expect(items[1]).toContain('进行项')  // #2
    expect(items[2]).toContain('待办项')  // #3
  })

  test('resolvedNote 附加在 body 末尾', () => {
    const el = taskBoardElement(0, [], { name: 'TaskList', status: '✅' }, '✅ **已允许** by Alice') as any
    expect(el.elements[0].content).toContain('✅ **已允许** by Alice')
  })

  test('上限以内全部显示,不截断', () => {
    const board: TaskBoardEntry[] = Array.from({ length: TASK_LIST_VISIBLE_LIMIT }, (_, k) => ({
      id: String(k), subject: `项${k}`, status: 'pending' as const,
    }))
    const el = taskBoardElement(0, board, { name: 'TaskList', status: '✅' }) as any
    const body: string = el.elements[0].content
    expect(body).toContain(`- ⬜ 项${TASK_LIST_VISIBLE_LIMIT - 1}`)
    expect(body).not.toContain('项未显示')
  })

  test('超过上限截断提示', () => {
    const board: TaskBoardEntry[] = Array.from({ length: TASK_LIST_VISIBLE_LIMIT + 5 }, (_, k) => ({
      id: String(k), subject: `项${k}`, status: 'pending' as const,
    }))
    const el = taskBoardElement(0, board, { name: 'TaskList', status: '✅' }) as any
    const body: string = el.elements[0].content
    expect(body).toContain('还有 5 项未显示')
    expect(body).toContain(`- ⬜ 项${TASK_LIST_VISIBLE_LIMIT - 1}`)
    expect(body).not.toContain(`- ⬜ 项${TASK_LIST_VISIBLE_LIMIT}\n`)
  })
})

describe('长待办按字符上限截断', () => {
  test('超过上限截断加省略号,不拆开代理对,截断在代码围栏里时补上闭合', () => {
    const exact = '验'.repeat(TASK_ITEM_VISIBLE_CHARS)
    expect(taskListLine('- ⬜ ', exact)).toBe(`- ⬜ ${exact}`)
    expect(taskListLine('- ⬜ ', `${exact}多`)).toBe(`- ⬜ ${exact}…`)
    // 截断点落在 emoji 的两半之间:退一格,不留半个字符。
    const ascii = 'a'.repeat(TASK_ITEM_VISIBLE_CHARS - 1)
    expect(taskListLine('', `${ascii}${'😀'.repeat(5)}`)).toBe(`${ascii}…`)
    // 截断落在代码围栏里:省略号留在块内并补上闭合,后面的条目不会变成代码。
    expect(taskListLine('- ⬜ ', `说明\n\`\`\`bash\n${'x'.repeat(200)}`))
      .toBe(`- ⬜ 说明\n\`\`\`bash\n${'x'.repeat(TASK_ITEM_VISIBLE_CHARS - 11)}…\n\`\`\``)
    const board: TaskBoardEntry[] = [{ id: '1', subject: `${exact}多`, status: 'pending' }]
    expect((taskBoardLiveElement(board) as any).elements[0].content).toBe(`**待办**: 1 项\n- ⬜ ${exact}…`)
    const todo = toolCallElement(0, 'TodoWrite', { todos: [{ content: `${exact}多`, status: 'pending' }] }, null, '✅') as any
    expect(todo.elements[0].content).toContain(`- 待办: ${exact}…`)
  })

  test('50 条都很长的最坏情况,单个面板仍在整卡约 30KB 的容量内', () => {
    // 不截断时 50 条各 200 字的面板就有约 30.6KB。
    const contents: Record<string, string> = {
      中文: '验'.repeat(5000), emoji: '😀'.repeat(5000), 转义字符: '"\\'.repeat(5000), 控制字符: '\u0001'.repeat(5000),
    }
    for (const [kind, content] of Object.entries(contents)) {
      const board: TaskBoardEntry[] = Array.from({ length: TASK_LIST_VISIBLE_LIMIT }, (_, k) => ({
        id: String(k + 1), subject: content, status: 'pending' as const,
      }))
      const todos = board.map(entry => ({ content: entry.subject, status: 'pending' }))
      const panels = {
        实时总览: taskBoardLiveElement(board),
        任务板快照: taskBoardElement(0, board, { name: 'TaskList', status: '✅' }),
        TodoWrite: toolCallElement(0, 'TodoWrite', { todos }, null, '✅'),
      }
      for (const [panel, element] of Object.entries(panels)) {
        const bytes = Buffer.byteLength(JSON.stringify(element))
        // 中文等常见内容约 13KB：快照与实时总览同在一张卡上也放得下；JSON 转义最重的控制字符也低于 30KB。
        expect(bytes, `${kind} ${panel}`).toBeLessThan(kind === '控制字符' ? 30_000 : 15_000)
      }
    }
  })
})

describe('任务板 Markdown 净化与降级面板', () => {
  test('taskBoardElement 与 taskBoardLiveElement 净化 HTML/实体/外链图片并保留行内代码', () => {
    const board: TaskBoardEntry[] = [
      {
        id: '1',
        subject: '检查 <tag> & <at id=all> ![img](https://example.com/a.png) `a & b`',
        activeForm: '处理 <tag> & <at id=all> ![img](https://example.com/a.png) `x < y`',
        status: 'in_progress',
      },
    ]
    const timeline = taskBoardElement(3, board, { name: 'TaskUpdate', status: '✅' }, '注：<warn> & `ok`') as any
    const timelineContent: string = timeline.elements[0].content
    expect(timelineContent).toContain('&lt;tag&gt; &amp; &lt;at id=all&gt;')
    expect(timelineContent).toContain('🖼️ img (https://example.com/a.png)')
    expect(timelineContent).toContain('`x < y`')
    expect(timelineContent).toContain('注：&lt;warn&gt; &amp; `ok`')
    expect(timelineContent).not.toContain('![img]')

    const live = taskBoardLiveElement(board) as any
    const liveContent: string = live.elements[0].content
    expect(liveContent).toContain('&lt;tag&gt; &amp; &lt;at id=all&gt;')
    expect(liveContent).toContain('🖼️ img (https://example.com/a.png)')
    expect(liveContent).toContain('`x < y`')
    expect(liveContent).not.toContain('![img]')
  })

  test('compactTaskBoardFallbackElement 渲染精简摘要并保持 element_id', () => {
    const board: TaskBoardEntry[] = [
      { id: '1', subject: '超长详细条目内容', status: 'in_progress' },
      { id: '2', subject: '另一条待办', status: 'pending' },
    ]
    const compact = compactTaskBoardFallbackElement(7, board, { name: 'TaskUpdate', status: '✅' }, '备注 <x> & y') as any
    expect(compact.tag).toBe('collapsible_panel')
    expect(compact.element_id).toBe('tool_7')
    expect(compact.expanded).toBe(false)
    expect(compact.header.title.content).toBe('✅ 🔧 更新任务: 2 项 · 进行中 1 · 待办 1')
    const body: string = compact.elements[0].content
    expect(body).toContain('**待办**: 2 项 · 进行中 1 · 待办 1')
    expect(body).toContain('备注 &lt;x&gt; &amp; y')
    expect(body).toContain('完整任务列表见卡片底部实时总览')
    expect(body).not.toContain('超长详细条目内容')
    expect(body).not.toContain('另一条待办')
  })
})
