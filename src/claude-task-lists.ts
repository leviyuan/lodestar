/**
 * 每个 Claude 原生会话的任务清单镜像（见 cards/task-board.ts 的 TaskListMirror）。
 *
 * Claude Code 把任务列表按会话 id 存在本机，SDK 模式下从不清空；Lodestar 的镜像（当前清单、
 * 已清空的最大编号、全部完成起点）同样按会话 id 留存：`restart` 或 daemon 重启后原地续接同一
 * 会话时接着用，开卡就能带上未完成任务，也不会把原生留着的旧已完成任务当成当前清单。
 *
 * 只存显示所需字段（编号、主题、进行时、状态），不存任务描述；已清空任务的归档只在内存里。
 * 会话数与每份清单的条数都有上限（先进先出）。持久化尽力而为：读写失败只记日志，不影响本轮。
 */

import { readFileSync } from 'node:fs'
import { CLAUDE_TASK_LISTS_FILE } from './paths'
import { writeJsonStateAtomic } from './state-store'
import { logError } from './log'
import type { TaskBoardEntry, TaskListMirror } from './cards/task-board'

const MAX_SESSIONS = 100
const MAX_ENTRIES = 100

interface StoredTaskList {
  board: Array<Pick<TaskBoardEntry, 'id' | 'subject' | 'activeForm' | 'status'>>
  clearedThrough: number
  allCompletedSince: number | null
}

let lists: Map<string, StoredTaskList> | null = null

const STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed'])

function storedEntry(raw: any): StoredTaskList['board'][number] | null {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.subject !== 'string' || !raw.subject) return null
  if (!STATUSES.has(raw.status)) return null
  return {
    id: raw.id,
    subject: raw.subject,
    ...(typeof raw.activeForm === 'string' && raw.activeForm ? { activeForm: raw.activeForm } : {}),
    status: raw.status,
  }
}

function storedList(raw: any): StoredTaskList | null {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.board)) return null
  const clearedThrough = raw.clearedThrough
  const since = raw.allCompletedSince
  if (typeof clearedThrough !== 'number' || !Number.isSafeInteger(clearedThrough) || clearedThrough < 0) return null
  if (since !== null && (typeof since !== 'number' || !Number.isFinite(since))) return null
  const board = raw.board.map(storedEntry)
  if (board.some((entry: unknown) => entry === null)) return null
  return { board, clearedThrough, allCompletedSince: since }
}

function load(): Map<string, StoredTaskList> {
  if (lists) return lists
  const loaded = new Map<string, StoredTaskList>()
  try {
    const parsed: unknown = JSON.parse(readFileSync(CLAUDE_TASK_LISTS_FILE, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      let invalid = false
      for (const [sessionId, raw] of Object.entries(parsed)) {
        const list = sessionId ? storedList(raw) : null
        if (list) loaded.set(sessionId, list)
        else invalid = true
      }
      if (invalid) logError('claude task list map entry invalid', new Error('entry skipped'))
    } else {
      logError('claude task list map load failed', new Error('state must be an object'))
    }
  } catch (error: any) {
    if (error?.code !== 'ENOENT') logError('claude task list map load failed', error)
  }
  lists = loaded
  return loaded
}

/** 某个原生会话留存的任务清单；没有记录时为 null。 */
export function loadClaudeTaskList(sessionId: string): TaskListMirror | null {
  if (!sessionId) return null
  const stored = load().get(sessionId)
  if (!stored) return null
  return {
    board: stored.board.map(entry => ({ ...entry })),
    listId: sessionId,
    clearedThrough: stored.clearedThrough,
    allCompletedSince: stored.allCompletedSince,
    cleared: [],
  }
}

/** 记下镜像的当前状态(按 listId)。没有所属会话的镜像不记。 */
export function saveClaudeTaskList(mirror: TaskListMirror): void {
  const sessionId = mirror.listId
  if (!sessionId) return
  const map = load()
  const stored: StoredTaskList = {
    board: mirror.board
      .filter(entry => STATUSES.has(entry.status))
      .slice(-MAX_ENTRIES)
      .map(entry => ({
        id: entry.id,
        subject: entry.subject,
        ...(entry.activeForm ? { activeForm: entry.activeForm } : {}),
        status: entry.status,
      })),
    clearedThrough: mirror.clearedThrough,
    allCompletedSince: mirror.allCompletedSince,
  }
  const previous = map.get(sessionId)
  if (previous && JSON.stringify(previous) === JSON.stringify(stored)) return
  // Re-insert so the FIFO order reflects the latest change.
  map.delete(sessionId)
  map.set(sessionId, stored)
  while (map.size > MAX_SESSIONS) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  try {
    writeJsonStateAtomic(CLAUDE_TASK_LISTS_FILE, Object.fromEntries(map))
  } catch (error) {
    logError('claude task list map save failed', error)
  }
}

/** 测试用：丢掉内存缓存，下次从文件重读。 */
export function resetClaudeTaskListsForTest(): void {
  lists = null
}
