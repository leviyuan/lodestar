/** Native task state and compact rows for the main conversation card.
 * Children are visible on start; ordinary foreground commands stay in pending
 * until the backend marks them backgrounded or the main thread advances.
 */

import type {
  BgTaskStartedEvent,
  BgTaskProgressEvent,
  BgTaskUpdatedEvent,
  BgTaskSettledEvent,
  BgTaskStatus,
} from '../claude-agent-process'
import { sliceWholeCharacters } from '../markdown-code'
import { escapeInlineMarkdown } from './account-usage'
import { ELEMENTS, sanitizeMarkdownForCardKit } from './elements'
import { formatDuration } from './duration'
import { claudeModelDisplayName } from './model-refusal'
import { shellCommandDescription } from './shell-command'
import { agentCardTaskKindLabel, agentCardTaskKindName, type AgentCardTaskKind } from './task-kind'
import {
  boundedResultBytes, cardJsonBytes, compactTaskContent,
  TASK_ERROR_PREVIEW_BYTES, TASK_MIN_PREVIEW_BYTES, TASK_PANEL_MAX_BYTES, TASK_RESULT_PREVIEW_BYTES,
} from './task-content'

export type { BgTaskStatus }

/** 后台任务种类,归一化自 SDK task_type + subagent_type 推断。 */
export type BgTaskType = 'subagent' | 'shell' | 'monitor' | 'workflow' | 'unknown'

/** 一条后台任务的累积视图,session 以 task_id 为 key 维护一份数组。 */
export interface BgTaskEntry {
  id: string
  /** Stable presentation identity, retained when the SDK supplies its task/tool ids. */
  displayId?: string
  toolUseId?: string
  type: BgTaskType
  description: string
  /** 任务标题(启动那刻的说明),行标题只用它;进度只更新 description。 */
  title?: string
  /** 后端报告的任务模型。普通后台命令可能没有模型。 */
  model?: string
  /** 子代理自己的推理档位，可能在模型名之后才上报。 */
  effort?: string
  subagentType?: string
  workflowName?: string
  /** 子代理的任务正文，启动时未知的可以后补。 */
  prompt?: string
  status: BgTaskStatus
  /** 任务启动时刻(ms) —— 算运行时长的起点。 */
  startedAt: number
  usage?: { total_tokens: number; tool_uses: number; duration_ms: number }
  lastToolName?: string
  summary?: string
  error?: string
  isBackgrounded?: boolean
  /** SDK 明确声明为前台阻塞执行（is_backgrounded: false），主线程推进时不误提升为后台，仅允许 task_updated 显式后台化。 */
  explicitForeground?: boolean
  /** 常驻后台进程或监控器（不预期随当前任务结束自行退出，没有人在等它）。 */
  daemon?: boolean
  /** 子 Agent 结束了一轮、在等它自己启动的后台工作（Claude：原生之后会唤醒它，同一任务再次汇报）：
   *  任务没有结束，行保持运行中；它剩下的工作是一条可能不会结束的后台命令。 */
  waiting?: boolean
  /** 终态时刻(ms);终态时长 = endTime - startedAt。 */
  endTime?: number
  /** 子 agent 逐步工具调用(按 parent_tool_use_id 归属),trim 到最近 ~1000 字。 */
  steps: BgTaskStep[]
}

/** 一步工具调用的简述(tool_use 到达时建,tool_result 到达时回填结果)。 */
export interface BgTaskStep {
  /** 关联的 tool_use id —— tool_result 到达时按它回填结果摘要到同一 step。 */
  toolUseId: string
  tool: string
  /** 单行简述:`工具 输入摘要` 或 `工具 输入摘要 → 结果摘要`(result 回填后)。 */
  brief: string
}

/** 后台任务累积库 —— 双池结构,session 以此为单一可变状态。
 *  - active:已确认后台(workflow/monitor 白名单,或收到 is_backgrounded:true 提升),
 *    驱动主卡的后台任务行。
 *  - pending:观察池。尚未确认后台化的普通命令,
 *    不渲染;等 task_updated.is_backgrounded=true 提升到 active,或 task_settled 时丢弃。 */
export interface BgStore {
  active: BgTaskEntry[]
  pending: BgTaskEntry[]
}

/** 空库 —— session 初始化 / settle 后复位用。 */
export function emptyBgStore(): BgStore {
  return { active: [], pending: [] }
}

export const BG_ELEMENTS = {
  migrated: 'bg_migrated',
} as const

/** 旧卡上的未完成项迁到群尾新卡后留下的说明，避免共享卡变成空消息。 */
export function backgroundMigratedElement(): object {
  return {
    tag: 'markdown',
    element_id: BG_ELEMENTS.migrated,
    content: '↪ 未完成任务已迁至对话末尾的最新卡片',
  }
}

// ── 归一化 / 判定 ────────────────────────────────────────────────────

/** 任务卡与 hi/bl 计数共用的种类判定(含 SDK `background_tasks_changed` 电平条目)。 */
export function bgTaskTypeOf(taskType?: string, subagentType?: string): BgTaskType {
  // SDK 实测 task_type 带 local_ 前缀:local_agent / local_bash / local_workflow。
  const t = taskType ?? ''
  if (t === 'agent' || t === 'subagent' || t === 'local_agent' || t === 'in_process_teammate' || t === 'remote_agent') return 'subagent'
  if (t === 'shell' || t === 'local_bash' || t === 'local_shell') return 'shell'
  if (t === 'monitor' || t === 'local_monitor' || t === 'monitor_mcp' || t === 'monitor_ws') return 'monitor'
  if (t === 'workflow' || t === 'local_workflow') return 'workflow'
  if (subagentType) return 'subagent'
  return 'unknown'
}

/** 天生后台的 task_type:workflow / monitor 在 SDK 里是 fire-and-forget 后台执行
 *  模型。子 Agent 无论前台还是后台都展示；普通命令先进入 pending 观察池。 */
function isInherentlyBackground(type: BgTaskType): boolean {
  return type === 'workflow' || type === 'monitor'
}

/** 终态:不再变化,不再占活跃计数。running / pending / paused 都算活跃。 */
export function isBgTerminal(t: BgTaskEntry): boolean {
  return t.status === 'completed' || t.status === 'failed' || t.status === 'killed'
}

/** 是否还有活跃任务。 */
export function hasActiveBgTask(tasks: BgTaskEntry[]): boolean {
  return tasks.some(t => !isBgTerminal(t))
}

/** 还在跑、用户在等它结束的后台工作：不含 Codex 停泊待续输入（paused）的子 Agent 和按设计持续运行的常驻任务
 *  （daemon 或 monitor）。会话空闲时进程意外退出，据此判断用户是否还在等结果。 */
export function isAwaitedBgTask(t: BgTaskEntry): boolean {
  return !isBgTerminal(t) && t.status !== 'paused' && t.daemon !== true && t.type !== 'monitor'
}

// ── 累积器(纯函数,不可变更新;now 默认 Date.now()) ────────────────────

function singleLine(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') || undefined : undefined
}

function taskText(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

export function applyBgTaskStarted(
  store: BgStore,
  e: BgTaskStartedEvent,
  now: number = Date.now(),
): BgStore {
  const type = bgTaskTypeOf(e.task_type, e.subagent_type)
  const daemon = e.daemon === true || type === 'monitor'
  const confirmedBackground = e.is_backgrounded === true || isInherentlyBackground(type)
  const explicitForeground = e.is_backgrounded === false && !isInherentlyBackground(type)
  // A native Agent/Task tool can precede the SDK's task id. Its tool_use_id
  // keeps that same panel and accumulated steps when the real id arrives.
  const matches = (t: BgTaskEntry): boolean => t.id === e.task_id
    || !!e.tool_use_id && t.toolUseId === e.tool_use_id
  const inActive = store.active.some(matches)
  const inPending = store.pending.some(matches)
  // 已知 task 补全字段；新确认的子 Agent 或显式后台任务直接展示。
  if (inActive || inPending) {
    const patchField = (t: BgTaskEntry): BgTaskEntry => ({
      ...t,
      ...(isBgTerminal(t) ? {
        status: 'running' as const, startedAt: now, endTime: undefined,
        summary: undefined, error: undefined, usage: undefined, steps: [],
        isBackgrounded: confirmedBackground ? true : undefined,
        explicitForeground: explicitForeground ? true : undefined,
        daemon: daemon || undefined,
      } : {
        ...(confirmedBackground
          ? { isBackgrounded: true, explicitForeground: undefined }
          : explicitForeground
            ? { explicitForeground: true }
            : {}),
        ...(e.daemon !== undefined ? { daemon: e.daemon } : daemon ? { daemon: true } : {}),
      }),
      // 新的一次运行开始：等待结束，行回到正在执行。
      waiting: undefined,
      id: e.task_id,
      type: type === 'unknown' ? t.type : type,
      toolUseId: e.tool_use_id ?? t.toolUseId,
      description: e.description || t.description,
      // started is the task's identity (including late 补名); progress never
      // touches the title, so the row keeps naming the task.
      title: e.description || t.title || t.description,
      model: singleLine(e.model) ?? t.model,
      effort: singleLine(e.effort) ?? (isBgTerminal(t) ? undefined : t.effort),
      subagentType: e.subagent_type ?? t.subagentType,
      workflowName: e.workflow_name ?? t.workflowName,
      // 同一运行的 SDK 补报可以为空。任务 ID 复用时不能把上一轮的指令当成新任务。
      prompt: taskText(e.prompt) ?? (isBgTerminal(t) ? undefined : t.prompt),
    })
    if (inPending && (type === 'subagent' || confirmedBackground)) return {
      active: [...store.active, ...store.pending.filter(matches).map(patchField)],
      pending: store.pending.filter(t => !matches(t)),
    }
    return {
      active: inActive ? store.active.map(t => matches(t) ? patchField(t) : t) : store.active,
      pending: inPending ? store.pending.map(t => matches(t) ? patchField(t) : t) : store.pending,
    }
  }
  // 子 Agent、workflow、monitor 与显式后台任务直接展示；普通前台命令先观察。
  const entry: BgTaskEntry = {
    id: e.task_id,
    displayId: e.tool_use_id ?? e.task_id,
    toolUseId: e.tool_use_id,
    type,
    description: e.description,
    title: e.description,
    model: singleLine(e.model),
    effort: singleLine(e.effort),
    subagentType: e.subagent_type,
    workflowName: e.workflow_name,
    prompt: taskText(e.prompt),
    status: 'running',
    startedAt: now,
    steps: [],
    ...(confirmedBackground ? { isBackgrounded: true } : explicitForeground ? { explicitForeground: true } : {}),
    ...(daemon ? { daemon: true } : {}),
  }
  return type === 'subagent' || confirmedBackground
    ? { active: [...store.active, entry], pending: store.pending }
    : { active: store.active, pending: [...store.pending, entry] }
}

export function applyBgTaskProgress(store: BgStore, e: BgTaskProgressEvent): BgStore {
  const inActive = store.active.some(t => t.id === e.task_id)
  const inPending = store.pending.some(t => t.id === e.task_id)
  if (!inActive && !inPending) return store
  const patchField = (t: BgTaskEntry): BgTaskEntry => ({
    ...t,
    // `description` is the live detail; the row header reads `title`, captured
    // when the task started, so progress cannot rename the task.
    description: e.description ?? t.description,
    subagentType: e.subagent_type ?? t.subagentType,
    usage: e.usage ?? t.usage,
    lastToolName: e.last_tool_name ?? t.lastToolName,
    summary: e.summary ?? t.summary,
    status: t.status === 'pending' ? 'running' : t.status,
  })
  return {
    active: inActive ? store.active.map(t => t.id === e.task_id ? patchField(t) : t) : store.active,
    pending: inPending ? store.pending.map(t => t.id === e.task_id ? patchField(t) : t) : store.pending,
  }
}

export function applyBgTaskUpdated(store: BgStore, e: BgTaskUpdatedEvent): BgStore {
  const idxPending = store.pending.findIndex(t => t.id === e.task_id)
  const p = e.patch
  const updatedText = (t: BgTaskEntry) => ({
    // 标题补报时一并替换启动占位，保留已独立更新的进度。
    description: p.description ?? (t.description === t.title ? p.title : undefined) ?? t.description,
    title: p.title ?? t.title,
    prompt: taskText(p.prompt) ?? t.prompt,
    model: singleLine(p.model) ?? t.model,
    effort: singleLine(p.effort) ?? t.effort,
  })
  // 前台 task 被后台化(is_backgrounded:true) —— 提升到 active,带 steps。
  // 「观察池 → 入卡」的唯一路径。SDK 触发:Ctrl+B / background_tasks 控制请求 /
  // background:true 子 agent 被标记后台。
  if (p.is_backgrounded === true && idxPending >= 0) {
    const entry = store.pending[idxPending]
    const promoted: BgTaskEntry = {
      ...entry,
      isBackgrounded: true,
      explicitForeground: undefined,
      ...(p.daemon !== undefined ? { daemon: p.daemon } : {}),
      ...(p.waiting !== undefined ? { waiting: p.waiting || undefined } : {}),
      status: p.status ?? entry.status,
      ...updatedText(entry),
      error: p.error ?? entry.error,
      endTime: p.end_time ?? entry.endTime,
    }
    return {
      active: [...store.active, promoted],
      pending: store.pending.filter(t => t.id !== e.task_id),
    }
  }
  const inActive = store.active.some(t => t.id === e.task_id)
  const inPending = idxPending >= 0
  // 已在 active 的非提升 patch(status/error 等),或已在 pending 的 patch(不提升)。
  if (inActive || inPending) {
    const terminalPatch = p.status === 'completed' || p.status === 'failed' || p.status === 'killed'
    const patchField = (t: BgTaskEntry): BgTaskEntry => ({
      ...t,
      status: p.status ?? t.status,
      ...updatedText(t),
      error: p.error ?? t.error,
      isBackgrounded: p.is_backgrounded ?? t.isBackgrounded,
      ...(p.is_backgrounded === true ? { explicitForeground: undefined } : {}),
      ...(p.daemon !== undefined ? { daemon: p.daemon } : {}),
      // 终态不再是等待；等待中的行还没结束，之前随“本轮结束”记下的结束时刻作废。
      ...(terminalPatch ? { waiting: undefined } : p.waiting !== undefined ? { waiting: p.waiting || undefined } : {}),
      endTime: p.waiting === true && !terminalPatch ? undefined : p.end_time ?? t.endTime,
    })
    return {
      active: inActive ? store.active.map(t => t.id === e.task_id ? patchField(t) : t) : store.active,
      pending: inPending ? store.pending.map(t => t.id === e.task_id ? patchField(t) : t) : store.pending,
    }
  }
  // 未知 task:no-op。没 started 也没后台化信号的 task 不凭空入卡(no-fallback)。
  return store
}

/** 主线程推进信号(新的主线程 tool_use / 新的 assistant 段定稿)到达:pending 观察
 *  池里的 task 都没在阻塞主线程(主 agent 还在往前走) —— 判为后台,提升入 active。
 *  控制流事实判据,不依赖 SDK 回传 is_backgrounded:run_in_background 的 Bash、
 *  后台子 agent 都靠它入卡。前台 task 不会被误提 —— 它的 task_settled 先于主线程
 *  下一个动作到达,pending 已清空。 */
export function promotePendingOnAdvance(store: BgStore): BgStore {
  if (store.pending.length === 0) return store
  const toPromote = store.pending.filter(t => t.explicitForeground !== true)
  if (toPromote.length === 0) return store
  return {
    active: [...store.active, ...toPromote.map(t => ({ ...t, isBackgrounded: true, explicitForeground: undefined }))],
    pending: store.pending.filter(t => t.explicitForeground === true),
  }
}

export function applyBgTaskSettled(
  store: BgStore,
  e: BgTaskSettledEvent,
  now: number = Date.now(),
): BgStore {
  const mapped: BgTaskStatus = e.status === 'completed' ? 'completed'
    : e.status === 'failed' ? 'failed'
    : 'killed'
  // 前台 task 结算,从未后台化 —— 不进卡,直接从观察池丢。这是治「随便跑个命令就
  // 冒一项」的关键:前台命令从 pending 移除,不进 active 不渲染。
  if (store.pending.some(t => t.id === e.task_id)) {
    return { active: store.active, pending: store.pending.filter(t => t.id !== e.task_id) }
  }
  // 在 active:结算成墓碑(终态任务留在卡里显示「用时/失败 Ns」)。
  if (store.active.some(t => t.id === e.task_id)) {
    return {
      active: store.active.map(t => t.id === e.task_id
        ? { ...t, status: mapped, waiting: undefined, usage: e.usage ?? t.usage, summary: e.summary ?? t.summary, endTime: t.endTime ?? now }
        : t),
      pending: store.pending,
    }
  }
  // 未知 task 终态:no-op。漏接 started 的前台命令结算不该冒充后台任务(no-fallback)。
  return store
}

// ── 子 agent 逐步工具调用(parent_tool_use_id 关联) ────────────────────

const STEP_CHAR_BUDGET = 1000

/** 从最新 step 往回累加 brief 长度,超出 budget 丢最旧的 —— 保留最新的 ~1000 字过程。 */
function trimSteps(steps: BgTaskStep[]): BgTaskStep[] {
  let total = 0
  let keepFrom = 0
  for (let i = steps.length - 1; i >= 0; i--) {
    total += steps[i].brief.length + 5
    if (total > STEP_CHAR_BUDGET) { keepFrom = i + 1; break }
  }
  return keepFrom === 0 ? steps : steps.slice(keepFrom)
}

function briefInput(name: string, input: any): string {
  const s = (x: unknown): string => typeof x === 'string' ? x : ''
  switch (name) {
    // 与主卡工具面板共用 shell-command 解析:Windows PowerShell 包装 / desc 注释
    // 统一剥掉,steps 里显示中文说明而非 powershell.exe 路径。
    case 'Bash': return shellCommandDescription(s(input?.command)) || '(空命令)'
    case 'Read': return s(input?.file_path)
    case 'Edit': return s(input?.file_path)
    case 'Write': return s(input?.file_path)
    case 'Grep': return `"${s(input?.pattern)}" in ${s(input?.path ?? '.')}`
    case 'Glob': return `"${s(input?.pattern)}"`
    case 'Task': return s(input?.description)
    case 'WebSearch': return `"${s(input?.query)}"`
    default: return JSON.stringify(input ?? {}).replace(/\s+/g, ' ').slice(0, 60)
  }
}

function briefResult(content: unknown, isError: boolean): string {
  // DSH and MCP can return content blocks; the shared process contract also
  // permits plain text and structured values. Match the main tool-card path.
  const output = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block: any) => typeof block?.text === 'string' ? block.text : JSON.stringify(block)).join('\n')
      : JSON.stringify(content)
  const c = (output ?? 'MISS').replace(/\s+/g, ' ').trim()
  return isError ? `❌ ${c.slice(0, 80)}` : c.slice(0, 80)
}

/** tool_use 到达:parent_tool_use_id 匹配的 task 追加一步(无结果)。主线程工具
 *  (parentToolUseId 为 null/undefined)或无归属 task 跳过 —— 返回原 store 引用。
 *  两池同时按归属累积；子 Agent 在 active，观察池中的任务提升时保留 steps。 */
export function applyBgToolUse(
  store: BgStore,
  parentToolUseId: string | null | undefined,
  toolUseId: string,
  name: string,
  input: any,
): BgStore {
  if (!parentToolUseId) return store
  const inActive = store.active.some(t => t.toolUseId === parentToolUseId)
  const inPending = store.pending.some(t => t.toolUseId === parentToolUseId)
  if (!inActive && !inPending) return store
  const acc = (tasks: BgTaskEntry[]): BgTaskEntry[] => tasks.map(t => t.toolUseId === parentToolUseId
    ? { ...t, steps: trimSteps([...t.steps, { toolUseId, tool: name, brief: `${name} ${briefInput(name, input)}`.trim() }]) }
    : t)
  return {
    active: inActive ? acc(store.active) : store.active,
    pending: inPending ? acc(store.pending) : store.pending,
  }
}

/** Codex 子 agent 过程步骤(按 thread_id 直接归属,codex 无 parent_tool_use_id):
 *  started 追加一步,completed 按 item_id 回填结果段。双池同查。 */
export function applySubagentStep(
  store: BgStore,
  threadId: string,
  itemId: string,
  tool: string,
  phase: 'started' | 'completed',
  brief: string,
): BgStore {
  const inActive = store.active.some(t => t.id === threadId)
  const inPending = store.pending.some(t => t.id === threadId)
  if (!inActive && !inPending) return store
  const acc = (tasks: BgTaskEntry[]): BgTaskEntry[] => tasks.map(t => {
    if (t.id !== threadId) return t
    if (phase === 'started') {
      return { ...t, steps: trimSteps([...t.steps, { toolUseId: itemId, tool, brief: `${tool} ${brief}`.trim() }]) }
    }
    // completed:同 item 的 step 追加结果段;item 无对应 step(漏 started)则补一步。
    let matched = false
    const steps = t.steps.map(s => {
      if (matched || s.toolUseId !== itemId) return s
      matched = true
      return { ...s, brief: brief ? `${s.brief} ${brief}` : s.brief }
    })
    if (!matched && brief) steps.push({ toolUseId: itemId, tool, brief: `${tool} ${brief}`.trim() })
    return { ...t, steps: trimSteps(steps) }
  })
  return {
    active: inActive ? acc(store.active) : store.active,
    pending: inPending ? acc(store.pending) : store.pending,
  }
}

/** tool_result 到达:按 tool_use_id 回填结果摘要到对应 step(同 task 内)。
 *  同 applyBgToolUse,active/pending 双池都处理;无归属 task 返回原 store 引用。 */
export function applyBgToolResult(
  store: BgStore,
  parentToolUseId: string | null | undefined,
  toolUseId: string,
  content: unknown,
  isError: boolean,
): BgStore {
  if (!parentToolUseId) return store
  const inActive = store.active.some(t => t.toolUseId === parentToolUseId)
  const inPending = store.pending.some(t => t.toolUseId === parentToolUseId)
  if (!inActive && !inPending) return store
  const acc = (tasks: BgTaskEntry[]): BgTaskEntry[] => tasks.map(t => {
    if (t.toolUseId !== parentToolUseId) return t
    let matched = false
    const steps = t.steps.map(s => {
      if (matched || s.toolUseId !== toolUseId) return s
      matched = true
      return { ...s, brief: `${s.brief} → ${briefResult(content, isError)}` }
    })
    return { ...t, steps: trimSteps(steps) }
  })
  return {
    active: inActive ? acc(store.active) : store.active,
    pending: inPending ? acc(store.pending) : store.pending,
  }
}

// ── 渲染 ─────────────────────────────────────────────────────────────

const TYPE_LABEL: Record<BgTaskType, string> = {
  subagent: '子 Agent',
  shell: '后台命令',
  monitor: '监控',
  workflow: '工作流',
  unknown: '任务',
}

/** 任务行标题的状态前缀：[图标, 说明]。后台进程的图标与「进行中」同为 ⏳，标题里只写一次。 */
const TASK_STATE_LABEL: Readonly<Record<string, readonly [string, string]>> = {
  running: ['⏳', '正在执行'],
  pending: ['⏳', '等待执行'],
  paused: ['⏸️', '已暂停'],
  completed: ['✅', '完成'],
  failed: ['❌', '失败'],
  killed: ['🛑', '已终止'],
}

/** 子 Agent 停下来等它自己启动的后台工作：没有结束，也没有在执行。 */
const WAITING_STATE_LABEL: readonly [string, string] = ['⏳', '等待自己的后台任务']

/** 子代理与后台进程共用主卡的折叠面板，分开计数。 */
export function backgroundTaskKind(t: BgTaskEntry): AgentCardTaskKind {
  return t.type === 'subagent' ? 'subagent' : 'background'
}

const FOOTER_BUCKETS = [
  { limit: 30_000, label: '<30s' },
  { limit: 60_000, label: '<1m' },
  { limit: 180_000, label: '<3m' },
  { limit: 300_000, label: '<5m' },
  { limit: 600_000, label: '<10m' },
]

/** 活跃 footer 的耗时展示模式。
 *  - `bucket`: 粗档位 (`<30s`/`<1m`/…)，只在档位边界 push（默认，省飞书配额）
 *  - `second`: 按时长选择单位并每秒 push;超 10m 后改 5m 档位(见 liveElapsed) */
export type LiveElapsedMode = 'bucket' | 'second'

/** second 模式下 footer 前 10m 按 1s tick(对齐旧 FOOTER_STATUS_TICK_MS)。 */
export const LIVE_ELAPSED_SECOND_FOOTER_TICK_MS = 1000

/** second 模式超 10m 后切粗档位,治「等用户答 AskUserQuestion 时 footer 无限按秒计到
 *  隔夜 / 一两天」——前 10m 仍按秒,之后只在 5m 边界 push 一次(10m+ / 15m+ / 20m+…)。
 *  颗粒度 5m(细于 bucket 的 10m):second 本就是「想看精确」,超 10m 后也不宜一下跳太粗。*/
const SECOND_BUCKET_BASE_MS = 600_000
const SECOND_BUCKET_STEP_MS = 300_000

/** 相对时长档位:<30s / <1m / <3m / <5m / <10m,超过 10m 后每 10 分钟一档(10m+、20m+…)。
 *  返回当前档位标签 + 到下一档位边界的毫秒数。footer 用粗粒度档位
 *  代替秒数;满 1h 后用小时。更新只发生在档位边界,不是每秒 tick。*/
export function elapsedBucket(elapsedMs: number): { label: string; nextDelayMs: number } {
  const ms = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0
  for (const b of FOOTER_BUCKETS) {
    if (ms < b.limit) return { label: b.label, nextDelayMs: b.limit - ms }
  }
  const step = 600_000
  const idx = Math.floor((ms - 600_000) / step)
  const nextBoundary = 600_000 + (idx + 1) * step
  return { label: `${formatDuration((idx + 1) * 600, 'down')}+`, nextDelayMs: nextBoundary - ms }
}

/**
 * Live elapsed for main conversation footers.
 * `bucket` → coarse label + delay to next boundary;
 * `second` → single-unit label + 1s delay for the first 10m, then 5m buckets.
 */
export function liveElapsed(
  elapsedMs: number,
  mode: LiveElapsedMode = 'bucket',
): { label: string; nextDelayMs: number } {
  if (mode === 'second') {
    const ms = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0
    // 超 10m 不再按秒:改 5m 颗粒度档位 10m+ / 15m+ / 20m+…,只在 5m 边界 push。
    if (ms >= SECOND_BUCKET_BASE_MS) {
      const idx = Math.floor((ms - SECOND_BUCKET_BASE_MS) / SECOND_BUCKET_STEP_MS)
      const nextBoundary = SECOND_BUCKET_BASE_MS + (idx + 1) * SECOND_BUCKET_STEP_MS
      return { label: `${formatDuration((10 + idx * 5) * 60, 'down')}+`, nextDelayMs: nextBoundary - ms }
    }
    return {
      label: formatDuration(Math.floor(ms / 1000)),
      nextDelayMs: LIVE_ELAPSED_SECOND_FOOTER_TICK_MS,
    }
  }
  return elapsedBucket(elapsedMs)
}

function ownerOf(t: BgTaskEntry): string {
  return t.subagentType ?? t.workflowName ?? TYPE_LABEL[t.type]
}

function taskDuration(t: BgTaskEntry, now: number): string {
  if (!isBgTerminal(t)) return formatDuration(Math.max(0, Math.floor((now - t.startedAt) / 1000)))
  if (t.usage?.duration_ms) return formatDuration(t.usage.duration_ms / 1000)
  if (t.endTime != null) return formatDuration((t.endTime - t.startedAt) / 1000)
  return t.usage?.duration_ms === 0 ? '0s' : 'MISS'
}

function renderDetailBody(t: BgTaskEntry, now: number): string {
  const kind = backgroundTaskKind(t)
  const terminal = isBgTerminal(t)
  // 类别用图标，具体任务类型（后台命令 / 监控 / 工作流）仍写中文；与类别同名时不再重复。
  const kindLabel = agentCardTaskKindLabel(kind)
  const kindName = agentCardTaskKindName(kind)
  const typeLabel = TYPE_LABEL[t.type]
  const metadata = [
    `**${kindLabel}${typeLabel !== kindName ? ` · ${typeLabel}` : ''}**`,
    ownerOf(t) !== typeLabel ? ownerOf(t) : '',
    t.model ? `模型 ${t.model}` : t.type === 'subagent' ? '模型 MISS' : '',
    t.type === 'subagent' ? `推理强度 ${t.effort || 'MISS'}` : '',
    `${terminal ? '用时' : '已用'} ${taskDuration(t, now)}`,
  ].filter(Boolean).join(' · ')
  // description 会随进度变化。详情优先展示实际任务正文，缺失时仍保留启动时的说明。
  const description = taskText(t.description)
  const title = taskText(t.title) ?? description
  const task = taskText(t.prompt) ?? title ?? '说明 MISS'
  const progress = description && description !== title && description !== task && description !== t.summary
    ? description : undefined
  // 结果与失败原因按卡片 JSON 字节截断，与委派 run 共用预算：原因最多 6000 字节，结果用 20000 的其余部分。
  const error = t.error ? boundedResultBytes(t.error, TASK_ERROR_PREVIEW_BYTES) : ''
  const body = (resultBytes: number): string => {
    const lines = [metadata]
    if (t.usage) {
      const usage = [
        Number.isSafeInteger(t.usage.tool_uses) && t.usage.tool_uses >= 0 ? `工具 ${t.usage.tool_uses} 次` : '',
        Number.isSafeInteger(t.usage.total_tokens) && t.usage.total_tokens >= 0 ? `${t.usage.total_tokens} tokens` : '',
      ].filter(Boolean)
      if (usage.length) lines.push(usage.join(' · '))
    }
    lines.push('', '**任务说明**', compactTaskContent(task))
    if (error) lines.push('', `⚠ ${error}`)
    if (terminal) {
      if (t.summary && t.summary !== t.error) lines.push('', '**结果**', boundedResultBytes(t.summary, resultBytes))
    } else if (progress || t.summary) {
      lines.push('', '**进度**')
      if (progress) lines.push(compactTaskContent(progress))
      if (t.summary) lines.push(compactTaskContent(t.summary))
    }
    if (t.steps.length) {
      lines.push('', '**最近动作**')
      for (const step of t.steps.slice(-3)) lines.push(`- ${step.brief}`)
    } else if (t.lastToolName) {
      lines.push('', `最近动作：${t.lastToolName}`)
    }
    return sanitizeMarkdownForCardKit(lines.join('\n'))
  }
  const resultBytes = TASK_RESULT_PREVIEW_BYTES - cardJsonBytes(error)
  const content = body(resultBytes)
  // 转义、任务说明与最近动作可能超出结果预算，另给独立卡片的标题、预览及结构预留空间。
  const bodyBytes = TASK_PANEL_MAX_BYTES - 1_024
  const over = cardJsonBytes(content) - bodyBytes
  if (over <= 0) return content
  const reduced = body(Math.max(TASK_MIN_PREVIEW_BYTES, resultBytes - over))
  return boundedResultBytes(reduced, bodyBytes, undefined, '任务详情过长，已截断。')
}

function shortLabel(text: string, length: number): string {
  return text.length <= length ? text : `${sliceWholeCharacters(text, length - 1)}…`
}

export function backgroundTaskSummary(t: BgTaskEntry): string {
  const kindLabel = agentCardTaskKindLabel(backgroundTaskKind(t))
  const [stateEmoji, stateText] = t.waiting === true && !isBgTerminal(t)
    ? WAITING_STATE_LABEL
    : TASK_STATE_LABEL[t.status] ?? ['⏳', '运行中']
  // 后台进程的图标就是「进行中」的 ⏳：同一个图标只写一次，避免 `⏳ ⏳正在执行`。
  const status = stateEmoji === kindLabel ? `${kindLabel}${stateText}` : `${stateEmoji} ${kindLabel}${stateText}`
  const description = (t.title || t.description).replace(/\s+/g, ' ').trim() || '说明 MISS'
  return `${status} · ${shortLabel(description, 40)}`
}

function detailButton(text: string, detailId: string): object {
  return {
    tag: 'button', type: 'primary_text', size: 'tiny',
    text: { tag: 'plain_text', content: text },
    behaviors: [{ type: 'callback', value: { kind: 'background_detail', detail_id: detailId } }],
  }
}

const ROW_STATUS: Record<BgTaskStatus, readonly [string, string]> = {
  running: ['执行中', 'blue'],
  pending: ['待执行', 'orange'],
  paused: ['已暂停', 'orange'],
  completed: ['已完成', 'green'],
  failed: ['失败', 'red'],
  killed: ['已终止', 'grey'],
}

/** Keep the task name prominent. The compact status line leaves the time
 * visible even when a narrow client has to wrap a long model name. */
function backgroundTaskRow(task: BgTaskEntry, detailId: string, now: number): object {
  const icon = agentCardTaskKindLabel(backgroundTaskKind(task))
  const title = shortLabel(singleLine(task.title) ?? singleLine(task.description) ?? '说明 MISS', 60)
  const [state, color] = task.waiting && !isBgTerminal(task)
    ? ['等待后台', 'orange'] : ROW_STATUS[task.status] ?? ['运行中', 'blue']
  const model = task.model ? shortLabel(claudeModelDisplayName(task.model), 18)
    : task.type === 'subagent' ? '模型 MISS' : TYPE_LABEL[task.type]
  const settings = task.type === 'subagent' && (task.model || task.effort)
    ? `${model}/${shortLabel(task.effort || 'MISS', 16)}` : model
  const meta = `<font color='${color}'>● ${state}</font><font color='grey'> · ${taskDuration(task, now)} · ${escapeInlineMarkdown(settings)}</font>`
  return {
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: '4px',
    columns: [
      {
        tag: 'column', width: 'weighted', weight: 1, vertical_spacing: '2px',
        elements: [
          { tag: 'div', text: { tag: 'plain_text', lines: 2, content: `${icon}  ${title}` } },
          { tag: 'markdown', text_size: 'notation', content: meta },
        ],
      },
      { tag: 'column', width: 'auto', vertical_align: 'center', elements: [
        { ...detailButton('详情', detailId), type: 'default', size: 'small' },
      ] },
    ],
  }
}

/** 主卡末尾只放计数与任务摘要。超出主卡容量时，保留总数和查看剩余任务的入口。 */
export function backgroundTasksPanel(
  items: readonly { task: BgTaskEntry, detailId: string }[],
  now: number,
  overflow?: { detailId: string, background: number, subagents: number },
) {
  const subagents = overflow?.subagents ?? items.filter(({ task }) => task.type === 'subagent').length
  const background = overflow?.background ?? items.length - subagents
  const title = `${agentCardTaskKindLabel('background')} 后台进程 ${background} · ${agentCardTaskKindLabel('subagent')} 子代理 ${subagents}`
  const elements = items.map(({ task, detailId }) => backgroundTaskRow(task, detailId, now))
  const remaining = background + subagents - items.length
  if (overflow && remaining > 0) elements.push(detailButton(`查看其余 ${remaining} 项`, overflow.detailId))
  return {
    tag: 'collapsible_panel', element_id: ELEMENTS.backgroundTasks, expanded: false,
    header: { title: { tag: 'plain_text', content: title }, background_color: 'grey-50' },
    border: { color: 'grey-100', corner_radius: '8px' },
    vertical_spacing: '12px', padding: '6px', elements,
  }
}

/** 独立详情卡，随任务状态原地更新，不改主卡。 */
export function backgroundTaskDetailCard(task: BgTaskEntry, now: number) {
  const title = backgroundTaskSummary(task)
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: title } },
    header: {
      title: { tag: 'plain_text', content: title },
      template: task.status === 'failed' ? 'red' : task.status === 'completed' ? 'green' : 'blue',
    },
    body: { elements: [{ tag: 'markdown', content: renderDetailBody(task, now) }] },
  }
}
