/**
 * Claude TaskCreate/Update/List/Get 的累积状态与卡片渲染。
 *
 * 结果优先读 SDK user 消息的 `tool_use_result`（原生 Output 对象，不是给模型看的文本）：
 * TaskCreate `{task:{id,subject}}`、TaskUpdate `{success,taskId,updatedFields,statusChange}`、
 * TaskList `{tasks:[{id,subject,status,owner,blockedBy}]}`、TaskGet `{task|null}`；缺失时退回
 * tool_result 文本（"Task #N created successfully: …"、TaskList 的 "#N [status] subject" 行等）。
 * TaskUpdate 兼容 taskId/id/task_id，缺失任务等待 Create/List/Get 补齐。
 *
 * 列表生命周期对齐 Claude Code（TasksV2，2.1.267 实读）：任务列表按原生会话 id 存放、跨 turn
 * 延续（SDK 的 fork 换了新会话 id，列表从空开始；原生只在 TUI 的“转后台”分叉里复制列表）；底部
 * 清单只在列表全部完成满 5 秒后清空（resetTaskList 删除任务并记下最大编号，之后的编号继续递增），
 * 从不按 turn 清空。SDK 模式下原生不跑这个清空，磁盘上的已完成任务会一直留在 TaskList 里，这里按
 * 记下的最大编号把它们当作已清空的旧列表。
 * session-tools.ts 在工具完成时应用更新，再渲染整个任务板。
 */

import { closeOpenMarkdownFence, sliceWholeCharacters } from '../markdown-code'
import { ELEMENTS } from './elements'

/** 待办列表在卡片里最多显示的条目数。整块待办是单个 markdown 元素，条目数不增加
 * 卡片元素数；上限按整卡约 30KB 的 JSON 预算与可读长度取值 —— 每条中文待办约 66
 * 字节，50 条约 3KB。Codex 的实时计划面板不做截断，这里也只在超长任务板上压缩。 */
export const TASK_LIST_VISIBLE_LIMIT = 50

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
): TaskBoardEntry[] {
  const result = structuredOutput(structured)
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
      // 原生在 SDK 模式下不清空列表,早先清空过的已完成任务还在快照里;已在板上的(重新打开过)照常更新。
      if (!known && isClearedTask(e, clearedThrough)) continue
      next.push(known
        ? {
            ...e,
            ...(e.activeForm === undefined && known.activeForm !== undefined ? { activeForm: known.activeForm } : {}),
            ...(e.description === undefined && known.description !== undefined ? { description: known.description } : {}),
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
    if (board.some(e => e.id === id)) {
      return board.map(e => e.id === id
        ? {
            ...e,
            ...(status ? { status } : {}),
            ...(newSubject ? { subject: newSubject } : {}),
            ...(typeof input?.activeForm === 'string' ? { activeForm: input.activeForm } : {}),
          }
        : e)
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
    if (!existing && isClearedTask({ id, subject, status: statusOf(t) ?? 'pending' }, clearedThrough)) return board
    const merged: TaskBoardEntry = {
      id,
      subject,
      description: typeof t?.description === 'string' ? t.description : existing?.description,
      activeForm: typeof t?.activeForm === 'string' ? t.activeForm : existing?.activeForm,
      status: statusOf(t) ?? existing?.status ?? 'pending',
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
    return board.map(e => e.id === key ? { ...e, id: key, subject, ...extra } : e)
  }
  return [...board, { id: key, subject, status: 'pending', ...extra }]
}

/** 原生 TUI(TasksV2 store)在列表全部完成后等多久清空:到点仍全部完成才 resetTaskList。 */
export const TASK_LIST_RESET_DELAY_MS = 5_000

/**
 * 会话里的 Claude 任务列表镜像。对齐原生:列表属于一个原生会话、跨 turn 延续,只在全部完成满
 * TASK_LIST_RESET_DELAY_MS 后清空;清空记下最大编号(原生 `.highwatermark`),编号不超过它的
 * 已完成任务视为旧列表,不再列出。
 */
export interface TaskListMirror {
  board: TaskBoardEntry[]
  /** 列表所属的原生会话 id;null = 还没和进程对上(此时任何会话都可以认领它)。 */
  listId: string | null
  /** 已清空的最大任务编号。 */
  clearedThrough: number
  /** 列表非空且全部完成的起始时刻(ms);有未完成或为空时为 null。 */
  allCompletedSince: number | null
  /** 清空时移走的任务(最近 TASK_LIST_CLEARED_KEEP 条)。SDK 模式下原生没删它们,模型仍可能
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

/**
 * 和进程的原生会话对齐。原生任务列表按会话 id 存放:同一会话(续接、重启后 resume)沿用;
 * 换成别的会话(新建、rs 续接别的会话、fk/bk 分叉出的新会话 id、进程内清空会话)就是另一份
 * 列表:有留存(`stored`,daemon 重启前或换走之前记下的)就接着用,没有从空开始,内容等原生的
 * TaskCreate/TaskList/TaskGet 结果补齐。还没认领的镜像:里面已有任务就直接归它,空的同样先看留存。
 * 会话 id 未知(新进程还没收到第一条输入)时不动。
 */
export function bindTaskList(
  mirror: TaskListMirror,
  sessionId: string | null,
  stored: (sessionId: string) => TaskListMirror | null = () => null,
): TaskListMirror {
  if (!sessionId || mirror.listId === sessionId) return mirror
  if (mirror.listId === null && mirror.board.length > 0) return { ...mirror, listId: sessionId }
  return stored(sessionId) ?? newTaskListMirror(sessionId)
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
  const cleared = [...mirror.cleared.filter(old => !visible.some(t => t.id === old.id)), ...visible]
    .slice(-TASK_LIST_CLEARED_KEEP)
  return { ...mirror, board: [], clearedThrough: highest, allCompletedSince: null, cleared }
}

/** 原生确认把一条已清空的任务改回未完成(SDK 模式下原生没删它):按归档里的主题放回清单,
 * 状态交给随后的 TaskUpdate 应用。只认结构化结果的 success,文本结果不足以确认。 */
function reopenClearedTask(mirror: TaskListMirror, call: { name: TaskToolName; input: any; structured?: unknown }): TaskListMirror {
  if (call.name !== 'TaskUpdate' || structuredOutput(call.structured)?.success !== true) return mirror
  const status = statusOf(call.input)
  if (status !== 'pending' && status !== 'in_progress') return mirror
  const id = taskIdOf(call.input)
  if (!id || mirror.board.some(t => t.id === id)) return mirror
  const archived = mirror.cleared.find(t => t.id === id)
  if (!archived) return mirror
  return { ...mirror, board: [...mirror.board, archived], cleared: mirror.cleared.filter(t => t.id !== id) }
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
    : applyTaskTool(settled.board, call.name, call.input, call.output, call.structured, settled.clearedThrough)
  const visible = visibleTasks(board)
  const allCompleted = visible.length > 0 && visible.every(t => t.status === 'completed')
  const allCompletedSince = allCompleted ? settled.allCompletedSince ?? now : null
  if (board === settled.board && allCompletedSince === settled.allCompletedSince) return settled
  return { ...settled, board, allCompletedSince }
}

/** 渲染当前 board 的统计摘要,用作面板 header —— 与 codex TodoWrite 的
 * summarizeTodoInput 输出格式对齐("N 项 · 进行中 X · 待办 Y")。 */
export function summarizeTaskBoard(board: TaskBoardEntry[]): string {
  const visible = board.filter(t => t.status !== 'deleted')
  if (visible.length === 0) return '空'
  const counts = new Map<string, number>()
  for (const t of visible) {
    const label = STATUS_LABEL[t.status]
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  // 固定顺序:进行中 → 待办 → 完成,让进度一眼可读。
  const order = ['进行中', '待办', '完成']
  const summary = order
    .map(label => counts.has(label) ? `${label} ${counts.get(label)}` : '')
    .filter(Boolean)
    .join(' · ')
  return `${visible.length} 项${summary ? ` · ${summary}` : ''}`
}

function renderTaskBoardBody(board: TaskBoardEntry[], resolvedNote?: string): string {
  const visible = board.filter(t => t.status !== 'deleted')
  const lines: string[] = [`**待办**: ${visible.length} 项`]
  // 始终按 #N(创建顺序)排列 —— 不按状态重排,否则 #1 一旦完成就沉底,顺序乱。
  const numId = (id: string): number => {
    const n = parseInt(id, 10)
    return Number.isNaN(n) ? Number.MAX_SAFE_INTEGER : n
  }
  const ordered = [...visible].sort((a, b) => {
    const d = numId(a.id) - numId(b.id)
    return d !== 0 ? d : a.id.localeCompare(b.id)
  })
  for (const t of ordered.slice(0, TASK_LIST_VISIBLE_LIMIT)) {
    const emoji = STATUS_EMOJI[t.status]
    // 进行中时优先用 activeForm(更"正在进行"的语气),其余用 subject。
    const content = (t.status === 'in_progress' && t.activeForm) ? t.activeForm : t.subject
    lines.push(taskListLine(`- ${emoji} `, content || '(空)'))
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
      { tag: 'markdown', content: renderTaskBoardBody(board, resolvedNote) },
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
 * body 复用 renderTaskBoardBody,与 timeline 面板视觉一致(同 emoji/排序/截断)。 */
export function taskBoardLiveElement(board: TaskBoardEntry[]): object {
  return {
    tag: 'collapsible_panel',
    element_id: ELEMENTS.taskBoardLive,
    header: { title: { tag: 'plain_text', content: `📋 任务总览 · ${summarizeTaskBoard(board)}` } },
    expanded: true,
    elements: [
      { tag: 'markdown', content: renderTaskBoardBody(board) },
    ],
  }
}
