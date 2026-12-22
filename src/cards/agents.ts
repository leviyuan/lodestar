import { createHash } from 'node:crypto'
import type { AgentIdentity, AgentSourceFailure } from '../agent-identities'
import type { AgentRunSnapshot, AgentWorkerResult } from '../agent-run-types'
import { ELEMENTS, sanitizeMarkdownForCardKit } from './elements'
import { formatDuration } from './duration'
import {
  AGENT_CARD_TASK_KIND_ORDER,
  agentCardTaskKindLabel,
  agentCardTaskKindShortLabel,
  type AgentCardTaskKind,
} from './task-kind'
import {
  boundedResultBytes, cardJsonBytes, compactTaskContent, diagnosticPreview,
  TASK_ERROR_PREVIEW_BYTES, TASK_MIN_PREVIEW_BYTES, TASK_PANEL_MAX_BYTES, TASK_RESULT_PREVIEW_BYTES,
} from './task-content'
import { inlineCodeSpan } from '../markdown-code'

export type { AgentCardTaskKind } from './task-kind'

export interface AgentIdentityListCardOpts {
  panelId: string
  page: number
  totalPages: number
  catalog: AgentIdentity[]
  failures: AgentSourceFailure[]
}

export function agentIdentityListCard(opts: AgentIdentityListCardOpts): object {
  const elements: object[] = [{
    tag: 'markdown',
    element_id: ELEMENTS.agentIdentityPanel,
    content: [
      '**全局 Agent 身份**',
      '选择一个或多个 Agent 执行任务，由主 Agent 统一分配和汇总结果。',
      `目录第 ${opts.page + 1}/${opts.totalPages} 页`,
    ].join('\n'),
  }]
  if (opts.failures.length) {
    elements.push({
      tag: 'collapsible_panel',
      header: { title: { tag: 'plain_text', content: `MISS · ${opts.failures.length} 个账号` } },
      expanded: false,
      elements: [{
        tag: 'markdown',
        content: boundedResultBytes(opts.failures.map(failure => `- **${escapeMarkdown(failure.display)}**：${escapeMarkdown(failure.reason)}`).join('\n'), 8_000, undefined, '错误列表过长，已截断。'),
      }],
    })
  }
  elements.push(...opts.catalog.map(identityRow), pager(opts))
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: '🧠 可用 Agent' }, template: 'purple' },
    body: { elements },
  }
}

export function agentRunCard(run: AgentRunSnapshot): object {
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      streaming_mode: !isTerminal(run.status),
      summary: { content: agentRunSummary(run) },
    },
    body: { elements: [agentRunElement(run)] },
  }
}

/** One visible line per invocation. Everything else stays inside this panel. */
export function agentRunElement(run: AgentRunSnapshot): object {
  const project = run.owner?.kind === 'project'
  const context = runDisplayContext(run)
  const panel = (previewBytes: number) => [
    `**${escapeMarkdown(context.description)}**`,
    ...(project ? [`项目 ${inlineCode(run.owner!.name)} · ${inlineCode(run.runId)}`] : []),
    agentRunFooterElement(run).content,
    `**任务说明**\n${sanitizeMarkdownForCardKit(compactTaskContent(context.prompt))}`,
    ...run.workers.map(worker => agentWorkerElement(worker, previewBytes, project).content),
  ].join('\n\n')
  const previewBytes = agentWorkerPreviewBytes(run.workers.length)
  let content = panel(previewBytes)
  // Steps and questions sit outside the preview budget; when they take more room than usual,
  // every worker's previews give up an equal share of the overshoot.
  const over = cardJsonBytes(content) - TASK_PANEL_MAX_BYTES
  if (over > 0 && previewBytes > TASK_MIN_PREVIEW_BYTES) {
    content = panel(Math.max(TASK_MIN_PREVIEW_BYTES, previewBytes - Math.ceil(over / run.workers.length)))
  }
  // One row can also overflow from many workers, questions or steps alone.
  content = boundedResultBytes(content, TASK_PANEL_MAX_BYTES, undefined, '任务详情过长，已截断。')
  return {
    tag: 'collapsible_panel',
    element_id: agentRunElementId(run.runId),
    header: { title: { tag: 'plain_text', content: agentRunSummary(run) } },
    expanded: false,
    elements: [{
      tag: 'markdown',
      content,
    }, ...(project && !isTerminal(run.status) ? [{
      tag: 'button', text: { tag: 'plain_text', content: '停止本次任务' }, type: 'danger',
      behaviors: [{ type: 'callback', value: { kind: 'agent_project_cancel', run_id: run.runId } }],
    }] : [])],
  }
}

export function agentRunElementId(runId: string): string {
  return `ar_${createHash('sha256').update(runId).digest('hex').slice(0, 16)}`
}

export function agentCardSummary(runs: AgentRunSnapshot[]): string {
  return delegationCardSummary(runs.map(run => ({
    summary: agentRunSummary(run), status: run.status, terminal: isTerminal(run.status), kind: 'delegated',
  })))
}

/** Chat-list preview for the shared card. Feishu shows roughly 15 characters
 * there, so the summary reports the live mix of running (or finished) task
 * kinds — never the earlier “运行任务 · 已结束 0/2” sentence. */
export function delegationCardSummary(tasks: Array<{
  summary: string
  status: string
  terminal: boolean
  kind?: AgentCardTaskKind
}>): string {
  if (tasks.length === 0) return '✅ 任务结束'
  // Project runs own a dedicated card; keep their descriptive summary.
  if (tasks.length === 1 && tasks[0]!.kind === 'project') return tasks[0]!.summary
  const active = tasks.filter(task => !task.terminal)
  const waiting = tasks.filter(task => task.status === 'needs_input' || task.status === 'paused').length
  const failed = tasks.filter(task => task.status === 'failed').length
  if (waiting > 0) {
    const rest = active.length - waiting
    return `❓ 待回答${waiting}${rest > 0 ? `·${rest}项` : ''}`
  }
  if (active.length > 0) {
    const counts = kindCounts(active)
    // 运行中只写类别计数，不加状态前缀：⏳ 在计数里就是后台进程数，再拿同一个图标
    // 当前缀会被读成「后台进程没有数量」。写法与 hi / bl 的 workload 一致
    // （`🤖1`、`🤖1·⏳1`），类别太多列不全时才退回总数。
    return counts ?? `${active.length}项进行中`
  }
  if (failed > 0) return `❌ ${failed}失败·${tasks.length - failed}完成`
  const done = kindCounts(tasks)
  return done ? `✅ ${done}` : `✅ ${tasks.length}项已完成`
}

/** e.g. `🤖1·⏳1`; three or more kinds return null so the caller can
 * collapse to a total that still fits the ~15 character preview. */
function kindCounts(tasks: Array<{ kind?: AgentCardTaskKind }>): string | null {
  const counts = new Map<AgentCardTaskKind, number>()
  for (const task of tasks) {
    const kind = task.kind ?? 'delegated'
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  const parts = AGENT_CARD_TASK_KIND_ORDER.filter(kind => counts.has(kind))
    .map(kind => `${agentCardTaskKindShortLabel(kind)}${counts.get(kind)}`)
  return parts.length > 2 ? null : parts.join('·')
}

/** Render a bounded worker result; only the task prompt uses the shorter limit. The failure reason
 * and the result share `previewBytes` of card JSON, the reason taking at most half. */
export function agentWorkerElement(worker: AgentWorkerResult, previewBytes = TASK_RESULT_PREVIEW_BYTES, project = false) {
  const status = workerStatusLabel(worker)
  const output = worker.output
  const pendingInput = worker.pendingInput
  const body: string[] = [`模型 ${inlineCode(worker.model)} · 推理 ${inlineCode(worker.effort)}`]
  if (worker.durationMs != null) body.push(`用时 ${formatDuration(worker.durationMs / 1000)}`)
  if (worker.status === 'queued' && worker.queuedReason) body.push('', escapeMarkdown(worker.queuedReason))
  if (worker.pendingInput) {
    body.push('', project ? '**项目任务不支持交互提问**' : '**等待主 Agent 回答**')
    for (const question of pendingInput?.questions ?? []) {
      body.push(`- ${escapeMarkdown(question.question)}`)
      if (question.options.length) body.push(`  选项：${question.options.map(option => inlineCode(option.label)).join(' / ')}`)
    }
  }
  const error = worker.error
    ? boundedResultBytes(worker.error, Math.min(TASK_ERROR_PREVIEW_BYTES, Math.floor(previewBytes / 2)), sanitizeMarkdownForCardKit) : ''
  if (worker.error) body.push('', worker.status === 'cancelled' ? '**停止原因**' : '**失败原因**', error)
  if (output) body.push('', worker.status === 'failed' || worker.status === 'cancelled' ? '**已生成的内容**' : '**结果**',
    boundedResultBytes(output, previewBytes - cardJsonBytes(error), sanitizeMarkdownForCardKit))
  if (!worker.output && !worker.error && !worker.pendingInput) {
    body.push('', worker.status === 'completed'
      ? '_任务已完成，没有正文输出。_'
      : worker.status === 'cancelled'
        ? '_任务已取消。_'
        : worker.status === 'queued' ? '_等待开始执行。_' : '_正在执行任务，结果会显示在这里。_')
  }
  if (worker.steps.length) {
    body.push('', '**最近动作**')
    for (const step of worker.steps.slice(-3)) {
      const icon = step.tool === 'tool error' ? '❌' : step.phase === 'completed' ? '✓' : step.phase === 'started' ? '→' : '·'
      const label = step.tool === 'tool error' ? '工具执行失败' : step.tool === 'tool result' ? '工具执行完成' : step.tool
      const detail = step.detail
      body.push(`- ${icon} ${inlineCode(label)} ${escapeMarkdown(shortText(detail, 180))}`)
    }
  }
  return {
    tag: 'markdown',
    content: [`**${status} · ${escapeMarkdown(worker.identityName)}**`, ...body].join('\n'),
  }
}

export function agentRunFooterElement(run: AgentRunSnapshot) {
  const completed = run.workers.filter(item => item.status === 'completed').length
  const failed = run.workers.filter(item => item.status === 'failed').length
  const waiting = run.workers.filter(item => item.status === 'needs_input').length
  const running = run.workers.filter(item => item.status === 'running').length
  const queued = run.workers.filter(item => item.status === 'queued').length
  const cancelled = run.workers.filter(item => item.status === 'cancelled').length
  const counts = [
    running ? `执行中 ${running}` : '', queued ? `排队 ${queued}` : '',
    waiting ? `待答 ${waiting}` : '', failed ? `失败 ${failed}` : '', cancelled ? `已取消 ${cancelled}` : '',
  ].filter(Boolean)
  const duration = run.finishedAt ? Date.parse(run.finishedAt) - Date.parse(run.createdAt) : null
  const lines = [
    `**${runStatusLabel(run)}** · 完成 ${completed}/${run.workers.length}`,
    ...(counts.length ? [counts.join(' · ')] : []),
    ...(duration != null && Number.isFinite(duration) ? [`⏱ 用时 ${formatDuration(duration / 1000)}`] : []),
    ...(run.error ? [diagnosticPreview(run.error, TASK_ERROR_PREVIEW_BYTES, escapeMarkdown)] : []),
  ]
  return {
    tag: 'markdown',
    content: lines.join('\n'),
  }
}

/** Card JSON bytes of results and failure reasons each worker of a run may use. */
export function agentWorkerPreviewBytes(workerCount: number): number {
  // Workers split the run's budget evenly, down to a readable floor.
  const count = Math.max(1, Math.floor(workerCount))
  return Math.max(TASK_MIN_PREVIEW_BYTES, Math.floor(TASK_RESULT_PREVIEW_BYTES / count))
}

export function agentRunSummary(run: AgentRunSnapshot): string {
  const done = run.workers.filter(item => item.status === 'completed').length
  return `${runStatusLabel(run)} · ${shortText(runDisplayContext(run).description, 40)}${run.workers.length > 1 ? ` · ${done}/${run.workers.length}` : ''}`
}

function runDisplayContext(run: AgentRunSnapshot): { description: string; prompt: string } {
  return { description: run.description ?? '说明 MISS', prompt: run.prompt }
}

function identityRow(identity: AgentIdentity): object {
  const ready = identity.status === 'ready'
  const detail = ready ? '可用' : `不可用：${identity.reason ?? 'MISS'}`
  return {
    tag: 'markdown',
    content: [
      `**${escapeMarkdown(identity.displayName)}** ${identity.sourceDefault ? '· 默认' : ''}`,
      `${inlineCode(identity.id)}\n${inlineCode(identity.model)} · 默认 ${inlineCode(identity.defaultEffort ?? 'MISS')} · ${diagnosticPreview(detail, 1_400, escapeMarkdown)}`,
    ].join('\n'),
  }
}

function pager(opts: AgentIdentityListCardOpts): object {
  return {
    tag: 'column_set',
    columns: [
      buttonColumn('上一页', { kind: 'agent_identity_page', panel_id: opts.panelId, page: Math.max(0, opts.page - 1) }),
      buttonColumn('刷新', { kind: 'agent_identity_page', panel_id: opts.panelId, page: opts.page }),
      buttonColumn('下一页', { kind: 'agent_identity_page', panel_id: opts.panelId, page: Math.min(opts.totalPages - 1, opts.page + 1) }),
    ],
  }
}

function buttonColumn(text: string, value: Record<string, unknown>): object {
  return {
    tag: 'column', width: 'weighted', weight: 1,
    elements: [{
      tag: 'button',
      text: { tag: 'plain_text', content: text },
      type: 'default',
      behaviors: [{ type: 'callback', value }],
    }],
  }
}

function workerStatusLabel(worker: AgentWorkerResult): string {
  switch (worker.status) {
    case 'completed': return '✅ 完成'
    case 'failed': return '❌ 失败'
    case 'cancelled': return '🛑 取消'
    case 'needs_input': return '❓ 等待输入'
    case 'running': return '⏳ 运行中'
    default: return '⏳ 排队中'
  }
}

function isTerminal(status: AgentRunSnapshot['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function runStatusLabel(run: AgentRunSnapshot): string {
  const kindLabel = agentCardTaskKindLabel(run.owner?.kind === 'project' ? 'project' : 'delegated')
  switch (run.status) {
    case 'completed': return `✅ ${kindLabel}完成`
    case 'failed': return `❌ ${kindLabel}失败`
    case 'cancelled': return `🛑 ${kindLabel}已取消`
    case 'needs_input': return run.owner?.kind === 'project' ? '❗ 项目任务不支持交互提问' : `❓ ${kindLabel}等待主 Agent 回复`
    case 'queued': return `⏳ ${kindLabel}等待执行`
    case 'running': return run.workers.length > 0 && run.workers.every(worker => isTerminal(worker.status))
      ? `⏳ ${kindLabel}正在收尾` : `⏳ ${kindLabel}正在执行`
  }
}

function inlineCode(value: string): string {
  return inlineCodeSpan(value)
}

function escapeMarkdown(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function shortText(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
