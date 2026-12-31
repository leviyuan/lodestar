/** Session 与 session-*.ts helper 共用的类型定义，不包含运行时导入。 */

import type { AgentProvider, AgentReasoningEffort, AgentTurnTrigger } from './agent-process'
import type { ConversationBranchBase, ConversationLaunch, ConversationRouting } from './conversation'
import type { TurnAnchor, TurnWrite } from './feishu'
import type { ChatAttachmentHandle, FileDeliveryHandle } from './file-delivery-types'

export interface TurnState {
  cardId: string
  /** 本轮开卡时实际运行的后端快照。持久模型选择可指向下一轮，不能反过来
   * 改写已经在跑的 turn footer。 */
  provider: AgentProvider
  /** 原生安全拦截把会话换到降级模型、或 Codex 上游换了模型时，改为实际回答的模型。 */
  model: string | null
  effort: AgentReasoningEffort | null
  /** 本轮已提醒过的子 Agent 局部降级（原模型→降级模型），同一对只发一次提醒卡。 */
  localRefusalNotices?: Set<string>
  /** Feishu message_id of the card — the target of urgent_app pushes.
   * Kept separate from cardId because cardkit's stream APIs operate on
   * card_id but the urgent_app endpoint takes message_id. */
  messageId: string
  /** open_id of the user who started this turn. Used to scope the
   * urgent_app push so only the initiator gets pinged (in case there
   * are other members in the group). Empty string → skip the ping. */
  userOpenId: string
  /** Input receipts and their card handoffs must settle before closing this turn. */
  steeringInflight?: Set<Promise<void>>
  /** What kicked off this turn. Kept explicit for turn lifecycle logic.
   *   'user_message'   — 用户消息批次
   *   'bg_task_resume' — 后台任务结算后 SDK 自发的恢复轮(无用户消息;
   *                      不开卡的话整轮正文会被丢弃)
   *   'scheduled_wakeup' — Claude SDK Cron 定时唤醒轮 */
  trigger: AgentTurnTrigger
  /** 本卡在会话里的 turn 编号，重绘输入面板标题时用（`📥 收到 (N) #n`）。 */
  turnNo?: number
  /** 模型用 `[[notice: 文字]]` 请求、还没推出去的手机通知（已经过 `clipNotice`）。 */
  agentNotice?: string
  /** 已从正文取下、还没写进卡片的通知框。`at` 是它在 `currentAssistantText` 里的位置，写卡时排在这之前的正文后面。 */
  pendingNotices?: Array<{ at: number; text: string }>
  /** 标签写完后这一轮还没收尾时先推送的计时，见 `Session.queueAgentNotice`。 */
  agentNoticeTimer?: ReturnType<typeof setTimeout>
  /** 中途的通知正在写摘要、加急。手机显示的是加急那一刻的摘要，所以下一条通知、收尾和群列表预览都让着它。 */
  agentNoticePush?: Promise<void>
  /** 中途插过话的人，和发起人一起收通知。 */
  steeredBy?: Set<string>
  /** 冷启动首轮「📥 收到 (N) 🚀」面板的输入原文与标题里的账号标注。进程就绪后
   *  用实际分配结果重绘这块面板，其他 turn 不带账号标注。 */
  userInputs?: string[]
  userInputAccountLabel?: string
  toolCount: number
  /** 本轮写成功的文件改动，供 `bk`/`fk` 列出。换卡会清空 `toolByUseId`，所以在结果回来时就记下。 */
  fileWrites?: TurnWrite[]
  /** `output` / `isError` are filled in by completeTool and kept so
   * card rotation can rebuild unfinished or failed tool panels. */
  toolByUseId: Map<string, {
    i: number
    name: string
    input: any
    resolvedNote?: string
    output?: string
    isError?: boolean
    imageKey?: string
    /** Set when this tool is part of a merged file-tool batch (Read run or
     * Edit run) — points to the batch's slot in `toolBatches[i].items`.
     * completeTool uses it to update the right row instead of rendering
     * a standalone panel. */
    batchSlot?: number
  }>
  /** Generated images finish uploading/rendering before their owning card closes. */
  imageDeliveryInflight?: Map<string, Set<Promise<void>>>
  /** 等待原轮次收尾时和其他取消提示一起处理，群解散时不再发消息。 */
  cancelledImages?: string[]
  /** `stop` 或后端进程退出：卡片马上收尾，没传完的文件在后台传完；图片赶不上嵌进卡片，改为单独发。 */
  filesInBackground?: boolean
  /** 换卡收旧卡时正在等上面的图片；`stop` 或进程退出时调用它，不再等。 */
  releaseImageWait?: () => void
  /** Current turn plan as reported by Codex app-server
   * turn/plan/updated. Deltas are only for the pre-authoritative
   * planning draft shown before this structure lands. */
  planSteps: Array<{ step: string; status: 'pending' | 'inProgress' | 'completed' | string }>
  planExplanation: string | null
  planUpdateCount: number
  goalUpdateCount: number
  contextCompactCount: number
  contextCompactionPending: Map<string, {
    i: number
    cardId: string
    notice: any
    created: boolean
    createFailure?: import('./cardkit').CardWriteFailure
    createPromise: Promise<boolean>
  }>
  /** Stable compaction identities already rendered to completion. Codex can
   * report the same physical compaction through item/completed and another
   * protocol surface; duplicates must not create a second timeline panel. */
  contextCompactionCompleted: Set<string>
  /** Completion mutations currently awaiting Card Kit confirmation. */
  contextCompactionCompleting: Set<string>
  /** Stable element indexes for end/event notices that had no start panel;
   * retained across a failed add so a duplicate can retry the same element. */
  contextCompactionEndOnly: Map<string, number>
  /** Last successfully observed completion time, used only to coalesce an
   * immediate anonymous duplicate from a second protocol surface. */
  lastContextCompactionCompletedAt: number
  lastContextCompactionWasAnonymous: boolean
  /** Consecutive file-tool calls collapse into a single panel: `Read` runs
   * render via `cards.readBatchElement`, `Edit`/`MultiEdit`/`NotebookEdit`
   * runs via `cards.editBatchElement`. Keyed by element index `i` so
   * completeTool can find the batch after its open-window closed (a
   * different-kind tool or new assistant segment has since arrived).
   *
   * `openBatchI` is the i of the batch currently accepting new calls of
   * its own kind; null once the run ends. A run of a different kind (or
   * any non-batch tool) closes the window — subsequent calls open a fresh
   * batch at a new i. */
  toolBatches: Map<number, {
    kind: 'read' | 'edit'
    items: Array<{ toolUseId: string; input: any; output: string | null; isError: boolean }>
  }>
  openBatchI: number | null
  /** Task 工具按类型分两个合并槽(连续同类调用复用同一面板,切类则前一类定稿):
   * - taskCreateI:连续 TaskCreate 合并成"创建任务"面板(列待办,按 #1#2#3 顺序),
   *   遇到任何非 Create 工具(含 TaskUpdate)即定稿,board 后续变化不再回写它。
   * - taskUpdateI:连续 TaskUpdate/List/Get 合并成"进度快照"面板(复制任务列表
   *   + 标记进行中/完成),遇到非该类工具即定稿。形成 timeline:
   *   创建面板(全待办) → 进度快照1 → 进度快照2 → ...
   *   null = 该类本 turn 还没活动槽。列表累积在 session 级(session.taskList),跨 turn 延续。 */
  taskCreateI: number | null
  taskUpdateI: number | null
  /** 实时任务总览区(task_board_live)是否已在本 turn 卡片建立。仅在本 turn 实际调用了
   *  Task 工具(含开卡窗口内的 TaskCreate/TaskUpdate)且列表非空时建立(footer 正前),之后
   *  列表有变化就 replace 内容。换卡时 startMidTurnRotate 在新卡重建。建立后它成为插入锚点 ——
   *  后续过程元素 insert_before 它而非 footer(见 session-tools.taskLiveAnchor)。per-turn。 */
  taskLiveInserted: boolean
  /** 实时计划区(plan_live)是否已在本 turn 卡片建立。codex 首次 turn/plan/updated
   *  触发建立(任务总览正上、footer 正前),之后每次 plan 更新 replace 成最新快照,
   *  让最新计划永远压在卡片末尾(对齐 claude 侧任务总览的常驻语义)。per-turn,
   *  swap 不重置(换卡由 startMidTurnRotate 重建)。 */
  planLiveInserted: boolean
  assistantSegmentCount: number
  currentAssistantSegmentId: string | null
  currentAssistantText: string
  /** 当前流式段已扫描 [[send: ...]] 标记的安全字节游标，确保完整标记一闭合即触发一次，不重扫已发标记。 */
  currentAssistantOutboundOffset?: number
  /** 换卡时新卡还没接手，正文只攒着不入卡：`open` 这一段还在写，`ended` 已经写完，新卡接手时入卡。 */
  assistantHold?: 'open' | 'ended'
  // Per-segment raw text. File markers are admitted during delta handling;
  // turn close finalizes the prose and publishes the independent file receipt.
  segmentTexts: Map<string, string>
  /** Per-card assistant raw-write tasks. A stream handler registers the task
   * synchronously before returning; turn close drains it before inspecting
   * dead elements or math-render tasks, so a just-completed segment cannot
   * start rendering after the card was disposed. */
  assistantWriteInflight?: Map<string, Set<Promise<boolean>>>
  /** Per-card: segments already replaced by math rendering (stripped text +
   *  inserted formula imgs). Final re-render passes (turn close / rotation
   *  old-card close) must skip these — re-replacing from raw text would
   *  clobber the rendered version back to degraded $$…$$ source. Keyed by
   *  cardId because rotation renumbers segments: old-card rendered state
   *  must not leak onto the fresh card (review #2). */
  mathRendered?: Map<string, Set<string>>
  /** Per-card in-flight math render promises. Turn close / rotation each
   *  drain only their own card's renders before the final raw-text pass —
   *  otherwise the raw replace wins the race, clobbers the not-yet-landed
   *  rendered version, and the late render writes hit a disposed card. */
  mathRenderInflight?: Map<string, Set<Promise<void>>>
  startedAt: number
  /** Footer phase timer. `Thinking` is model silence, `Writing` is buffered
   * assistant text, and `Working` is tool execution / visible non-text work. */
  footerStatusHandle: ReturnType<typeof setInterval> | null
  footerStatusStartedAt: number
  footerStatusLabel: string | null
  /** Codex 主 Agent 正在休眠；醒来之前页脚一直显示 `status`。 */
  sleeping?: { id: string; status: string }
  /** Coalesce clock ticks across phase changes while a write is pending. */
  footerStatusWriteCardId?: string
  /** Latest phase/clock snapshot to render when the current write finishes. */
  footerStatusPendingRender?: () => void
  /** Stop clock-only retries after their bounded request budget is exhausted.
   * Real phase changes, content and terminal transactions remain writable. */
  footerStatusFailedCardId?: string
  /** Mid-turn card-rotation lock. Set when we've fire-and-forget kicked
   * off `startMidTurnRotate` to open a fresh card — either proactively
   * (element count crossed CARD_ELEMENT_SOFT_LIMIT) or reactively (an
   * addElement write was rejected by Feishu — see onCardWriteFailure).
   * Stays set until rotation completes so concurrent stream handlers
   * don't all queue duplicate rotation attempts. null means "no rotation
   * in flight". */
  rotating: Promise<void> | null
  /** How many times this turn has rotated for capacity or supplemental input.
   * Informational only; pagination has no turn-wide cap.
   * Reset per turn (a fresh TurnState starts at 0). */
  rotateCount: number
  /** 仅统计容量错误触发的换卡，不限制次数。
   * 主动换卡不计入；schema、内容和网络错误不能通过换卡修复。 */
  failureRotateCount: number
  /** Rejected content in the current migration chain; value records whether
   * its repeated failure was reported. Cleared when pagination makes progress. */
  cardCapacityFailures: Map<string, boolean>
  /** Group notices by upstream cause across elements/operations/pages. Full
   * per-request diagnostics stay in the log; distinct errors remain visible. */
  cardWriteFailureNotices: Set<string>
  /** Replacement open failed. Pause footer refreshes; later content or turn
   * completion retries opening a card without disabling writes to the old one. */
  cardRotationFailed: boolean
  /** Codex 订阅进入「暂无可用账号 · 自动等待恢复」后本轮已发过一次加急通知；选出可用账号恢复后清零。 */
  quotaWaitNotified?: boolean
  /** 当前回复段（及紧邻的前置生图工具）内已处理过的出站路径，用于同段重复标记与生图后重复回显去重；
   * 段落收尾、主线程新工具、后台任务结算及回合中用户追加消息时清空，后续新输出的完整 [[send: ...]] 立即再次发送。 */
  outboundSeenPaths: Set<string>
  /** 聊天附件发到群里后计入；云空间文件在独立卡成功发送后计入。 */
  outboundSentPaths: Set<string>
  /** Chat attachments (≤ 30 MB), like cloud uploads: settle before the turn closes, cancelled by kill/restart. */
  chatAttachments?: ChatAttachmentHandle
  /** 云空间交付，一批一张卡：传完就发，之后再来的文件另开一批。换卡不影响，收尾等全部落定。 */
  driveDeliveries?: FileDeliveryHandle[]
}

export type Status = 'idle' | 'working' | 'awaiting_permission' | 'starting' | 'stopped'

export interface SessionOpts {
  /** 只在 daemon 中接入本群的原生用量统计。 */
  groupTpm?: import('./token-stats/group').GroupTpm
  /** Shared with AgentService so native children and background jobs use the same cards. */
  agentCards?: import('./agent-cards').AgentCards
  /** Daemon hook: persist its current alive-session snapshot whenever this
   * session starts, stops, exits, or changes process lifecycle. Scripts
   * that construct Session directly can omit it. */
  onLifecycleChange?: () => void
  /** Daemon hook:建临时群并按显式 launch/routing 启动一个 session。
   * `groupMode: 'reuse'` 表示同名群已存在时只把发起人拉进群,不新建也不重启会话。
   * `externalRequester` 表示发起人是外部联系人(本企业成员在外部群里发起时为 false);`ownerOpenId` 只在
   * 新群必须是外部群时给出(外部联系人发起,或本企业成员在外部群里发起),新建的外部群由该本企业成员当群主。 */
  onCreateTempSession?: (opts: {
    chatName: string
    userOpenId: string
    workDir: string
    routing: ConversationRouting
    launch: ConversationLaunch
    branchBase: ConversationBranchBase
    seedAnchors?: TurnAnchor[]
    groupMode?: 'create' | 'reuse'
    ownerOpenId?: string
    externalRequester?: boolean
  }) => Promise<{ ok: boolean; chatId?: string; error?: string; join?: 'added' | 'present' }>
  /** Daemon hook:解散临时群 + 清掉它的 Session 对象(bye 用)。
   * 外部群不能解散:`left` 表示会话已停止、机器人已退群,群留给群主手动解散;
   * `ok` 为 false 且 `left` 时机器人已不在群里,本地清理失败要报到别处。
   * `lockTarget`:从别的群发起(wt 删除)时在目标群 actor 里确认空闲再停止、解散;bye 本身就在该群 actor 里,不设。 */
  onDisbandTempSession?: (chatName: string, chatId: string, opts?: { lockTarget?: boolean }) => Promise<{ ok: boolean; error?: string; left?: boolean }>
  /** Daemon hook:从别的群进入目标群的消息/卡片 actor 执行(wt 删除 WT 群)。等待有上限,超时不执行并报错。 */
  runInChat?: <T>(chatId: string, task: () => Promise<T>) => Promise<T>
  /** Daemon-owned delegated Agents are outside Session.proc but must be
   * cancelled by stop/kill/restart and staged daemon shutdown. */
  onCancelAgentRuns?: (sessionName: string, chatId: string, reason: string) => Promise<void>
}

/** Per-turn delta extracted from the SDK `result` message — feeds the
 * "上一轮" line in the console panel. */
export interface LastTurnDelta {
  tokens: number | null // input + cache_creation + output for that turn; null 表示口径未知
  costUsd: number     // 可展示的本轮 dollar cost；Claude 后端不展示不可靠金额，固定为 0
  durationMs: number
}

/** Cumulative session counters. Reset on full restart (`clear`),
 * preserved across `restart`/resume and daemon-restart so the `hi`
 * panel reflects the user's total spend in this conversation
 * regardless of how many times the underlying CodexProcess has been
 * respawned. Resumed conversations start counting from the resume
 * point onward — the SDK doesn't replay historical usage on resume,
 * so a long pre-resume conversation shows up as zero here until the
 * first new turn lands. */
export interface CumStats {
  tokens: number
  costUsd: number
  turns: number
}
