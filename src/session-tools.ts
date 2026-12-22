/**
 * Tool-tracking helpers split out of session.ts. Free functions taking
 * a Session; fields they touch are package-internal (no `private`
 * modifier on the class side). Cross-file boundary lets the main
 * session.ts stay small enough for agent review.
 */

import type { Session } from './session'
import type { TurnState } from './session-types'
import { statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import { normalizeOutboundPath } from './outbound-markers'
import * as cardkit from './cardkit'
import * as cards from './cards'
import * as feishu from './feishu'
import { logError, logDiagnostic } from './log'
import { announceAsk, askRenderState, cancelAsk, paintAsk } from './session-ask'
import { paintPermission } from './session-permission'
import { formatChatFeishuError } from './feishu-errors'
import { loadClaudeTaskList, saveClaudeTaskList } from './claude-task-lists'

/** 过程元素(tool/assistant/plan/goal/context_compact)的插入锚点:实时任务总览区
 * 建立后,新元素 insert_before 它(让实时区永远压在 footer 正前,过程记录堆在它
 * 上方、相对顺序不变);否则 insert_before footer(本 turn 没有任务总览时,行为同
 * 改前)。plan_live 常驻更前(任务总览正上)—— codex plan 更新频繁,不该把任务
 * 总览挤离 footer。turn=null 兜底 footer —— 调用方都在 turn 生命周期内,turn 非
 * 空,仅类型安全。 */
export function taskLiveAnchor(turn: TurnState | null | undefined): string {
  if (turn?.planLiveInserted) return cards.ELEMENTS.planLive
  return turn?.taskLiveInserted ? cards.ELEMENTS.taskBoardLive : cards.ELEMENTS.footer
}

/** 任务列表镜像和当前进程的原生会话对齐(换了会话就取该会话留存的清单,并清掉其中残留的往轮已完成项),
 * 再补做到期的同轮 5 秒清空;镜像有变化就留存。 */
function currentTaskList(s: Session, now: number): cards.TaskListMirror {
  let hydratedChanged = false
  const bound = cards.bindTaskList(s.taskList, s.taskListSessionId(), sessionId => {
    const stored = loadClaudeTaskList(sessionId)
    if (!stored) return null
    const cleaned = cards.retireCompletedTasks(stored)
    if (cleaned !== stored) hydratedChanged = true
    return cleaned
  })
  const settled = cards.settleTaskList(bound, now)
  if (hydratedChanged || settled !== bound) saveClaudeTaskList(settled)
  return settled
}

/** 回合收尾时推进跨轮任务状态:本轮已完成任务归档隐藏(不再带进后续卡片),未推进的未完成任务计轮并在
 * 满 TASK_LIST_STALE_TURNS 轮后自动过期清理。 */
export function finishTurnTaskList(s: Session, provider?: TurnState['provider']): void {
  s.taskTouchedBeforeCard = false
  if (provider && provider !== 'claude') return
  const sessionId = s.taskListSessionId()
  const base = sessionId ? currentTaskList(s, Date.now()) : s.taskList
  const next = cards.advanceTaskListTurn(base)
  if (next !== base) saveClaudeTaskList(next)
  s.taskList = next
}

/** 应用一次 Task 工具结果到会话的任务列表,有变化就留存。不画任何面板。 */
function applyTaskResult(
  s: Session,
  call: { name: cards.TaskToolName; input: any; output: string; structured?: unknown; isError: boolean },
): void {
  const now = Date.now()
  const base = currentTaskList(s, now)
  const next = cards.applyTaskToolToList(base, call, now)
  if (next !== base) saveClaudeTaskList(next)
  s.taskList = next
}

/** 没进卡片面板的 Task 工具调用最多记几条(开卡窗口、无卡续写轮、子 Agent 里的调用)。 */
const TASK_CALLS_OUTSIDE_CARD_LIMIT = 64

/** 记下一次没进卡片面板的 Task 工具调用:原生任务列表是整个会话共用的(子 Agent 写的也在
 * 同一份里),结果到了照样记进清单,只是不画过程面板。 */
export function rememberTaskCallOutsideCard(s: Session, toolUseId: string, name: string, input: any): void {
  const taskName = cards.asTaskToolName(name)
  if (!taskName) return
  const calls = s.taskCallsOutsideCard
  calls.delete(toolUseId)
  calls.set(toolUseId, { name: taskName, input })
  while (calls.size > TASK_CALLS_OUTSIDE_CARD_LIMIT) {
    const oldest = calls.keys().next().value
    if (oldest === undefined) break
    calls.delete(oldest)
  }
}

/** 没进卡片面板的 Task 工具结果:记进任务列表;当前卡已有实时任务总览(或列表有了任务)就让它跟上。 */
export function applyTaskResultOutsideCard(
  s: Session,
  toolUseId: string,
  content: any,
  isError: boolean,
  structured?: unknown,
): boolean {
  const call = s.taskCallsOutsideCard.get(toolUseId)
  if (!call) return false
  s.taskCallsOutsideCard.delete(toolUseId)
  const previousBoard = s.taskBoard
  applyTaskResult(s, { name: call.name, input: call.input, output: toolResultText(content), structured, isError })
  const turn = s.currentTurn
  if (turn) showTaskLive(s, turn, previousBoard)
  else if (!isError && (call.name === 'TaskCreate' || call.name === 'TaskUpdate') && cards.taskListHasTasks(s.taskBoard)) {
    s.taskTouchedBeforeCard = true
  }
  return true
}

/** 换卡:在新卡上重建实时任务总览(必须先于其他过程元素的迁移,它们以它为插入锚点)。
 * 补做到期的清空后列表已空就不建空总览,本 turn 的锚点回到 footer。 */
export function rebuildTaskLiveOnNewCard(s: Session, turn: TurnState): void {
  if (!turn.taskLiveInserted) return
  s.taskList = currentTaskList(s, Date.now())
  if (!cards.taskListHasTasks(s.taskBoard)) {
    turn.taskLiveInserted = false
    return
  }
  void cardkit.addElement(turn.cardId, cards.taskBoardLiveElement(s.taskBoard), {
    type: 'insert_before', targetElementId: cards.ELEMENTS.footer,
  })
}

/** 让本卡的实时任务总览跟上镜像:还没建立时,列表有任务才建立(紧贴 footer,原生清单
 * 空列表不显示);已建立的在列表变了时 replace(清空后显示空态,留在卡上)。 */
function showTaskLive(s: Session, turn: TurnState, previousBoard: cards.TaskBoardEntry[]): void {
  if (!turn.taskLiveInserted) {
    if (!cards.taskListHasTasks(s.taskBoard)) return
    turn.taskLiveInserted = true
    void cardkit.addElement(turn.cardId, cards.taskBoardLiveElement(s.taskBoard), {
      type: 'insert_before', targetElementId: cards.ELEMENTS.footer,
    })
    return
  }
  if (s.taskBoard === previousBoard) return
  // The timeline retains the task result; this existing overview is only a mirror.
  void cardkit.replaceElementChecked(turn.cardId, cards.ELEMENTS.taskBoardLive,
    cards.taskBoardLiveElement(s.taskBoard), { notifyCardFailure: false })
}

/** 开卡时同步当前会话的任务清单镜像,仅当本轮开卡窗口内已经执行过 TaskCreate/TaskUpdate 时才挂上
 * 实时任务总览;平时未调用 Task 工具的普通对话卡不预先挂出上一轮遗留清单(对齐 Claude Code TUI
 * 默认隐藏、仅在调用 TaskCreate/TaskUpdate 时展开)。只在开卡后、任何过程元素写入前调用。 */
export function carryTaskListIntoTurn(s: Session, turn: TurnState): void {
  const touchedBeforeCard = s.taskTouchedBeforeCard
  s.taskTouchedBeforeCard = false
  // 会话 id 未知(新建或 fork 的进程还没收到第一条输入)时不同步旧列表。
  if (turn.taskLiveInserted || !s.taskListSessionId()) return
  s.taskList = currentTaskList(s, Date.now())
  if (!touchedBeforeCard || !cards.taskListHasTasks(s.taskBoard)) return
  showTaskLive(s, turn, s.taskBoard)
}

function isImageGenerationTool(name: string): boolean {
  return name === 'ImageGeneration' || name === 'imageGeneration'
}

export function autoSendPathFromToolResult(name: string, output: string, isError: boolean): string | null {
  if (isError || !isImageGenerationTool(name)) return null
  // 图片工具在 Windows git bash 下可能吐 /c/Users/... 的 MSYS 路径,
  // 归一化成 C:\Users\... 再校验,否则 statSync 会 ENOENT。
  const p = normalizeOutboundPath(output.trim())
  return isAbsolute(p) ? p : null
}

/** File tools that merge consecutive calls into one batch panel:
 * `Read` runs (paths only) and edit-family runs (`Edit`/`MultiEdit`/
 * `NotebookEdit`, paths + edit counts only). Same kind consecutively
 * joins the open batch; anything else closes the window. */
function fileToolBatchKind(name: string): 'read' | 'edit' | null {
  if (name === 'Read') return 'read'
  if (name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') return 'edit'
  return null
}

function batchElement(kind: 'read' | 'edit', i: number, items: Array<{ input: any; output: string | null; isError: boolean }>): object {
  const shown = items.map(item => ({ input: item.input, output: item.output, isError: item.isError }))
  return kind === 'read' ? cards.readBatchElement(i, shown) : cards.editBatchElement(i, shown)
}

export function addTool(s: Session, toolUseId: string, name: string, input: any): void {
  if (!s.currentTurn) {
    // 卡片还没开(开卡窗口、无卡续写轮):过程面板画不了,Task 工具的结果仍要记进任务列表。
    rememberTaskCallOutsideCard(s, toolUseId, name, input)
    return
  }
  const shownInput = input
  // 元素接近上限时 fire-and-forget kick off mid-turn rotation。check 是
  // O(1) 的(只查 cardkit 内部计数 Map),即使 in-batch 文件工具续走 replace
  // 路径不会 +1 element,也无害 —— maybeMidTurnRotate 看到 count 没到
  // 阈值会直接 return。
  s.maybeMidTurnRotate()
  // 模型出第一个工具 → footer 切到 Working 计时。
  s.startWorkingFooter(s.currentTurn)
  // Close current assistant segment (if any) so the tool panel renders
  // AFTER it in card body order. The assistant body is inserted once as
  // static markdown before the tool element is inserted.
  if (s.currentTurn.currentAssistantSegmentId) {
    // 工具面板插在当前 assistant 段之后 → 先把该段完整全文插入为静态
    // markdown。content_block_stop 通常已先定稿过这段(那时 segId 已 reset,
    // 这里直接跳过),本调用是 block_stop 没覆盖时的兜底。
    s.finalizeCurrentAssistantSegment()
  }
  // Consecutive file-tool merger: if a same-kind run is already open,
  // append to its batch and re-render the panel instead of inserting a
  // new one. Any other tool name closes the run (handled below).
  const batchKind = fileToolBatchKind(name)
  if (batchKind && s.currentTurn.openBatchI !== null) {
    const batchI = s.currentTurn.openBatchI
    const batch = s.currentTurn.toolBatches.get(batchI)
    if (batch && batch.kind === batchKind) {
      const slot = batch.items.length
      batch.items.push({ toolUseId, input, output: null, isError: false })
      s.currentTurn.toolByUseId.set(toolUseId, { i: batchI, name, input, batchSlot: slot })
      const el = batchElement(batchKind, batchI, batch.items)
      void cardkit.replaceElement(s.currentTurn.cardId, cards.ELEMENTS.tool(batchI), el, undefined, { notifyCardFailure: false })
      toolSummaryToPreview(s.currentTurn, name, shownInput)
      return
    }
  }
  if (!batchKind) s.currentTurn.openBatchI = null
  // Claude Code Task 工具:整个流程复用本 turn 同一面板(codex 单面板效果),
  // 而非每次调用新建 —— 否则一次 TaskCreate×N + TaskUpdate×N 会堆成一串重复
  // 视图。board 累积在 session 级,这里只占/复用 element slot。
  const taskName = cards.asTaskToolName(name)
  if (taskName) {
    const turn = s.currentTurn
    // 原生任务列表属于会话、跨 turn 延续:新一轮的 TaskCreate 是往同一份列表里追加
    // (编号接着涨),不清空重建。这里只对齐会话、补做到期的清空(全部完成满 5 秒)。
    // 实时任务总览区:列表有任务就建立(insert_before footer,紧贴 footer),之后列表
    // 变了就 replace 成最新 board。建立后它成为插入锚点,后续过程元素 insert_before
    // 它而非 footer(见 taskLiveAnchor),保证它永远压在 footer 正前。与 timeline 上的
    // taskBoardElement(折叠、记每次操作快照)并存 —— 那个是过程变更记录,这个是实时
    // 总览,对齐 claude cli 底部常驻 todo。
    const previousBoard = s.taskBoard
    s.taskList = currentTaskList(s, Date.now())
    showTaskLive(s, turn, previousBoard)
    // 连续同类合并:TaskCreate→创建面板,TaskUpdate/List/Get→进度快照面板。
    // 切到另一类则前一类面板定稿(不再更新);board 始终累积。timeline 效果:
    // 创建面板(全待办) → 进度快照(含进行中/完成)。
    const isCreate = taskName === 'TaskCreate'
    if (isCreate) turn.taskUpdateI = null
    else turn.taskCreateI = null
    const isFirst = (isCreate ? turn.taskCreateI : turn.taskUpdateI) === null
    if (isFirst) {
      if (isCreate) turn.taskCreateI = turn.toolCount++
      else turn.taskUpdateI = turn.toolCount++
    }
    const ti = (isCreate ? turn.taskCreateI : turn.taskUpdateI) as number
    turn.toolByUseId.set(toolUseId, { i: ti, name, input })
    const el = cards.taskBoardElement(ti, s.taskBoard, { name: taskName, status: '⏳' })
    void (isFirst
      ? cardkit.addElement(turn.cardId, el, { type: 'insert_before', targetElementId: taskLiveAnchor(turn) })
      : cardkit.replaceElement(turn.cardId, cards.ELEMENTS.tool(ti), el, undefined, { notifyCardFailure: false }))
    toolSummaryToPreview(turn, name, shownInput)
    return
  }
  // 非 Task 工具:Task 面板合并窗口关闭(创建/进度面板各自定稿)
  s.currentTurn.taskCreateI = null
  s.currentTurn.taskUpdateI = null
  const i = s.currentTurn.toolCount++
  if (batchKind) {
    // First call of a run — render the batch panel (paths + edit counts
    // only, never source/diff bodies). Subsequent same-kind calls append
    // into the same batch via the openBatchI fast-path above.
    s.currentTurn.openBatchI = i
    const items = [{ toolUseId, input, output: null, isError: false }]
    s.currentTurn.toolBatches.set(i, { kind: batchKind, items })
    s.currentTurn.toolByUseId.set(toolUseId, { i, name, input, batchSlot: 0 })
    const el = batchElement(batchKind, i, items)
    void cardkit.addElement(s.currentTurn.cardId, el, {
      type: 'insert_before', targetElementId: taskLiveAnchor(s.currentTurn),
    }, undefined, 'capacity')
    toolSummaryToPreview(s.currentTurn, name, shownInput)
    return
  }
  s.currentTurn.toolByUseId.set(toolUseId, { i, name, input })
  // AskUserQuestion is a client-side tool — daemon renders the choice
  // UI in-line and supplies the tool_result itself once the user
  // clicks. Branch BEFORE the generic toolCallElement so we never
  // fall through to a JSON dump or, worse, get clobbered by the
  // permission flow (which would render 🔐 three-button buttons that
  // don't match the actual N options).
  if (name === 'AskUserQuestion') {
    const questions: cards.AskQuestion[] = Array.isArray(shownInput?.questions)
      ? shownInput.questions.map((q: cards.AskQuestion) => ({ ...q, options: Array.isArray(q?.options) ? q.options : [] }))
      : []
    if (!questions.length || questions.some(q => typeof q.question !== 'string' || !q.question.trim()
      || q.options.some(opt => typeof opt?.label !== 'string' || (opt.description != null && typeof opt.description !== 'string')))) {
      logDiagnostic('session-tools: invalid question payload')
      // 不登记无法显示的待答问题，后续权限请求会被拒绝。
      s.currentTurn.toolByUseId.delete(toolUseId)
      void feishu.sendTextRaw(s.chatId, '⚠️ 提问内容不完整，无法显示，已跳过。')
      return
    }
    const answered = new Map<number, cards.AskAnswered>()
    s.pendingAsks.set(toolUseId, {
      questions,
      i,
      answers: {},
      answered,
      currentIdx: 0,
    })
    paintAsk(s, toolUseId, questions, '🤔', askRenderState(s, toolUseId), taskLiveAnchor(s.currentTurn))
    announceAsk(s, toolUseId)
    return
  }
  const el = cards.toolCallElement(i, name, shownInput, null, '⏳')
  // A running placeholder is optional. Keep failed-add bookkeeping so the
  // actual tool result can recreate it and report any delivery failure.
  void cardkit.addElement(s.currentTurn.cardId, el, {
    type: 'insert_before',
    targetElementId: taskLiveAnchor(s.currentTurn),
  }, undefined, 'capacity')
  // Chat-list preview: 工具运行阶段正文不出字,预览会冻结在旧文字尾部 ——
  // 同步当前工具面板同款标题(🔧 工具名: 摘要),列表里能看到 agent 在干嘛。
  toolSummaryToPreview(s.currentTurn, name, shownInput)
}

/** 与 toolCallElement 的面板 header 同构的预览行(⏳ 状态、不带 resolvedNote)。 */
function toolSummaryToPreview(turn: TurnState | null, name: string, input: any): void {
  if (!turn) return
  const raw = cards.summarizeToolInput(name, input)
  const summary = raw.length > 80 ? raw.slice(0, 80) + '…' : raw
  const toolName = cards.displayToolName(name)
  const line = summary ? `🔧 ${toolName}: ${summary}` : `🔧 ${toolName}`
  cardkit.patchSummaryThrottled(turn.cardId, line)
}

function toolResultText(content: any): string {
  return typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block: any) => block?.text ?? JSON.stringify(block)).join('\n')
      : JSON.stringify(content)
}

/** `structured` 是 Claude SDK 随 tool_result 带来的原生 Output 对象(`tool_use_result`),
 * 目前只有 Task 工具用它;其他后端不传。 */
export function completeTool(s: Session, toolUseId: string, content: any, isError: boolean, finalInput?: any, structured?: unknown): void {
  const meta = s.currentTurn?.toolByUseId.get(toolUseId)
  if (!s.currentTurn || !meta) {
    applyTaskResultOutsideCard(s, toolUseId, content, isError, structured)
    return
  }
  if (finalInput && typeof finalInput === 'object') {
    meta.input = { ...meta.input, ...Object.fromEntries(Object.entries(finalInput).filter(([, value]) => value !== undefined)) }
  }
  const output = toolResultText(content)
  // Stash on the meta so rotation can rebuild unfinished or failed
  // panels after this result lands.
  meta.output = output
  meta.isError = isError
  if (s.currentTurn.cardRotationFailed) s.maybeMidTurnRotate()
  const autoSendPath = autoSendPathFromToolResult(meta.name, output, isError)
  if (autoSendPath) {
    deliverGeneratedImage(s, s.currentTurn, meta, autoSendPath)
    startThinkingIfNoToolsRunning(s)
    return
  }
  // AskUserQuestion already had its final panel painted by resolveAsk
  // (✅ + the chosen option marked, others dimmed). The tool_result
  // arriving here is just the SDK's synthesised echo — re-rendering
  // via toolCallElement would clobber the nice option-row layout
  // with a generic JSON dump. Bail out; the panel is done.
  if (meta.name === 'AskUserQuestion') {
    // DSH 和 Antigravity 主动取消尚未回答的提问时也发 tool_result，此时还没有终态面板。
    if (isError && output === 'Question cancelled') cancelAsk(s, toolUseId, '后端已取消提问')
    startThinkingIfNoToolsRunning(s)
    return
  }
  // File-tool batch path: update this row's status in the shared batch
  // then re-render via the path-only batch element. We never fall back
  // to `toolCallElement` for batched file tools — single or batched, the
  // panel only ever lists file paths (+ edit counts), not contents.
  if (meta.batchSlot != null) {
    const turn = s.currentTurn
    const batch = turn.toolBatches.get(meta.i)
    if (batch) {
      const row = batch.items[meta.batchSlot]
      if (row) { row.output = output; row.isError = isError }
      const el = batchElement(batch.kind, meta.i, batch.items)
      const allSettled = batch.items.every(item => item.output !== null)
      if (!allSettled && !isError) {
        void cardkit.replaceElement(turn.cardId, cards.ELEMENTS.tool(meta.i), el, undefined, { notifyCardFailure: false })
      } else {
        const batchName = batch.kind === 'read' ? 'Read' : 'Edit'
        const batchPaths = batch.items
          .map(item => String(item.input?.file_path ?? item.input?.path ?? item.input?.notebook_path ?? '').trim())
          .filter(Boolean)
          .join(', ')
        const batchInput = { file_path: batchPaths || meta.input?.file_path || meta.input?.path || '' }
        const batchHasError = batch.items.some(item => item.isError)
        const batchStatus: '⏳' | '✅' | '❌' = batchHasError ? '❌' : allSettled ? '✅' : '⏳'
        const batchSummary = batch.kind === 'read' ? null : (batchPaths || null)
        void cardkit.replaceElement(turn.cardId, cards.ELEMENTS.tool(meta.i), el, undefined, {
          compactElement: () => cards.compactToolFallbackElement(
            meta.i, batchName, batchInput, batchStatus, batchSummary,
          ),
          reinsertPlacement: () => ({ type: 'insert_before', targetElementId: taskLiveAnchor(turn) }),
          allowDeleteReinsert: true,
          fallbackText: () => cards.plainTextToolFallbackSummary(
            batchName, batchInput, batchSummary, batchHasError,
          ),
        })
      }
    }
    startThinkingIfNoToolsRunning(s)
    return
  }
  // Task 工具走累积 board 路径(见 cards/task-board.ts):用当次 input/原生结果
  // 累积进 session 的任务列表,渲染整个任务板而非孤立单条。
  const taskName = cards.asTaskToolName(meta.name)
  if (taskName) {
    completeTaskTool(s, meta, taskName, output, isError, structured)
    return
  }
  const turn = s.currentTurn
  const el = cards.toolCallElement(meta.i, meta.name, meta.input, output, isError ? '❌' : '✅', meta.resolvedNote)
  void cardkit.replaceElement(turn.cardId, cards.ELEMENTS.tool(meta.i), el, undefined, {
    compactElement: () => cards.compactToolFallbackElement(
      meta.i, meta.name, meta.input, isError ? '❌' : '✅', output, meta.resolvedNote,
    ),
    reinsertPlacement: () => ({ type: 'insert_before', targetElementId: taskLiveAnchor(turn) }),
    allowDeleteReinsert: true,
    fallbackText: () => cards.plainTextToolFallbackSummary(meta.name, meta.input, output, isError),
  })
  startThinkingIfNoToolsRunning(s)
}

/** Keep generated artwork and its prompt on the card that owns this tool. */
function deliverGeneratedImage(s: Session, turn: TurnState, meta: TurnState['toolByUseId'] extends Map<string, infer M> ? M : never, path: string): void {
  if (turn.outboundSeenPaths.has(path)) return
  let bytes: number | undefined
  try { bytes = statSync(path).size }
  catch { /* The image upload below reports local validation errors. */ }
  if (bytes !== undefined && bytes > feishu.MAX_UPLOAD_BYTES) {
    s.sendOutboundPath(path, 'generated image')
    meta.resolvedNote = '图片超过 30 MB，上传结果见云空间交付卡。'
    void cardkit.replaceElement(turn.cardId, cards.ELEMENTS.tool(meta.i),
      cards.toolCallElement(meta.i, meta.name, meta.input, meta.output ?? null, '✅', meta.resolvedNote))
    return
  }
  turn.outboundSeenPaths.add(path)
  const cardId = turn.cardId
  const elementId = cards.ELEMENTS.tool(meta.i)
  const byCard = turn.imageDeliveryInflight ??= new Map()
  const tasks = byCard.get(cardId) ?? new Set<Promise<void>>()
  byCard.set(cardId, tasks)
  const { signal, release } = s.registerFileOperation()
  const failures: string[] = []
  const task = (async () => {
    const overImageApiLimit = bytes !== undefined && bytes > feishu.MAX_IMAGE_UPLOAD_BYTES
    let imageKey: string | null = null
    if (!overImageApiLimit) {
      try {
        imageKey = await feishu.uploadImageKey(path, error => { failures.push(`图片上传：${formatChatFeishuError(error)}`) }, { signal })
      }
      catch (error) {
        signal.throwIfAborted()
        failures.push(`图片上传：${formatChatFeishuError(error)}`)
        logError('session-tools: generated image upload failed', error)
      }
    }
    signal.throwIfAborted()
    if (imageKey) {
      let landed = false
      try {
        landed = await cardkit.replaceElementChecked(cardId, elementId,
          cards.toolCallElement(meta.i, meta.name, meta.input, meta.output ?? null, '✅', meta.resolvedNote, imageKey),
          { notifyCardFailure: false, onFailure: failure => { failures.push(`图片嵌入：${formatChatFeishuError(failure)}`) } })
      } catch (error) {
        failures.push(`图片嵌入：${formatChatFeishuError(error)}`)
        logError('session-tools: generated image embed failed', error)
      }
      if (landed) {
        meta.imageKey = imageKey
        turn.outboundSentPaths.add(path)
        return
      }
      signal.throwIfAborted()
      logDiagnostic('session-tools: generated image requires separate delivery')
    }
    // The user explicitly prefers a separate image when embedding is unavailable;
    // images above Feishu's 10 MiB image-API cap (up to 30 MiB) go through uploadAndSend's file endpoint.
    let sendFailure: unknown
    const sent = imageKey
      ? await feishu.sendImage(s.chatId, imageKey, error => { sendFailure = error }, signal) !== null
      : await feishu.uploadAndSend(s.chatId, path, signal)
    release()
    if (!sent) signal.throwIfAborted()
    if (sent) turn.outboundSentPaths.add(path)
    else logDiagnostic('session-tools: generated image delivery failed')
    if (!sent && imageKey) failures.push(`图片发送：${formatChatFeishuError(sendFailure)}`)
    const statusHeadline = overImageApiLimit
      ? (sent ? '图片超过 10 MB，已改用文件消息发送。' : '图片超过 10 MB，文件发送失败。')
      : (sent ? '图片已单独发送。' : '图片发送失败。')
    meta.resolvedNote = [statusHeadline, ...failures].join('\n')
    let noteFailure: unknown
    let noteLanded = false
    try {
      noteLanded = await cardkit.replaceElementChecked(cardId, elementId,
        cards.toolCallElement(meta.i, meta.name, meta.input, meta.output ?? null, sent ? '✅' : '❌', meta.resolvedNote),
        { notifyCardFailure: false, onFailure: failure => { noteFailure = failure } })
    } catch (error) {
      noteFailure = error
    }
    if (!noteLanded) {
      logError('session-tools: generated image status write failed', noteFailure)
    }
    // Delivery failures remain visible even when the auxiliary status cannot
    // be updated; uploadAndSend already reports its own failure to the chat.
    if (!sent && imageKey) {
      await feishu.sendText(s.chatId, `❌ 生成图片发送失败：${failures.join('\n')}`)
    }
  })().catch(async error => {
    if (signal.aborted) {
      turn.cancelledImages ??= []
      turn.cancelledImages.push(basename(path))
      return
    }
    logError('session-tools: generated image delivery failed', error)
    await feishu.sendText(s.chatId, `❌ 生成图片发送失败：${[...new Set([...failures, formatChatFeishuError(error)])].join('\n')}`)
  })
  tasks.add(task)
  void task.finally(() => {
    release()
    tasks.delete(task)
    if (!tasks.size) byCard.delete(cardId)
  }).catch(error => logError('session-tools: generated image failure notice failed', error))
}

export async function waitForImageDeliveries(turn: TurnState, cardId?: string): Promise<void> {
  const tasks = cardId ? [...(turn.imageDeliveryInflight?.get(cardId) ?? [])]
    : [...(turn.imageDeliveryInflight?.values() ?? [])].flatMap(tasks => [...tasks])
  await Promise.allSettled(tasks)
}

/** Task 工具完成:用单次调用的 input/原生结果累积进 session 的任务列表,再渲染整个
 * board(而非孤立的当次结果)。TaskCreate 取原生 id、TaskUpdate 按 id 改 status、
 * TaskList 全量替换、TaskGet 补全(都优先用 SDK 的 tool_use_result,缺失再读文本)。
 * 出错时 ❌ 但不动 board(避免一次坏结果污染累积状态)。 */
function completeTaskTool(
  s: Session,
  meta: TurnState['toolByUseId'] extends Map<string, infer M> ? M : never,
  taskName: cards.TaskToolName,
  output: string,
  isError: boolean,
  structured?: unknown,
): void {
  const turn = s.currentTurn
  if (!turn) return
  const previousBoard = s.taskBoard
  applyTaskResult(s, { name: taskName, input: meta.input, output, structured, isError })
  const status = isError ? '❌' : '✅'
  const el = cards.taskBoardElement(meta.i, s.taskBoard, { name: taskName, status }, meta.resolvedNote)
  void cardkit.replaceElement(turn.cardId, cards.ELEMENTS.tool(meta.i), el, undefined, {
    compactElement: () => cards.compactTaskBoardFallbackElement(
      meta.i, s.taskBoard, { name: taskName, status }, meta.resolvedNote,
    ),
    reinsertPlacement: () => ({ type: 'insert_before', targetElementId: taskLiveAnchor(turn) }),
    fallbackText: () => cards.plainTextToolFallbackSummary(taskName, meta.input, output, isError),
  })
  // 实时任务总览区同步:列表有了任务就建立,已建立的随最新 board 刷新(isError 不动
  // board,总览维持上次有效态,不显示坏结果)。
  showTaskLive(s, turn, previousBoard)
  startThinkingIfNoToolsRunning(s)
}

export function startThinkingIfNoToolsRunning(s: Session): void {
  const turn = s.currentTurn
  if (!turn || s.hasPendingAgentTool()) return
  for (const tool of turn.toolByUseId.values()) {
    if (tool.output == null) return
  }
  s.startThinkingFooter(turn)
}

/** 换卡时把"还在跑 / 在旧卡没渲染成功"的 tool 搬到新卡重建,让它们的
 * result 回来仍能在新卡更新、建失败的也补上显示。已完成且旧卡上活着的
 * tool 不搬 —— 旧卡留底,也避免把新卡瞬间塞满又触发连锁 rotate。
 *
 * Read/Edit 批次按约定切开:合并 batch 里每个还需搬的 item 各自独立成一个新 panel,
 * 不再维持 batch 合并。rotate 是异常路径,功能正确(result 不丢)优先于
 * 合并美观。
 *
 * 调用约定:在 startMidTurnRotate 的 swap 完成后调(turn.cardId 已是新卡,
 * toolByUseId / toolBatches / toolCount 已 reset),传入 swap 前同步快照的
 * oldToolByUseId / oldBatches —— swap 把这俩换成了新空 Map,旧对象只在快照里。 */
export function rebuildToolsOnRotate(
  s: Session,
  oldCardId: string,
  newCardId: string,
  oldToolByUseId: TurnState['toolByUseId'],
  oldBatches: TurnState['toolBatches'],
  owner: TurnState | null = s.currentTurn,
): void {
  const turn = owner
  if (!turn) return
  // 实时任务总览区的重建在 startMidTurnRotate 里(swap 后、assistant 重建前)
  // 已先于本函数完成 —— 这里搬过来的 tool insert_before taskLiveAnchor(turn)
  // 时 live 区已在新卡就位。board 是 session 级累积快照,这里直接用。
  for (const [useId, meta] of oldToolByUseId) {
    // Rotation performs an immediate pass for running tools, then a second
    // pass after the old-card queue settles. Entries already rebuilt in the
    // first pass must be idempotent; the second pass only picks up completed
    // tools whose old add was rejected late.
    if (turn.toolByUseId.has(useId)) continue
    const batchSlot = meta.batchSlot ?? null
    let input = meta.input
    let output: string | null
    let isError: boolean
    if (batchSlot != null) {
      const item = oldBatches.get(meta.i)?.items[batchSlot]
      if (!item) continue
      input = item.input
      output = item.output
      isError = item.isError
    } else {
      output = meta.output ?? null
      isError = meta.isError ?? false
    }
    const done = output != null
    const deadOnOld = cardkit.isDeadElement(oldCardId, cards.ELEMENTS.tool(meta.i))
    // 已完成且旧卡上活着 → 留在旧卡,不搬。
    if (done && !deadOnOld) continue
    // 只为当前轮次重建交互按钮。审批期间单独占一行，避免被后续同类工具合并刷新覆盖。
    if (!done && turn === s.currentTurn) {
      const ask = meta.name === 'AskUserQuestion' ? s.pendingAsks.get(useId) : undefined
      const approval = !ask && [...s.pendingPermissions].find(([, pending]) => pending.toolUseId === useId)
      if (ask || approval) {
        const ni = turn.toolCount++
        turn.toolByUseId.set(useId, { ...meta, i: ni, batchSlot: undefined })
        if (ask) paintAsk(s, useId, ask.questions, ask.currentIdx === undefined ? '✅' : '🤔',
          askRenderState(s, useId), taskLiveAnchor(turn))
        else if (approval) paintPermission(s, approval[0], taskLiveAnchor(turn))
        continue
      }
    }
    if (batchSlot != null) {
      const kind = oldBatches.get(meta.i)?.kind
      if (!kind) continue
      const ni = turn.toolCount++
      const item = { toolUseId: useId, input, output, isError }
      turn.toolBatches.set(ni, { kind, items: [item] })
      turn.toolByUseId.set(useId, { ...meta, i: ni, batchSlot: 0 })
      void cardkit.addElement(newCardId, batchElement(kind, ni, [item]), {
        type: 'insert_before', targetElementId: taskLiveAnchor(turn),
      })
      continue
    }
    // Task 工具:与新卡 addTool 一致,整个流程复用本 turn 同一面板(board 是
    // 累积快照,重复建多个相同面板无意义)。第一个 task 工具建槽,后续 replace。
    const rotatedTaskName = cards.asTaskToolName(meta.name)
    if (rotatedTaskName) {
      const isCreate = rotatedTaskName === 'TaskCreate'
      if (isCreate) turn.taskUpdateI = null
      else turn.taskCreateI = null
      const isFirst = (isCreate ? turn.taskCreateI : turn.taskUpdateI) === null
      if (isFirst) {
        if (isCreate) turn.taskCreateI = turn.toolCount++
        else turn.taskUpdateI = turn.toolCount++
      }
      const ti = (isCreate ? turn.taskCreateI : turn.taskUpdateI) as number
      turn.toolByUseId.set(useId, { ...meta, i: ti })
      const status: '⏳' | '✅' | '❌' = !done ? '⏳' : (isError ? '❌' : '✅')
      const el = cards.taskBoardElement(ti, s.taskBoard, { name: rotatedTaskName, status }, meta.resolvedNote)
      void (isFirst
        ? cardkit.addElement(newCardId, el, { type: 'insert_before', targetElementId: taskLiveAnchor(turn) })
        : cardkit.replaceElement(newCardId, cards.ELEMENTS.tool(ti), el))
      continue
    }
    const ni = turn.toolCount++
    turn.toolByUseId.set(useId, { ...meta, i: ni })
    const status: '⏳' | '✅' | '❌' = !done ? '⏳' : (isError ? '❌' : '✅')
    void cardkit.addElement(newCardId, cards.toolCallElement(ni, meta.name, input, output, status, meta.resolvedNote, meta.imageKey), {
      type: 'insert_before', targetElementId: taskLiveAnchor(turn),
    })
  }
}
