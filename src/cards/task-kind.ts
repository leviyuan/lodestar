/** Task categories used by delegation cards, the conversation panel and workload indicators. */
export type AgentCardTaskKind = 'delegated' | 'project' | 'subagent' | 'background'

export const AGENT_CARD_TASK_KIND_ORDER: readonly AgentCardTaskKind[] = [
  'delegated', 'project', 'subagent', 'background',
]

/** 子代理与后台进程的通用图标。主卡折叠标题只显示图标和数字，任务行在标题前标出图标。
 * 进行中状态与后台进程的 ⏳ 只写一次。hi / bl 和单聊面板只写图标与数量。 */
export const AGENT_CARD_TASK_KIND_ICON: Readonly<Record<'subagent' | 'background', string>> = {
  subagent: '🤖',
  background: '⏳',
}

/** 中文类别名：只在需要和具体任务类型（`子 Agent`、`后台命令`）比较时用，界面上显示图标。 */
export function agentCardTaskKindName(kind: AgentCardTaskKind): string {
  switch (kind) {
    case 'project': return '项目任务'
    case 'delegated': return '委派任务'
    case 'subagent': return '子 Agent'
    case 'background': return '后台进程'
  }
}

/** 类别前缀：子 Agent 与后台进程用通用图标代替中文类别名，任务行、任务说明与状态句共用。 */
export function agentCardTaskKindLabel(kind: AgentCardTaskKind): string {
  switch (kind) {
    case 'project': return '项目任务'
    case 'delegated': return '委派任务'
    case 'subagent': return AGENT_CARD_TASK_KIND_ICON.subagent
    case 'background': return AGENT_CARD_TASK_KIND_ICON.background
  }
}

/** Count-prefix labels for the task-card preview and the session status rows. */
export function agentCardTaskKindShortLabel(kind: AgentCardTaskKind): string {
  switch (kind) {
    case 'project': return '项目'
    case 'delegated': return '委派'
    case 'subagent': return AGENT_CARD_TASK_KIND_ICON.subagent
    case 'background': return AGENT_CARD_TASK_KIND_ICON.background
  }
}

/** Work a session still runs beside its main turn, shown after its status in `hi` and `bl`.
 * `background` is null when the backend's live background set could not be read. */
export interface SessionWorkload {
  background: number | null
  subagents: number
}

/** `🤖2·⏳1`, in the task-card preview's order. Zero counts are omitted, an
 * unreadable background count shows as `⏳MISS`, and nothing running gives ''. */
export function sessionWorkloadLabel(workload: SessionWorkload | null | undefined): string {
  if (!workload) return ''
  const parts: string[] = []
  if (workload.subagents > 0) parts.push(`${agentCardTaskKindShortLabel('subagent')}${workload.subagents}`)
  const background = agentCardTaskKindShortLabel('background')
  if (workload.background === null) parts.push(`${background}MISS`)
  else if (workload.background > 0) parts.push(`${background}${workload.background}`)
  return parts.join('·')
}
