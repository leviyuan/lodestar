/**
 * Claude TaskCreate/Update/List/Get 的累积状态与卡片渲染。
 *
 * 结果优先读 SDK user 消息的 `tool_use_result`（原生 Output 对象，不是给模型看的文本）：
 * TaskCreate `{task:{id,subject}}`、TaskUpdate `{success,taskId,updatedFields,statusChange}`、
 * TaskList `{tasks:[{id,subject,status,owner,blockedBy}]}`、TaskGet `{task|null}`；缺失时退回
 * tool_result 文本（"Task #N created successfully: …"、TaskList 的 "#N [status] subject" 行等）。
 * TaskUpdate 兼容 taskId/id/task_id，缺失任务等待 Create/List/Get 补齐。
 *
 * 列表生命周期参考 Claude Code TasksV2 并适配飞书单轮消息卡：
 * - 任务列表按原生会话 id 存放，未完成任务跨 turn 延续（SDK 的 fork 换了新会话 id，列表从空开始）；
 * - 同一 turn 内全部完成满 5 秒后清空并记下最大编号（`clearedThrough`）；
 * - 跨 turn 收尾时自动归档隐藏本轮已完成的任务（不再带入下一轮卡片），未完成任务若连续
 *   `TASK_LIST_STALE_TURNS` 轮未被推进则自动过期清理（`expiredIds` 防止 SDK 磁盘旧快照捞回）；
 * - 底部实时总览仅在本轮实际调用了 Task 工具时挂载，且超出 `TASK_LIVE_VISIBLE_LIMIT` 时按
 *   进行中 → 待办 → 最近完成优先保留视口并折叠其余项。
 * session-tools.ts 在工具完成与回合收尾时更新镜像。
 */

import { closeOpenMarkdownFence, sliceWholeCharacters } from '../markdown-code'
import { ELEMENTS, sanitizeMarkdownForCardKit } from './elements'

/** 待办列表在卡片里最多显示的条目数。整块待办是单个 markdown 元素，条目数不增加
 * 卡片元素数；上限按整卡约 30KB 的 JSON 预算与可读长度取值 —— 每条中文待办约 66
 * 字节，50 条约 3KB。Codex 的实时计划面板不做截断，这里也只在超长任务板上压缩。 */
export const TASK_LIST_VISIBLE_LIMIT = 50

/** 卡片底部常驻展开的「📋 任务总览」视口最多直接列出的条数（对齐 Claude Code TUI 紧凑视口）。
 * 超出时优先保留进行中 → 待办 → 最近完成项，早期完成与溢出项折叠成底部一行统计摘要；
 * 折叠在时间线里的 taskBoardElement 仍按 TASK_LIST_VISIBLE_LIMIT 保留完整快照。 */
export const TASK_LIVE_VISIBLE_LIMIT = 8

/** 单条待办最多显示的字符数，超出截断加省略号。不截断时 50 条各 200 字的面板就有约 30.6KB；
 * 按这个上限，50 条中文长待办的单个面板约 13KB，任务板快照与实时总览同在一张卡上也放得下。 */
export const TASK_ITEM_VISIBLE_CHARS = 80

/** 待办列表的一行：内容超过上限截断加省略号（不拆开代理对）；截断处若落在代码围栏里则补上闭合，
 * 后面的条目和分区不会被渲染成代码。任务板与 TodoWrite 面板共用。 */
export function taskListLine(prefix: string, content: string): string {
  if (content.length <= TASK_ITEM_VISIBLE_CHARS) return `${prefix}${content}`
  return closeOpenMarkdownFence(`${prefix}${sliceWholeCharacters(content, TASK_ITEM_VISIBLE_CHARS)}…`)
}

/** 一条任务在板上的累积视图。status 含 'deleted' —— 删除先标记,供渲染层过滤;
 * 真正移除由 TaskList 全量替换自然回收。 */
export interface TaskBoardEntry {
  id: string
  subject: string
  description?: string
  activeForm?: string
  status: 'pending' | 'in_progress' | 'completed' | 'deleted'
  /** 已经历几个完整回合未被推进；新建或经 TaskUpdate 推进时清零，满 TASK_LIST_STALE_TURNS 自动过期。 */
  staleTurns?: number
}

export type TaskToolName = 'TaskCreate' | 'TaskUpdate' | 'TaskList' | 'TaskGet'

const TASK_TOOL_NAMES: ReadonlySet<TaskToolName> = new Set([
  'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet',
])

/** 判定 + 类型收窄合一:是 Task 工具就返回它的强类型名,否则 null。 */
export function asTaskToolName(name: string): TaskToolName | null {
  return TASK_TOOL_NAMES.has(name as TaskToolName) ? name as TaskToolName : null
}

/** 本次渲染的是哪个操作 + 面板状态。header 上的"创建任务/更新任务/..."区分
 * 仍保留(让用户知道这一步在干嘛),但 body 永远渲染整个 board 的当前快照。 */
export interface TaskBoardOp {
  name: TaskToolName
  status: '⏳' | '✅' | '❌'
}

const OP_LABEL: Record<TaskToolName, string> = {
  TaskCreate: '创建任务',
  TaskUpdate: '更新任务',
  TaskList: '任务列表',
  TaskGet: '查看任务',
}

const STATUS_LABEL: Record<TaskBoardEntry['status'], string> = {
  pending: '待办',
  in_progress: '进行中',
  completed: '完成',
  deleted: '已删',
}

/** 状态 emoji —— 列表行用,与 header 的 ✅⏳❌(工具执行状态)呼应,让任务状态
 * 也视觉化、风格统一:⬜待办 / 🔄进行中 / ✅完成。 */
const STATUS_EMOJI: Record<TaskBoardEntry['status'], string> = {
  pending: '⬜',
  in_progress: '🔄',
  completed: '✅',
  deleted: '🗑️',
}

function parseOutput(output: string | null): any {
  if (!output) return null
  try {
    const parsed = JSON.parse(output)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** SDK 的 `tool_use_result`：只认对象（工具的原生 Output），其余形状一律当缺失。 */
function structuredOutput(structured: unknown): any {
  return structured && typeof structured === 'object' && !Array.isArray(structured) ? structured : null
}

/** TaskList 的 tool_result 原文：空列表是 "No tasks found"，否则每行
 * "#<id> [<status>] <subject>[ (<owner>)][ [blocked by #a, #b]]"。任一行认不出就返回 null
 * （格式变了不猜，保留旧板）。owner 只在 agent teams 下出现，和主题里的括号分不开，原样留在主题里。 */
function taskListFromText(output: string | null): any[] | null {
  const text = output?.trim() ?? ''
  if (text === 'No tasks found') return []
  if (!text) return null
  const tasks: any[] = []
  for (const line of text.split('\n')) {
    const m = line.match(/^#(\S+) \[(pending|in_progress|completed)\] (.*)$/)
    if (!m) return null
    tasks.push({ id: m[1], status: m[2], subject: m[3].replace(/ \[blocked by #[^\]]*\]$/, '') })
  }
  return tasks
}

/** TaskGet 的 tool_result 原文："Task #<id>: <subject>\nStatus: <status>\nDescription: …"。 */
function taskFromGetText(output: string | null): any {
  const lines = output?.split('\n') ?? []
  const head = lines[0]?.match(/^Task #(\S+): (.*)$/)
  const status = lines[1]?.match(/^Status: (pending|in_progress|completed)$/)
  return head && status ? { id: head[1], subject: head[2], status: status[1] } : null
}

/** 原生 TaskList 与底部清单都不显示 `metadata._internal` 的任务。 */
function isInternalTask(t: any): boolean {
  const metadata = t?.metadata
  return !!metadata && typeof metadata === 'object' && !!metadata._internal
}

/** 原生任务编号是递增的十进制串；别的 id（测试与旧文档里的 task_1）不参与清空编号比较。 */
function taskNumber(id: string): number {
  return /^\d+$/.test(id) ? Number(id) : Number.NaN
}

/** 编号不超过已清空最大编号的已完成任务：在原生里已随 resetTaskList 删除。 */
function isClearedTask(entry: TaskBoardEntry, clearedThrough: number): boolean {
  const n = taskNumber(entry.id)
  return entry.status === 'completed' && !Number.isNaN(n) && n <= clearedThrough
}

/** task id 防御性读取:官方说 SDK 会把 id/task_id 修成 taskId,但修复不反映在
 * 流里,所以三种名都认。 */
function taskIdOf(t: any): string {
  return String(t?.taskId ?? t?.id ?? t?.task_id ?? '').trim()
}

function subjectOf(t: any): string {
  return String(t?.subject ?? t?.content ?? '').trim()
}

/** 状态读取:合法值返回,缺省/非法返回 undefined(供调用方区分"改状态"vs"不改")。 */
function statusOf(t: any): TaskBoardEntry['status'] | undefined {
  const s = t?.status
  return s === 'pending' || s === 'in_progress' || s === 'completed' || s === 'deleted'
    ? s
    : undefined
}

/** 没有可靠 id 时的稳定回退 key —— 用 subject 本身,保证同一 subject 不会
 * 重复堆叠。仅在 TaskCreate output 既无 JSON id 也无 #N 文本时使用。 */
function fallbackId(subject: string): string {
  return `subj:${subject}`
}

/** 从 TaskCreate 的**纯文本** result 解析 id —— "Task #1 created successfully:
 * xxx" → "1";"Updated task #1 status" → "1"。官方规范是 JSON {task:{id}},
 * 但实测 Claude Code 流的是文本,两种都要兼容。 */
function idFromResultText(text: string): string {
  const m = text.match(/#\s*(\d+)/)
  return m ? m[1] : ''
}

function entryFromSnapshot(t: any): TaskBoardEntry | null {
  const subject = subjectOf(t)
  if (!subject) return null
  const id = taskIdOf(t) || fallbackId(subject)
  return {
    id,
    subject,
    description: typeof t?.description === 'string' ? t.description : undefined,
    activeForm: typeof t?.activeForm === 'string' ? t.activeForm : undefined,
    status: statusOf(t) ?? 'pending',
  }
}

/**
 * 把一次 Task 工具调用累积到 board 上,返回**新** board(不可变更新)。
 * `structured` 是 SDK 的 `tool_use_result`(原生 Output),有就以它为准,没有再读 output 文本。
 *
 * - TaskList → 完整快照(结构化 {tasks}、JSON 或原生 "#N [status] subject" 文本,含空列表),全量替换;
 *   快照不带 activeForm/description,沿用板上已有的;已清空的旧任务(见 clearedThrough)不再列出;
 *   解析失败保留旧 board。
 * - TaskCreate → 抓 id(结构化 {task:{id}}、JSON 或纯文本 "Task #N ..."),按 id upsert;
 *   同 id 保留旧 status(不重置回 pending);`metadata._internal` 的任务不上板。
 * - TaskUpdate → 按 id(input 的 taskId/id/task_id)改 status/subject;结构化结果 success=false
 *   (找不到任务等)不改;status='deleted' 移除;**找不到 id 不造假条目**(no-fallbacks)。
 * - TaskGet → 单条详情,补全/刷新板上对应条目;结构化结果 task=null(原生没有这条)从板上移除。
 *
 * addTool 阶段(output=null)调用各分支会安全 no-op 返回原 board。
 */
export function applyTaskTool(
  board: TaskBoardEntry[],
  name: TaskToolName,
  input: any,
  output: string | null,
  structured?: unknown,
  clearedThrough = 0,
  expiredIds?: readonly string[],
): TaskBoardEntry[] {
  const result = structuredOutput(structured)
  const expiredSet = expiredIds?.length ? new Set(expiredIds) : null
  // ── TaskList:全量快照,权威替换(校正之前所有漂移) ──
  if (name === 'TaskList') {
    const parsed = parseOutput(output)
    const tasksArr: any[] | null = Array.isArray(result?.tasks)
      ? result.tasks
      : Array.isArray(parsed?.tasks)
        ? parsed.tasks
        : Array.isArray(parsed)
          ? parsed
          : taskListFromText(output)
    if (tasksArr === null) return board  // 解析失败:数据缺失,保留旧 board
    const next: TaskBoardEntry[] = []
    for (const t of tasksArr) {
      if (isInternalTask(t)) continue
      const e = entryFromSnapshot(t)
      if (!e) continue
      const known = board.find(b => b.id === e.id)
      // 原生在 SDK 模式下不清空列表,早先归档过的已完成任务或已过期清理的陈旧任务还在快照里;已在板上的照常更新。
      if (!known && (isClearedTask(e, clearedThrough) || expiredSet?.has(e.id))) continue
      next.push(known
        ? {
            ...e,
            ...(e.activeForm === undefined && known.activeForm !== undefined ? { activeForm: known.activeForm } : {}),
            ...(e.description === undefined && known.description !== undefined ? { description: known.description } : {}),
            ...(e.status === known.status && known.staleTurns ? { staleTurns: known.staleTurns } : {}),
          }
        : e)
    }
    return next
  }

  // ── TaskCreate:从 output 抓 id(JSON 或纯文本),按 id upsert ──
  if (name === 'TaskCreate') {
    if (isInternalTask(input)) return board
    // 批量创建:input.tasks 数组(schema 支持,实测未见但兼容)
    const inputTasks = Array.isArray(input?.tasks) ? input.tasks : null
    if (inputTasks) {
      const parsed = parseOutput(output)
      const resultTasks: any[] | null = Array.isArray(parsed?.tasks)
        ? parsed.tasks
        : Array.isArray(parsed) ? parsed : null
      let next = board
      inputTasks.forEach((it: any, idx: number) => {
        const shown = it
        const subject = subjectOf(shown)
        if (!subject) return
        const fromResult = resultTasks?.[idx]
        const id = (fromResult && taskIdOf(fromResult)) || idFromResultText(output ?? '')
        next = upsertCreate(next, id, subject, shown)
      })
      return next
    }
    // 单条
    const parsed = parseOutput(output)
    const t = (result?.task && typeof result.task === 'object' ? result.task : null) ?? parsed?.task ?? parsed
    const id = taskIdOf(t) || idFromResultText(output ?? '')
    const subject = subjectOf(t) || subjectOf(input)
    if (!subject) return board
    return upsertCreate(board, id, subject, input)
  }

  // ── TaskUpdate:按 id 改 status/subject;找不到 no-op(绝不拿 id 当内容) ──
  if (name === 'TaskUpdate') {
    const id = taskIdOf(input) || (typeof result?.taskId === 'string' ? result.taskId.trim() : '')
    if (!id) return board
    // 原生没改成(任务不存在、删除失败):结果仍是普通 tool_result,不是错误,不能照 input 改板。
    if (result?.success === false) return board
    const status = statusOf(input)
    if (status === 'deleted') return board.filter(e => e.id !== id)
    const newSubject = subjectOf(input)
    const target = board.find(e => e.id === id)
    if (target) {
      // 推进了上一轮留下的任务,说明整份跨轮待办仍在继续执行,其余待办一并刷新保鲜计数。
      const refreshCarried = (target.staleTurns ?? 0) > 0
      return board.map(e => {
        if (e.id === id) {
          const { staleTurns: _clearedStale, ...fresh } = e
          return {
            ...fresh,
            ...(status ? { status } : {}),
            ...(newSubject ? { subject: newSubject } : {}),
            ...(typeof input?.activeForm === 'string' ? { activeForm: input.activeForm } : {}),
          }
        }
        if (refreshCarried && e.staleTurns) {
          const { staleTurns: _clearedStale, ...fresh } = e
          return fresh
        }
        return e
      })
    }
    // board 里没这条:不造假条目(no-fallbacks)。TaskCreate 拿到正确 id 后自然对上;
    // 若顺序颠倒或 resume 后板空,等下一次 TaskList 全量校正。
    return board
  }

  // ── TaskGet:单条详情,补全/刷新 ──
  if (name === 'TaskGet') {
    if (result && 'task' in result && result.task === null) {
      // 原生说没有这条(删了或随列表清空了):板上的同号条目跟着去掉。
      const missing = taskIdOf(input)
      return missing ? board.filter(e => e.id !== missing) : board
    }
    const parsed = parseOutput(output)
    const t = (result?.task && typeof result.task === 'object' ? result.task : null)
      ?? parsed?.task ?? parsed ?? taskFromGetText(output)
    const id = taskIdOf(t) || taskIdOf(input)
    if (!id) return board
    const existing = board.find(e => e.id === id)
    const subject = subjectOf(t) || existing?.subject || subjectOf(input)
    if (!subject) return board
    const nextStatus = statusOf(t) ?? existing?.status ?? 'pending'
    if (!existing && (isClearedTask({ id, subject, status: nextStatus }, clearedThrough) || expiredSet?.has(id))) {
      return board
    }
    const merged: TaskBoardEntry = {
      id,
      subject,
      description: typeof t?.description === 'string' ? t.description : existing?.description,
      activeForm: typeof t?.activeForm === 'string' ? t.activeForm : existing?.activeForm,
      status: nextStatus,
      ...(existing && existing.status === nextStatus && existing.staleTurns ? { staleTurns: existing.staleTurns } : {}),
    }
    return existing
      ? board.map(e => e.id === id ? merged : e)
      : [...board, merged]
  }

  return board
}

/** TaskCreate 的 upsert:同 id 更新(保留旧 status,不重置回 pending),否则追加
 * pending。带 activeForm/description 时一并记下(渲染进行中项优先用 activeForm)。 */
function upsertCreate(board: TaskBoardEntry[], id: string, subject: string, src: any): TaskBoardEntry[] {
  const key = id || fallbackId(subject)
  const extra = {
    ...(typeof src?.activeForm === 'string' && src.activeForm ? { activeForm: src.activeForm } : {}),
    ...(typeof src?.description === 'string' && src.description ? { description: src.description } : {}),
  }
  if (board.some(e => e.id === key)) {
    return board.map(e => {
      if (e.id !== key) return e
      const { staleTurns: _clearedStale, ...fresh } = e
      return { ...fresh, id: key, subject, ...extra }
    })
  }
  return [...board, { id: key, subject, status: 'pending', ...extra }]
}

/** 原生 TUI(TasksV2 store)在列表全部完成后等多久清空:到点仍全部完成才 resetTaskList。 */
export const TASK_LIST_RESET_DELAY_MS = 5_000

/** 未完成的遗留任务连续经历几个完整回合仍未被推进时自动过期清理。 */
export const TASK_LIST_STALE_TURNS = 3

/** 过期未完成任务 id 最多记几条(防 SDK 磁盘快照在后续 TaskList/TaskGet 里捞回)。 */
export const TASK_LIST_EXPIRED_KEEP = 100

/**
 * 会话里的 Claude 任务列表镜像。未完成任务跨 turn 延续;同轮全部完成满 TASK_LIST_RESET_DELAY_MS
 * 清空,跨 turn 收尾时归档已完成项并对未推进的遗留项计轮过期。
 */
export interface TaskListMirror {
  board: TaskBoardEntry[]
  /** 列表所属的原生会话 id;null = 还没和进程对上(此时任何会话都可以认领它)。 */
  listId: string | null
  /** 已归档/清空的最大已完成任务编号。 */
  clearedThrough: number
  /** 因连续多轮未更新而过期移出的未完成任务 id(为空时省略)。 */
  expiredIds?: string[]
  /** 列表非空且全部完成的起始时刻(ms);有未完成或为空时为 null。 */
  allCompletedSince: number | null
  /** 归档移走的任务(最近 TASK_LIST_CLEARED_KEEP 条)。SDK 模式下原生没删它们,模型仍可能
   * 把某条改回未完成;这时按原主题放回清单。只在内存里,不留存。 */
  cleared: TaskBoardEntry[]
}

/** 清空归档最多留几条。 */
export const TASK_LIST_CLEARED_KEEP = 50

export function newTaskListMirror(listId: string | null = null): TaskListMirror {
  return { board: [], listId, clearedThrough: 0, allCompletedSince: null, cleared: [] }
}

function visibleTasks(board: TaskBoardEntry[]): TaskBoardEntry[] {
  return board.filter(t => t.status !== 'deleted')
}

/** 列表里还有没完成的任务(原生底部清单此时常驻,跨 turn 也一直显示)。 */
export function taskListHasIncomplete(board: TaskBoardEntry[]): boolean {
  return visibleTasks(board).some(t => t.status !== 'completed')
}

/** 列表有可显示的任务。 */
export function taskListHasTasks(board: TaskBoardEntry[]): boolean {
  return visibleTasks(board).length > 0
}

function stripStaleTurns(entry: TaskBoardEntry): TaskBoardEntry {
  if (entry.staleTurns === undefined) return entry
  const { staleTurns: _ignored, ...rest } = entry
  return rest
}

function archiveTasks(existing: TaskBoardEntry[], retired: TaskBoardEntry[]): TaskBoardEntry[] {
  if (retired.length === 0) return existing
  const cleaned = retired.map(stripStaleTurns)
  return [...existing.filter(old => !cleaned.some(t => t.id === old.id)), ...cleaned]
    .slice(-TASK_LIST_CLEARED_KEEP)
}

/** 归档并隐藏板上已完成的任务(用于从旧持久化快照恢复时清掉上一轮遗留的已完成项)。 */
export function retireCompletedTasks(mirror: TaskListMirror): TaskListMirror {
  const visible = visibleTasks(mirror.board)
  const completed = visible.filter(t => t.status === 'completed')
  if (completed.length === 0 && visible.length === mirror.board.length) return mirror
  let highest = mirror.clearedThrough
  for (const t of completed) {
    const n = taskNumber(t.id)
    if (!Number.isNaN(n) && n > highest) highest = n
  }
  const kept = visible.filter(t => t.status !== 'completed')
  return {
    ...mirror,
    board: kept,
    clearedThrough: highest,
    allCompletedSince: null,
    cleared: archiveTasks(mirror.cleared, completed),
  }
}

/**
 * 回合结束时的跨轮结算:
 * 1. 本轮已完成的任务归档移出展示板(下一轮不再重复挂出旧完成项,编号记入 clearedThrough);
 * 2. 未完成任务(pending/in_progress)递增 staleTurns,连续满 TASK_LIST_STALE_TURNS 轮未推进则过期移出。
 */
export function advanceTaskListTurn(mirror: TaskListMirror): TaskListMirror {
  const visible = visibleTasks(mirror.board)
  if (visible.length === 0) {
    if (mirror.board.length === 0 && mirror.allCompletedSince === null) return mirror
    return { ...mirror, board: [], allCompletedSince: null }
  }
  let highest = mirror.clearedThrough
  const kept: TaskBoardEntry[] = []
  const retired: TaskBoardEntry[] = []
  const newlyExpiredIds: string[] = []
  for (const entry of visible) {
    if (entry.status === 'completed') {
      const n = taskNumber(entry.id)
      if (!Number.isNaN(n) && n > highest) highest = n
      retired.push(entry)
      continue
    }
    const nextStale = (entry.staleTurns ?? 0) + 1
    if (nextStale >= TASK_LIST_STALE_TURNS) {
      newlyExpiredIds.push(entry.id)
      retired.push(entry)
      continue
    }
    kept.push({ ...entry, staleTurns: nextStale })
  }
  const mergedExpired = newlyExpiredIds.length > 0
    ? [...(mirror.expiredIds ?? []).filter(id => !newlyExpiredIds.includes(id)), ...newlyExpiredIds]
        .slice(-TASK_LIST_EXPIRED_KEEP)
    : mirror.expiredIds
  const next: TaskListMirror = {
    board: kept,
    listId: mirror.listId,
    clearedThrough: highest,
    ...(mergedExpired?.length ? { expiredIds: mergedExpired } : {}),
    allCompletedSince: null,
    cleared: archiveTasks(mirror.cleared, retired),
  }
  return next
}

/**
 * 和进程的原生会话对齐。原生任务列表按会话 id 存放:同一会话(续接、重启后 resume)沿用;
 * 换成别的会话(新建、rs 续接别的会话、fk/bk 分叉出的新会话 id、进程内清空会话)就是另一份
 * 列表:有留存(`stored`,daemon 重启前或换走之前记下的)就取回并清掉其中残留的往轮已完成项,
 * 没有从空开始,内容等原生的 TaskCreate/TaskList/TaskGet 结果补齐。还没认领的镜像:里面已有
 * 任务就直接归它,空的同样先看留存。会话 id 未知(新进程还没收到第一条输入)时不动。
 */
export function bindTaskList(
  mirror: TaskListMirror,
  sessionId: string | null,
  stored: (sessionId: string) => TaskListMirror | null = () => null,
): TaskListMirror {
  if (!sessionId || mirror.listId === sessionId) return mirror
  if (mirror.listId === null && mirror.board.length > 0) return { ...mirror, listId: sessionId }
  const loaded = stored(sessionId)
  return loaded ? retireCompletedTasks(loaded) : newTaskListMirror(sessionId)
}

/** 原生 resetTaskList:列表全部完成满 TASK_LIST_RESET_DELAY_MS 才清空,记下最大编号。没到点原样返回。 */
export function settleTaskList(mirror: TaskListMirror, now: number): TaskListMirror {
  if (mirror.allCompletedSince === null || now - mirror.allCompletedSince < TASK_LIST_RESET_DELAY_MS) return mirror
  const visible = visibleTasks(mirror.board)
  if (visible.length === 0 || visible.some(t => t.status !== 'completed')) return { ...mirror, allCompletedSince: null }
  let highest = mirror.clearedThrough
  for (const t of visible) {
    const n = taskNumber(t.id)
    if (!Number.isNaN(n) && n > highest) highest = n
  }
  const cleared = archiveTasks(mirror.cleared, visible)
  return { ...mirror, board: [], clearedThrough: highest, allCompletedSince: null, cleared }
}

/** 原生确认把一条已归档的任务改回未完成(SDK 模式下原生没删它):按归档里的主题放回清单,
 * 状态交给随后的 TaskUpdate 应用。只认结构化结果的 success,文本结果不足以确认。 */
function reopenClearedTask(
  mirror: TaskListMirror,
  call: { name: TaskToolName; input: any; structured?: unknown },
): TaskListMirror {
  if (call.name !== 'TaskUpdate' || structuredOutput(call.structured)?.success !== true) return mirror
  const id = taskIdOf(call.input)
  if (!id) return mirror
  const status = statusOf(call.input)
  if (status === 'deleted') {
    if (!mirror.expiredIds?.includes(id)) return mirror
    const nextExpired = mirror.expiredIds.filter(x => x !== id)
    const { expiredIds: _removed, ...rest } = mirror
    return nextExpired.length > 0 ? { ...rest, expiredIds: nextExpired } : rest
  }
  if (status !== 'pending' && status !== 'in_progress') return mirror
  if (mirror.board.some(t => t.id === id)) return mirror
  const archived = mirror.cleared.find(t => t.id === id)
  if (!archived) return mirror
  const nextExpired = mirror.expiredIds?.filter(x => x !== id)
  const { expiredIds: _removed, ...rest } = mirror
  const refreshedBoard = mirror.board.map(stripStaleTurns)
  return {
    ...rest,
    ...(nextExpired?.length ? { expiredIds: nextExpired } : {}),
    board: [...refreshedBoard, stripStaleTurns(archived)],
    cleared: mirror.cleared.filter(t => t.id !== id),
  }
}

/** 一次 Task 工具结果落到镜像上:先按时间补做到期的清空,再应用结果(出错不改板),最后更新全部完成的起点。 */
export function applyTaskToolToList(
  mirror: TaskListMirror,
  call: { name: TaskToolName; input: any; output: string | null; structured?: unknown; isError: boolean },
  now: number,
): TaskListMirror {
  const settled = call.isError ? settleTaskList(mirror, now) : reopenClearedTask(settleTaskList(mirror, now), call)
  const board = call.isError
    ? settled.board
    : applyTaskTool(
        settled.board,
        call.name,
        call.input,
        call.output,
        call.structured,
        settled.clearedThrough,
        settled.expiredIds,
      )
  let nextExpired = settled.expiredIds
  if (!call.isError && nextExpired?.length && (call.name === 'TaskCreate' || call.name === 'TaskUpdate')) {
    const activeIds = new Set(board.map(t => t.id))
    const filtered = nextExpired.filter(id => !activeIds.has(id))
    if (filtered.length !== nextExpired.length) nextExpired = filtered
  }
  const visible = visibleTasks(board)
  const allCompleted = visible.length > 0 && visible.every(t => t.status === 'completed')
  const allCompletedSince = allCompleted ? settled.allCompletedSince ?? now : null
  if (board === settled.board && allCompletedSince === settled.allCompletedSince && nextExpired === settled.expiredIds) {
    return settled
  }
  const { expiredIds: _oldExpired, ...rest } = settled
  return {
    ...rest,
    ...(nextExpired?.length ? { expiredIds: nextExpired } : {}),
    board,
    allCompletedSince,
  }
}

function summarizeStatusCounts(entries: TaskBoardEntry[]): string {
  const counts = new Map<string, number>()
  for (const t of entries) {
    const label = STATUS_LABEL[t.status]
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  // 固定顺序:进行中 → 待办 → 完成,让进度一眼可读。
  const order = ['进行中', '待办', '完成']
  return order
    .map(label => counts.has(label) ? `${label} ${counts.get(label)}` : '')
    .filter(Boolean)
    .join(' · ')
}

/** 渲染当前 board 的统计摘要,用作面板 header —— 与 codex TodoWrite 的
 * summarizeTodoInput 输出格式对齐("N 项 · 进行中 X · 待办 Y")。 */
export function summarizeTaskBoard(board: TaskBoardEntry[]): string {
  const visible = board.filter(t => t.status !== 'deleted')
  if (visible.length === 0) return '空'
  const summary = summarizeStatusCounts(visible)
  return `${visible.length} 项${summary ? ` · ${summary}` : ''}`
}

function sortTasksById(entries: TaskBoardEntry[]): TaskBoardEntry[] {
  const numId = (id: string): number => {
    const n = parseInt(id, 10)
    return Number.isNaN(n) ? Number.MAX_SAFE_INTEGER : n
  }
  return [...entries].sort((a, b) => {
    const d = numId(a.id) - numId(b.id)
    return d !== 0 ? d : a.id.localeCompare(b.id)
  })
}

function formatTaskEntryLine(t: TaskBoardEntry): string {
  const emoji = STATUS_EMOJI[t.status]
  // 进行中时优先用 activeForm(更"正在进行"的语气),其余用 subject。
  const content = (t.status === 'in_progress' && t.activeForm) ? t.activeForm : t.subject
  return taskListLine(`- ${emoji} `, content || '(空)')
}

function renderTaskBoardBody(board: TaskBoardEntry[], resolvedNote?: string): string {
  const ordered = sortTasksById(board.filter(t => t.status !== 'deleted'))
  const lines: string[] = [`**待办**: ${ordered.length} 项`]
  // 始终按 #N(创建顺序)排列 —— 不按状态重排,否则 #1 一旦完成就沉底,顺序乱。
  for (const t of ordered.slice(0, TASK_LIST_VISIBLE_LIMIT)) {
    lines.push(formatTaskEntryLine(t))
  }
  if (ordered.length > TASK_LIST_VISIBLE_LIMIT) {
    lines.push(`- 还有 ${ordered.length - TASK_LIST_VISIBLE_LIMIT} 项未显示`)
  }
  if (resolvedNote) {
    lines.push('')
    lines.push(resolvedNote)
  }
  return lines.join('\n')
}

/** 实时任务总览视口渲染:条目不超过 TASK_LIVE_VISIBLE_LIMIT 时完整按 #N 列出;
 * 超出时仿 Claude Code TUI 视口折叠 —— 优先保留进行中 → 待办 → 最近完成项,选中项仍按
 * #N 顺序展示,被挤出视口的早期完成项与溢出项在底部合并成一行「已折叠 N 项(…)」。 */
function renderTaskLiveBody(board: TaskBoardEntry[]): string {
  const ordered = sortTasksById(board.filter(t => t.status !== 'deleted'))
  const lines: string[] = [`**待办**: ${ordered.length} 项`]
  if (ordered.length <= TASK_LIVE_VISIBLE_LIMIT) {
    for (const t of ordered) lines.push(formatTaskEntryLine(t))
    return lines.join('\n')
  }
  const inProgress = ordered.filter(t => t.status === 'in_progress')
  const pending = ordered.filter(t => t.status === 'pending')
  const latestCompletedFirst = ordered.filter(t => t.status === 'completed').reverse()
  const prioritized = [...inProgress, ...pending, ...latestCompletedFirst].slice(0, TASK_LIVE_VISIBLE_LIMIT)
  const shownIds = new Set(prioritized.map(t => t.id))
  const shown = ordered.filter(t => shownIds.has(t.id))
  const folded = ordered.filter(t => !shownIds.has(t.id))
  for (const t of shown) lines.push(formatTaskEntryLine(t))
  const foldedSummary = summarizeStatusCounts(folded)
  lines.push(`- 已折叠 ${folded.length} 项${foldedSummary ? `（${foldedSummary}）` : ''}`)
  return lines.join('\n')
}

/**
 * Task 工具的面板:header 是本次操作名 + board 统计,body 是整个 board 的列表
 * 快照。与 codex TodoWrite 面板视觉一致 —— 无论这次是 Create/Update/Get,
 * 用户看到的都是"当前完整任务板 + 进度",而不是孤立的单条。session-tools.ts
 * 会让一次任务流程里的所有 Task 工具复用同一个面板(同一 element_id)。
 */
export function taskBoardElement(
  i: number,
  board: TaskBoardEntry[],
  op: TaskBoardOp,
  resolvedNote?: string,
): object {
  const toolName = OP_LABEL[op.name]
  const summary = summarizeTaskBoard(board)
  const headerText = `${op.status} 🔧 ${toolName}: ${summary}`
  return {
    tag: 'collapsible_panel',
    element_id: ELEMENTS.tool(i),
    header: { title: { tag: 'plain_text', content: headerText } },
    expanded: false,
    elements: [
      { tag: 'markdown', content: sanitizeMarkdownForCardKit(renderTaskBoardBody(board, resolvedNote)) },
    ],
  }
}

/** 任务板快照原位替换失败时的极简降级面板：只保留统计摘要与引导说明，不展开完整条目列表。 */
export function compactTaskBoardFallbackElement(
  i: number,
  board: TaskBoardEntry[],
  op: TaskBoardOp,
  resolvedNote?: string,
): object {
  const toolName = OP_LABEL[op.name]
  const summary = summarizeTaskBoard(board)
  const headerText = `${op.status} 🔧 ${toolName}: ${summary}`
  const lines = [`**待办**: ${summary}`]
  if (resolvedNote?.trim()) {
    lines.push(sanitizeMarkdownForCardKit(resolvedNote.trim().replace(/\s+/g, ' ').slice(0, 160)))
  }
  lines.push('_完整任务列表见卡片底部实时总览。_')
  return {
    tag: 'collapsible_panel',
    element_id: ELEMENTS.tool(i),
    header: { title: { tag: 'plain_text', content: headerText } },
    expanded: false,
    elements: [
      { tag: 'markdown', content: lines.join('\n\n') },
    ],
  }
}

/**
 * 实时任务总览面板(footer 正前常驻)。与 timeline 上的 taskBoardElement 并存:
 * 那个折叠、记录"每次 Task 工具调用时的 board 快照"(过程变更记录);这个展开、
 * 始终反映 board 最新态(实时总览),对齐 claude cli 底部常驻 todo。
 *
 * header 固定 "📋 任务总览 · 统计" —— 不挂操作名也不挂 ⏳/✅,因为它不代表某次
 * 工具调用,而是全局任务进度的持续视图。expanded=true 让用户不用点开就能看任务。
 * 条目较多时按 TASK_LIVE_VISIBLE_LIMIT 折叠早期完成项与溢出项。 */
export function taskBoardLiveElement(board: TaskBoardEntry[]): object {
  return {
    tag: 'collapsible_panel',
    element_id: ELEMENTS.taskBoardLive,
    header: { title: { tag: 'plain_text', content: `📋 任务总览 · ${summarizeTaskBoard(board)}` } },
    expanded: true,
    elements: [
      { tag: 'markdown', content: sanitizeMarkdownForCardKit(renderTaskLiveBody(board)) },
    ],
  }
}
