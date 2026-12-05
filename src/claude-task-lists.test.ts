import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'

import { loadClaudeTaskList, resetClaudeTaskListsForTest, saveClaudeTaskList } from './claude-task-lists'
import { CLAUDE_TASK_LISTS_FILE } from './paths'
import { newTaskListMirror, type TaskListMirror } from './cards/task-board'

afterEach(() => {
  rmSync(CLAUDE_TASK_LISTS_FILE, { force: true })
  resetClaudeTaskListsForTest()
})

describe('claude-task-lists — 按原生会话留存任务清单', () => {
  test('留存后重读(daemon 重启)拿回清单、未推进轮数、已清空编号与过期 id;不存任务描述,归档只在内存', () => {
    const mirror: TaskListMirror = {
      board: [
        { id: '2', subject: '改代码', description: '很长的说明', activeForm: '正在改代码', status: 'in_progress', staleTurns: 2 },
        { id: '3', subject: '补测试', status: 'pending' },
      ],
      listId: 'session-a',
      clearedThrough: 1,
      expiredIds: ['9'],
      allCompletedSince: null,
      cleared: [{ id: '1', subject: '读代码', status: 'completed' }],
    }
    saveClaudeTaskList(mirror)
    expect(readFileSync(CLAUDE_TASK_LISTS_FILE, 'utf8')).not.toContain('很长的说明')
    resetClaudeTaskListsForTest()
    expect(loadClaudeTaskList('session-a')).toEqual({
      board: [
        { id: '2', subject: '改代码', activeForm: '正在改代码', status: 'in_progress', staleTurns: 2 },
        { id: '3', subject: '补测试', status: 'pending' },
      ],
      listId: 'session-a',
      clearedThrough: 1,
      expiredIds: ['9'],
      allCompletedSince: null,
      cleared: [],
    })
    expect(loadClaudeTaskList('session-b')).toBeNull()
  })

  test('没有所属会话的镜像不记;清空成空列表也要记下(否则重启后旧清单回来)', () => {
    saveClaudeTaskList({ ...newTaskListMirror(), board: [{ id: '1', subject: '甲', status: 'pending' }] })
    resetClaudeTaskListsForTest()
    expect(() => readFileSync(CLAUDE_TASK_LISTS_FILE, 'utf8')).toThrow()

    saveClaudeTaskList({ ...newTaskListMirror('session-a'), board: [{ id: '1', subject: '甲', status: 'completed' }], allCompletedSince: 5 })
    saveClaudeTaskList({ ...newTaskListMirror('session-a'), clearedThrough: 1 })
    resetClaudeTaskListsForTest()
    expect(loadClaudeTaskList('session-a')).toEqual({ ...newTaskListMirror('session-a'), clearedThrough: 1 })
  })

  test('文件里格式不对的条目跳过,其余照常读', () => {
    writeFileSync(CLAUDE_TASK_LISTS_FILE, JSON.stringify({
      good: { board: [{ id: '1', subject: '甲', status: 'pending', staleTurns: 1 }], clearedThrough: 0, expiredIds: ['2'], allCompletedSince: null },
      badStatus: { board: [{ id: '1', subject: '甲', status: 'deleted' }], clearedThrough: 0, allCompletedSince: null },
      badStale: { board: [{ id: '1', subject: '甲', status: 'pending', staleTurns: -1 }], clearedThrough: 0, allCompletedSince: null },
      badExpired: { board: [], clearedThrough: 0, expiredIds: [''], allCompletedSince: null },
      badFloor: { board: [], clearedThrough: -1, allCompletedSince: null },
      notObject: 'x',
    }))
    resetClaudeTaskListsForTest()
    expect(loadClaudeTaskList('good')?.board).toEqual([{ id: '1', subject: '甲', status: 'pending', staleTurns: 1 }])
    expect(loadClaudeTaskList('good')?.expiredIds).toEqual(['2'])
    expect(loadClaudeTaskList('badStatus')).toBeNull()
    expect(loadClaudeTaskList('badStale')).toBeNull()
    expect(loadClaudeTaskList('badExpired')).toBeNull()
    expect(loadClaudeTaskList('badFloor')).toBeNull()
    expect(loadClaudeTaskList('notObject')).toBeNull()
  })

  test('会话数有上限,最早变动的先丢', () => {
    for (let i = 0; i < 101; i++) {
      saveClaudeTaskList({ ...newTaskListMirror(`session-${i}`), board: [{ id: '1', subject: `任务${i}`, status: 'pending' }] })
    }
    resetClaudeTaskListsForTest()
    expect(loadClaudeTaskList('session-0')).toBeNull()
    expect(loadClaudeTaskList('session-1')?.board[0].subject).toBe('任务1')
    expect(loadClaudeTaskList('session-100')?.board[0].subject).toBe('任务100')
  })
})
