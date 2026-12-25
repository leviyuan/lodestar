/**
 * 每个 Claude 原生会话的任务清单镜像（见 cards/task-board.ts 的 TaskListMirror）。
 *
 * Claude Code 把任务列表按会话 id 存在本机，SDK 模式下从不清空；Lodestar 的镜像（当前未完成清单、
 * 已归档的最大完成编号、已过期清理的陈旧任务 id、同轮全部完成起点与未推进轮数）同样按会话 id 留存：
 * `restart` 或 daemon 重启后原地续接同一会话时接着用，也不会把原生留着的旧已完成任务或已过期任务
 * 重新捞回板上。
 *
 * 只存显示所需字段（编号、主题、进行时、状态、未推进轮数），不存任务描述；内存归档不落盘。
 * 会话数与每份清单的条数都有上限（先进先出）。持久化尽力而为：读写失败只记日志，不影响本轮。
 */

import { readFileSync } from 'node:fs'
import { CLAUDE_TASK_LISTS_FILE } from './paths'
import { keepUnreadableState, writeJsonStateAtomic } from './state-store'
import { logError } from './log'
import type { TaskBoardEntry, TaskListMirror } from './cards/task-board'

const MAX_SESSIONS = 100
const MAX_ENTRIES = 100

interface StoredTaskList {
  board: Array<Pick<TaskBoardEntry, 'id' | 'subject' | 'activeForm' | 'status' | 'staleTurns'>>
  clearedThrough: number
  expiredIds?: string[]
  allCompletedSince: number | null
}

let lists: Map<string, StoredTaskList> | null = null

const STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed'])

function storedEntry(raw: any): StoredTaskList['board'][number] | null {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.subject !== 'string' || !raw.subject) return null
  if (!STATUSES.has(raw.status)) return null
  if (raw.staleTurns !== undefined
    && (typeof raw.staleTurns !== 'number' || !Number.isSafeInteger(raw.staleTurns) || raw.staleTurns < 0)) {
    return null
  }
  return {
    id: raw.id,
    subject: raw.subject,
    ...(typeof raw.activeForm === 'string' && raw.activeForm ? { activeForm: raw.activeForm } : {}),
    status: raw.status,
    ...(typeof raw.staleTurns === 'number' && raw.staleTurns > 0 ? { staleTurns: raw.staleTurns } : {}),
  }
}

function storedList(raw: any): StoredTaskList | null {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.board)) return null
  const clearedThrough = raw.clearedThrough
  const since = raw.allCompletedSince
  if (typeof clearedThrough !== 'number' || !Number.isSafeInteger(clearedThrough) || clearedThrough < 0) return null
  if (since !== null && (typeof since !== 'number' || !Number.isFinite(since))) return null
  let expiredIds: string[] | undefined
  if (raw.expiredIds !== undefined) {
    if (!Array.isArray(raw.expiredIds) || raw.expiredIds.some((id: unknown) => typeof id !== 'string' || !id)) {
      return null
    }
    if (raw.expiredIds.length > 0) expiredIds = [...raw.expiredIds]
  }
  const board = raw.board.map(storedEntry)
  if (board.some((entry: unknown) => entry === null)) return null
  return {
    board,
    clearedThrough,
    ...(expiredIds ? { expiredIds } : {}),
    allCompletedSince: since,
  }
}

function load(): Map<string, StoredTaskList> {
  if (lists) return lists
  const loaded = new Map<string, StoredTaskList>()
  try {
    const parsed: unknown = JSON.parse(readFileSync(CLAUDE_TASK_LISTS_FILE, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('state must be an object')
    let invalid = false
    for (const [sessionId, raw] of Object.entries(parsed)) {
      const list = sessionId ? storedList(raw) : null
      if (list) loaded.set(sessionId, list)
      else invalid = true
    }
    if (invalid) logError('claude task list map entry invalid', new Error('entry skipped'))
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      logError('claude task list map load failed', error)
      keepUnreadableState(CLAUDE_TASK_LISTS_FILE, error)
    }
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
    ...(stored.expiredIds?.length ? { expiredIds: [...stored.expiredIds] } : {}),
    allCompletedSince: stored.allCompletedSince,
    cleared: [],
  }
}

/** 记下镜像的当前状态(按 listId)。没有所属会话的镜像不记。 */
export function saveClaudeTaskList(mirror: TaskListMirror): void {
  const sessionId = mirror.listId
  if (!sessionId) return
  const map = load()
  const expiredIds = mirror.expiredIds?.filter(Boolean).slice(-MAX_ENTRIES)
  const stored: StoredTaskList = {
    board: mirror.board
      .filter(entry => STATUSES.has(entry.status))
      .slice(-MAX_ENTRIES)
      .map(entry => ({
        id: entry.id,
        subject: entry.subject,
        ...(entry.activeForm ? { activeForm: entry.activeForm } : {}),
        status: entry.status,
        ...(entry.staleTurns && entry.staleTurns > 0 ? { staleTurns: entry.staleTurns } : {}),
      })),
    clearedThrough: mirror.clearedThrough,
    ...(expiredIds?.length ? { expiredIds } : {}),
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
