import { isAgentSession } from './agent-session-registry'
import { queryDshRuntime } from './dsh-runtime'
import { isDshReasoningEffort } from './agent-process'
import { scrubAgentHostEnv } from './agent-env'
import { listAgyConversations } from './agy'
/**
 * Session — 1 Feishu chat ↔ 1 Codex app-server process ↔ 1 streaming card.
 *
 * Owns the CodexProcess lifecycle, the per-turn card state machine, and
 * the in-flight permission map.  Wires Codex app-server events into Card
 * Kit ops, and wires Feishu inbound (text + card-action callbacks) into
 * Codex turns.
 *
 * Tool tracking, AskUserQuestion flow, permission rendering, command
 * routing and model/task/wt/compact panels live in sibling
 * session-*.ts modules. Fields touched by those helpers carry no
 * `private` modifier — convention is "no modifier = package-internal,
 * only the session-*.ts helpers should touch it."
 */

import { existsSync, statSync } from 'node:fs'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { isAbsolute } from 'node:path'
import {
  CODEX_EFFORT,
  CodexRpcResponseError,
  CodexProcess,
  diffUsageTotals,
  effectiveTurnTokens,
  isCodexReasoningEffort,
  type CanUseToolRequest,
  type CodexReasoningEffort,
  type CodexUsage,
  type CodexResultMeta,
  type ContextCompactedNotification,
  type HookCallbackRequest,
  type PlanDelta,
  type TokenUsageUpdated,
  type ThreadGoal,
  type TurnPlanUpdated,
} from './codex-process'
import {
  bgTaskTypeOf,
  bindBgAgentLaunch,
  ownsBgTool,
  liveElapsed,
  type LiveElapsedMode,
} from './cards/background'
import { shellCommandPresentation } from './cards/shell-command'
import {
  AGENT_PROVIDERS,
  CLAUDE_EFFORT,
  SESSION_INIT_TIMEOUT_MS,
  agentProviderLabel,
  isAgyReasoningEffort,
  isClaudeReasoningEffort,
  type AgentProcess,
  type AgentProcessEventMap,
  type AgentProvider,
  type AgentReasoningEffort,
  type AgyReasoningEffort,
  type ClaudeReasoningEffort,
  type ModelRefusalNotice,
  type ModelReroutedNotice,
} from './agent-process'
import { config } from './config'
import { createAgentProcess } from './agent-launch'
import { agentApiUrl } from './agent-runtime'
import { createAgentCards } from './agent-cards-runtime'
import type { AgentCards } from './agent-cards'
import { SessionBackground, type TaskReport } from './session-background'
import { getTokenSource, getTokenSourceForAccount, listEnabledTokenSourcesByAgent, tokenSourceProcessRevision, tokenSourceRuntimeModel, type TokenSource } from './token-source'
import { boundCodexAccount, codexAccountInUse, codexAccounts, codexLoginExpired, DEFAULT_CODEX_ACCOUNT, isCodexLoginPending, processCodexAccount } from './codex-accounts'
import { automaticCodexAccountId, hasOtherCodexAccount, requireUsableCodexAccount } from './codex-account-scheduler'
import { isCodexLoginDead } from './usage-cache'
import { CodexAccountProcess } from './codex-account-process'
import { waitForLiveCodexUsage } from './codex-live-usage'
import { claudeAccounts, DEFAULT_CLAUDE_ACCOUNT, processClaudeAccount } from './claude-accounts'
import { recordClaudeSessionAccount } from './claude-session-accounts'
import { runsClaudeModel } from './claude-models'
import { USER_MESSAGE_TOOL } from './claude-user-message'
import { enrollClaudeAccount } from './claude-account-selection'
import { countActiveClaudeSessions } from './session-activity'
import { codexAccountCard } from './cards/codex-account'
import { consoleProjectContent, consoleUnifiedUsageContent } from './cards/console'
import { tpmContent, tpmElement, tpmTitle } from './cards/tpm'
import { GROUP_TPM_WAIT_MS, subagentSessionId, tpmWithin } from './token-stats/tpm'
import { accountUsageError } from './cards/account-usage'
import {
  claudeTranscriptPath,
  type BgTaskStartedEvent,
  type BgTaskProgressEvent,
  type BgTaskUpdatedEvent,
  type BgTaskSettledEvent,
} from './claude-agent-process'
import * as cardkit from './cardkit'
import * as cards from './cards'
import * as feishu from './feishu'
import { withChatMessageOrder } from './chat-message-order'
import { formatChatFeishuError, redactMemberIds, redactPersonIdentifiers } from './feishu-errors'
import { formatLogDiagnostic, log, logError, logDiagnostic } from './log'
import { MANAGED_CLAUDE_PLUGIN_DIR } from './paths'
import { RestartContinuationQuotaWaitError } from './daemon-session-recovery'
import { captureCodexUsageCache } from './usage'
import { codexCreditsSummary } from './cards/usage'
import { readCodexAccountUsage, readTokenSourceAccountUsage, tokenSourceUsageAccount, type AccountUsage } from './account-usage'
import { claudeWeeklyUsageWindow } from './claude-usage'
import { agyModelUsageWindows } from './agy-usage'
import { refreshTokenSourceUsageSoon } from './token-source-cache'
import {
  contextLimitFromAppServer,
  contextTokensFromUsage,
} from './context-window'
import {
  agentNoticeTag,
  agentNoticeText,
  clipNotice,
  extractSendMarkerPaths,
  isLodestarConfigFile,
  normalizeOutboundPath,
  noticeLineText,
  scanSendMarkerPaths,
  stripAgentNotices,
} from './outbound-markers'
import { withSteeringNote } from './instructions'
import * as sessionMultimsg from './session-multimsg'
import * as mathRender from './math-render'
import type { TurnState, Status, SessionOpts, LastTurnDelta, CumStats } from './session-types'
import type { RequesterTenant } from './requester-tenant'
import * as sessionTools from './session-tools'
import * as sessionAsk from './session-ask'
import * as sessionPermission from './session-permission'
import {
  codexRequestRetryLabel,
  diagnosticIdLabel,
  messageOf,
  type FooterTimer,
  type LifecycleProgressOpts,
  type ModelActionResult,
  type StatusCardHandle,
  type WorktreeActionResult,
} from './session-util'
import * as sessionCommands from './session-commands'
import { autoBtwEnabled } from './auto-btw'
import * as sessionCompact from './session-compact'
import * as sessionModel from './session-model'
import * as sessionAgentIdentities from './session-agent-identities'
import { createChatAttachmentDelivery, createFileDelivery, mergeDeliveryVolumes } from './file-delivery-runtime'
import type { ChatAttachmentHandle, FileDeliveryHandle } from './file-delivery-types'
import * as sessionWorktree from './session-worktree'
import * as sessionTemp from './session-temp'
import {
  validateConversationLaunch,
  type ConversationBranchBase,
  type ConversationCheckpoint,
  type ConversationLaunch,
  type ConversationRef,
  type ConversationRouting,
  type ConversationSummary,
  type PendingConversationLaunch,
} from './conversation'

export type { SessionOpts } from './session-types'

function findCodexRpcResponseError(
  error: unknown,
  seen = new Set<unknown>(),
): CodexRpcResponseError | null {
  if (error instanceof CodexRpcResponseError) return error
  if (!error || (typeof error !== 'object' && typeof error !== 'function') || seen.has(error)) return null
  seen.add(error)
  if (error instanceof AggregateError) {
    for (const nested of error.errors) {
      const found = findCodexRpcResponseError(nested, seen)
      if (found) return found
    }
  }
  if (error instanceof Error && error.cause !== undefined) {
    return findCodexRpcResponseError(error.cause, seen)
  }
  return null
}

function compactionKey(notice: ContextCompactedNotification): string {
  return notice.itemId || notice.turnId || '__latest__'
}

function compactionReceiptKeys(notice: ContextCompactedNotification): string[] {
  const keys: string[] = []
  if (notice.itemId) keys.push(`item:${notice.itemId}`)
  if (notice.turnId) {
    keys.push(`turn:${notice.threadId ?? notice.sessionId ?? '-'}:${notice.turnId}`)
  }
  return keys
}

function latestPendingCompactionKey(turn: TurnState): string | null {
  let key: string | null = null
  for (const k of turn.contextCompactionPending.keys()) key = k
  return key
}

function mergeCompactionNotices(
  start: ContextCompactedNotification | undefined,
  end: ContextCompactedNotification,
): ContextCompactedNotification {
  if (!start) return end
  return { ...start, ...end, phase: 'end' }
}

const FOOTER_THINKING_PREFIX = 'Thinking...'
const FOOTER_WRITING = 'Writing...'
const FOOTER_WORKING = 'Working...'
/** Raw characters fed to the sanitizer for the 40-character chat-list preview. */
const SUMMARY_SOURCE_CHARS = 512
const SESSION_INIT_NOTICE_MS = 10_000
/** 提前换卡，为在途写入和复杂嵌套元素留出余量。
 * Feishu 的容量按卡片结构计数；实际 300305 容量错误另触发换卡。 */
const CARD_ELEMENT_SOFT_LIMIT = 50

const MAX_CONTEXT_COMPACTION_RECEIPTS = 256
const ANONYMOUS_COMPACTION_DEDUPE_MS = 10_000
/** 模型写完通知标签后，等这一轮收尾的时间：写在最后的，收尾紧随其后，文件送达、卡片定稿后再推送；
 * 到时还没收尾，就是中途的消息（答完用户插进来的提问接着干活，或 Antigravity 的后台命令占着这一轮），立即推送。 */
const AGENT_NOTICE_CLOSE_GRACE_MS = 2_000
const BACKGROUND_TOOL_LIMIT = 256
type BackgroundInput = Pick<BgTaskStartedEvent, 'command' | 'prompt' | 'requestedEffort'> & {
  monitor?: boolean
  taskId?: string
  /** Main-thread launches only, until this tool's receipt arrives. */
  mainCommand?: {
    description?: string
    startedAt: number
    settled?: { event: BgTaskSettledEvent; at: number }
  }
}

function requestedChildEffort(input: any): string | undefined {
  return isClaudeReasoningEffort(input?.effort) ? input.effort : undefined
}

/** A turn closed with messages queued behind it: the batch continues on a new
 * card, which owns the normal completion states, not an interruption. */
const MID_TURN_HANDOFF_SUFFIX = '📨 转交新卡'
/** Claude Agent SDK does not emit stream `init` until the first user input.
 * Still give synchronous/early startup failures a chance to surface before
 * presenting the session as ready. */
const CLAUDE_STARTUP_GRACE_MS = 250
/** Turn content that an Antigravity wake-up card buffers while it is still opening (see TurnOpenOwner.bufferedEvents). */
const OPEN_WINDOW_BUFFERED_EVENTS: ReadonlySet<string> = new Set([
  'assistant_text', 'assistant_block_stop', 'tool_use', 'tool_result', 'can_use_tool',
  'turn_plan_updated', 'thinking_progress', 'input_batch_end',
])

/** A mid-turn batch handed to `steerUserText`, kept until native consumption or turn end. */
interface SubmittedSteering {
  proc: AgentProcess; epoch: number; generation: number; turn: TurnState
  consumed: boolean
  /** `steerUserText` resolved true or failed; false while the submission is still in flight. */
  submitted: boolean
  /** The turn's result arrived while the submission was in flight; the submission settles it. */
  turnEnded: boolean
  batch: Array<{ text: string; wireText: string; userOpenId: string; msgId: string }>
  reactions: Map<string, string>
}

interface TurnOpenOwner {
  token: number
  proc: AgentProcess | null
  procEpoch: number
  sawResult: boolean
  terminalSuffix?: string
  terminalForcePush: boolean
  pendingCompactions: ContextCompactedNotification[]
  /** True only when this card open was triggered by an SDK init for a turn
   * that is already running. Eager user/drain opens happen before input is
   * sent, so compaction events in that window belong to an older turn. */
  backendTurnStarted: boolean
  /** 卡片还没落地时用户发了 stop：开卡方落地后以「🛑 打断」收尾，不再提交输入或继续这一轮。 */
  userStopped: boolean
  /** Antigravity 开卡期间缓冲正文、工具、提问与计划事件。 */
  bufferedEvents?: Array<() => void>
  /** 开卡期间 Claude 的写卡动作先缓存，任务状态同步更新。后端已开始的回合若在开卡期间结束，
   * 从 result 起的所有后续事件都等开卡释放后按序处理，下一轮 init 才能开自己的卡。用户的卡此时还没送入消息，
   * 遇到的 result 属于 Claude 自己开始的一轮：立即处理，不能留到落地后收掉这张卡。 */
  claudeOpen?: { events: Array<() => void>; resultReceived: boolean; bufferWrites: boolean }
  /** Resolves exactly once when this owner is released or invalidated. Same-
   * process follow-up opens await it instead of replacing openingTurnOwner. */
  done: Promise<void>
  resolveDone: () => void
}

interface TurnCloseSnapshot {
  previousNotice?: Promise<void>
  workload?: Promise<cards.SessionWorkload>
  trackedBackground: number
  turn: TurnState
  lastUserOpenId: string
  proc: AgentProcess | null
  contextTokens: number | null
  contextLimit: number | null
  lastTurnDelta: LastTurnDelta | null
  lastTurnUsage: CodexUsage | null
  tokenSourceId: string | null
  tokenSource: TokenSource | undefined
  codexUsage: ReturnType<typeof captureCodexUsageCache> | null
  currentBatchReactionIds: Map<string, string>
  pendingReactionIds: Map<string, string>
}

/** 没能建卡的一轮落在群里的正文消息；`notice` 表示模型写了通知标签。 */
interface CardlessReport {
  messageId: string
  notice: boolean
}

/** 正常结束，或因排队消息转交新卡（这一轮的回复同样写完了）；打断、出错、退出不算。 */
function endsNormally(suffix: string | undefined): boolean {
  return !suffix || suffix === MID_TURN_HANDOFF_SUFFIX
}

/** 出错收尾写进摘要的文字：立即加急；有排队消息时先不推，它们没能接上才补推这张卡。
 * 全文在页脚。 */
function errorNotice(suffix: string | undefined): string | undefined {
  return suffix && /^[⚠❌]/u.test(suffix) ? clipNotice(suffix.replace(/\s+/g, ' ')) : undefined
}

/** 读取 `[runtime].live_elapsed`;缺 runtime 时回退 bucket(测试 mock 常只 stub claude)。 */
function liveElapsedMode(): LiveElapsedMode {
  return config.runtime?.live_elapsed ?? 'bucket'
}

/** footer 状态文案:状态词 + 耗时标签。
 *  bucket 模式:相对档位(<30s / <1m / …),只在边界 push;
 *  second 模式:按时长选择单位,前 10m 每 1s push,之后按 5m 档位。
 *  见 startFooterTimer / startFooterStatus。*/
function timedStatus(status: string, startedAt: number): string {
  return `${status} (${liveElapsed(Date.now() - startedAt, liveElapsedMode()).label})`
}

/** 状态可能含上游原文。保留计时档位（如 <30s）的字面写法；数字不能作为标签名。 */
function statusMarkdown(text: string): string {
  return cards.sanitizeMarkdownForCardKit(text).replace(/&lt;(?=\d+[sm]\))/g, '<')
}

/** The Codex subscription account a live process actually runs on. Null for everything else: API relay
 * processes are never bound to an account, and a process still choosing one or waiting for quota has no
 * settled account to show. Never the chat's next-start selection. */
function liveCodexAccount(proc: AgentProcess): string | null {
  if (proc.provider !== 'codex' || proc.codexAccountSelectionMode?.() === null) return null
  if (proc.turnRetry?.reason === 'quota' && proc.turnRetry.phase === 'waiting') return null
  return boundCodexAccount(proc)
}

function cardFailureDetails(failures: cardkit.CardWriteFailure[]): string {
  return failures.length
    ? failures.map(failure => `${failure.operation}: ${formatChatFeishuError(failure)}`).join('\n')
    : formatChatFeishuError(undefined)
}

/** One upstream outage can reject every tool on a card. Item IDs, request
 * paths and log IDs identify attempts, not distinct causes; keep them in the
 * full diagnostics while grouping notices by the upstream rejection. */
function cardFailureNoticeKey(code?: number, failure?: cardkit.CardWriteFailure): string {
  let message = failure?.apiMessage ?? failure?.message ?? 'MISS'
  for (const id of [failure?.cardId, failure?.elementId, failure?.targetElementId]) {
    if (id) message = message.split(id).join('<id>')
  }
  message = message.replace(/^cardkit\s+\S+\s+\S+\s+HTTP\s+\d+:\s*/i, '')
    .replace(/\s+log_id=\S+/gi, '').replace(/\s+/g, ' ').trim()
  return `${code ?? 'MISS'}:${failure?.httpStatus ?? 'MISS'}:${message}`
}

function backgroundFailureNotices(error: unknown): string[] {
  if (error instanceof AggregateError && error.errors.length) {
    return error.errors.flatMap(backgroundFailureNotices)
  }
  return [messageOf(error)]
}

export class Session {
  /** Process-wide registry of every Session ever constructed in this daemon.
   * Used by the `hi` console panel to enumerate sibling sessions across
   * Feishu groups. Sessions are never removed (matches the daemon's
   * `sessions` map lifecycle — one Session per chat for the daemon's
   * lifetime). Callers should filter on `isRunning()` when they only
   * want currently-alive Codex processes. */
  static readonly all: Set<Session> = new Set()

  // ── package-internal state (touched by session-*.ts helpers) ──
  proc: AgentProcess | null = null
  /** Lifecycle operations that can replace `proc` are serialized per Session.
   * The daemon deliberately dispatches Feishu messages concurrently so two
   * `restart` commands can overlap; without this gate both callers can observe
   * `proc === null` while the first kill is pending and each spawn a process. */
  private lifecycleTail: Promise<void> = Promise.resolve()
  /** Generation of the process currently owned by this Session. Event
   * listeners capture it at wire time so a late event from a killed/replaced
   * process cannot mutate the new process' turn, queue, usage, or cards. */
  private procEpoch = 0
  /** Process currently being stopped by a serialized lifecycle operation.
   * While set, every event except `exit` is ignored. */
  private stoppingProc: AgentProcess | null = null
  /** A stop/kill timed out while this process still reports alive. Keep the
   * handle attached and block all new input/spawns until a real exit arrives
   * or a later explicit stop/restart successfully confirms termination. */
  private blockedProc: AgentProcess | null = null
  private blockedProcReason: string | null = null
  private agentCapability: string | null = null
  /** Spawn-affecting token-source revision captured for each owned process.
   * Same source id with rotated credentials/base URL must still replace the
   * idle child after the registry is rebuilt. Weak keys avoid lifecycle leaks. */
  private readonly procSourceRevisions = new WeakMap<AgentProcess, string | null>()
  currentTurn: TurnState | null = null
  /** Item-scoped compaction ownership survives a turn-card close so a late
   * completion cannot attach itself to the next turn. Completed receipts keep
   * no TurnState reference and are bounded as duplicate tombstones. */
  private contextCompactionReceipts = new Map<string, {
    ownerId: number | null
    completed: boolean
    completedAt: number
    completionKey?: string
    hasItemAlias: boolean
  }>()
  private contextCompactionOwnerIds = new WeakMap<TurnState, number>()
  private contextCompactionOwnerSequence = 0
  private lastManualContextCompactionCompletedAt = 0
  private lastManualContextCompactionWasAnonymous = false
  /** Native children are visible immediately; foreground shell tasks stay pending. */
  backgroundTasks: cards.BgTaskEntry[] = []
  pendingBgTasks: cards.BgTaskEntry[] = []
  private readonly agentCards: AgentCards
  private readonly backgroundPanel = new SessionBackground({
    pendingSettings: task => this.proc?.pendingChildSettings?.(task.id, task.toolUseId),
    notificationBatch: runId => this.proc?.notificationBatch?.(runId),
    reportFailure: error => this.reportBackgroundWriteFailure(error),
    evict: tasks => {
      this.backgroundTasks = this.backgroundTasks.filter(task => !tasks.has(task))
      for (const task of tasks) {
        if (!task.toolUseId) continue
        this.backgroundInputs.delete(task.toolUseId)
        this.nativeAgentTools.delete(task.toolUseId)
      }
    },
  })
  private backgroundRefreshTimer: ReturnType<typeof setTimeout> | null = null
  private backgroundSync: Promise<boolean> | null = null
  private readonly backgroundWriteErrors = new Set<string>()
  private nativeAgentTools = new Map<string, { confirmed: boolean; modelObserved: boolean; input: any }>()
  /** Concurrent Claude starts may lack a tool ID. Accumulate each native
   * record by task ID until a receipt associates it with its visible slot. */
  private readonly unboundAgentStarts = new Map<string, cards.BgTaskEntry>()
  /** turn 收尾后有后台任务结算 → SDK 会自发开一轮恢复轮(task_notification
   *  合并结果),该轮 init 没有伴随用户消息。置位后,下一个无用户批次的 init
   *  据此开 bg_task_resume 卡承接输出;任何 turn 开卡即消费(结算通知会被
   *  并入那一轮),避免陈旧标记把无关的空 init 误判成恢复轮。 */
  private bgResumePending: false | 'completed' | 'update' = false
  /** Claude 无用户批次也无 bgResumePending 的 init（如 <agent-message>、<cross-session-message>、Monitor 事件或前轮进行中结算的连续通知轮）：
   * 裸 init 本身不开卡，收到主线程首条真实活动（思考、正文、工具或提问）时立即开恢复卡并回放该活动；
   * 用户消息先到时这一轮并入用户的卡（见 sendClaimedUserText）。 */
  private unclaimedClaudeInit = false
  /** Tool inputs and SDK task starts can arrive in either order, even across card changes. */
  private readonly backgroundInputs = new Map<string, BackgroundInput>()
  /** 无 currentTurn 时到达的 assistant 正文(恢复轮开卡前的窗口期 / 开卡
   *  失败)。openTurnCard 落地时并入新卡;result/exit 时纯文本兜底推送。
   *  决不静默丢弃(2026-07-04 etmmo 终报告事故:恢复轮 6.6KB 合并终报告
   *  整轮无卡,appendAssistant 首行 return 全部丢光,飞书无痕)。
   *  只在"合法无卡窗口"缓冲(openingTurn 正在开卡 / bgResumeCardless 恢复轮
   *  开卡失败续窗);其余无卡场景(被打断的轮尾、kill 窗口残字)一律丢弃,
   *  否则会被错误推送或并入下一张不相干的卡。 */
  private orphanAssistantSegments: string[] = []
  private orphanOutboundScannedCount = 0
  private orphanAssistantCurrent = ''
  private orphanAssistantOutboundOffset = 0
  private readonly orphanOutboundSeenPaths = new Set<string>()
  /** 恢复轮 openTurnCard 失败后置位:该轮此后再无卡,正文继续进孤儿缓冲直到
   *  result 纯文本兜底。区别于 openingTurn(仅开卡 await 窗口)。后端这一轮仍在跑:
   *  新消息排队、stop 打断它(stopCardlessTurn)、cm 拒绝,与有卡的轮次一致。 */
  bgResumeCardless = false
  pendingPermissions = new Map<string, { toolUseId: string; permissionSuggestions?: unknown; displayed?: boolean }>()
  /** Open AskUserQuestion tool calls — keyed by tool_use_id. Codex and
   * Claude both route AskUserQuestion through the can_use_tool flow;
   * we have to thread the permission `requestId` through here so the
   * answer (option click OR custom text submit) can resolve the
   * permission with `updatedInput.answers` populated.
   * `deferredAnswer` covers the race where the user clicks/submits
   * BEFORE can_use_tool arrives (addTool fires on the assistant
   * message; can_use_tool is a separate control_request that lands
   * slightly later). */
  pendingAsks = new Map<string, {
    questions: cards.AskQuestion[]
    i: number
    requestId?: string
    /** 累计答案 — key 是 question 原文 (SDK 把这条 record 格式
     * 化进 tool_result), value 是用户选的 option label 或自定
     * 义文字。全部 question 都答完时一并塞进 updatedInput.answers
     * 发回 SDK。 */
    answers: Record<string, string>
    /** 已答详情 (按 question idx 索引)，用来给历史面板和 terminal
     * 状态画选中态。answers 同步累计，但这里多保留 customText /
     * optionIdx 字段以便 UI 区分两种回答路径。 */
    answered: Map<number, cards.AskAnswered>
    /** 当前展示的 question idx。undefined 表示全部答完 (terminal)
     * —— 这时若 requestId 已就位则 finalize；否则等 renderPermission
     * 一来立即 finalize。 */
    currentIdx?: number
    /** Send a phone notification only when this ask becomes answerable. */
    announced?: boolean
    announcementVersion?: number
    /** 问题卡和续卡使用同一份问答状态，只有最新一次写入失败才需要文字提示。 */
    panelVersion?: number
    textPromptIdx?: number
    displayedIdx?: number
  }>()
  /** Thread-scoped goal reported by Codex app-server. Pure progress
   * accounting updates refresh this snapshot without adding card elements;
   * only objective/status/budget changes are rendered. */
  currentGoal: cards.ThreadGoal | null = null
  status: Status = 'stopped'

  // ── strictly private state ──
  /** Number of daemon writes handed to the backend but not yet claimed by an
   * authoritative backend turn boundary (`init`/`turn_started`). Next-turn
   * batches use one `sendUserText`; native steering does not claim a new
   * turn, so production keeps this at 0 or 1. A boundary belonging
   * to an already eager-opened card must still consume the claim before the
   * currentTurn/openingTurn guard returns; otherwise the next Claude
   * task-notification init is misclassified as a user batch and opens an empty
   * `trigger=user_message inputs=0` card. */
  pendingUserMessageCount = 0
  /** Not yet submitted: drained into a native active turn when supported,
   * otherwise submitted together at the next turn boundary. */
  pendingMidTurnMsgs: Array<{ text: string; wireText: string; userOpenId: string; msgId: string }> = []
  private steeringSend: Promise<void> | null = null
  /** A boundary or new input arrived while `steeringSend` was in flight. */
  private steeringRetryWanted = false
  private steeringGeneration = 0
  private submittedSteering = new Map<string, SubmittedSteering>()
  private steeringBoundary: {
    turn: TurnState; proc: AgentProcess; epoch: number; generation: number
    inputs: string[]; inputIds: string[]; collecting: boolean; start: () => void
    reactionOwners: Array<{ batch: Array<{ msgId: string }>; reactions: Map<string, string> }>
    events: Array<() => void>
    /** 本轮的 result 已在换卡期间到达（暂存在 events 里）。 */
    resultReceived?: boolean
  } | null = null
  /** 下一个 turn 的 user inputs 暂存区。所有 sendUserText 的 wireText 在
   * sendUserText 之前 push 这里;openTurnCard 创建 turn 时一次性取走 + clear。
   * mainConversationCard 把这些 wireText 渲染成顶部"📥 收到 (N)"折叠面板,
   * 让用户在卡片自己里就能看到这一轮触发了什么(不必滚群里找原消息)。
   * 已追加的消息触发续卡并显示在新卡顶部；仍待下一轮的消息由
   * drainMidTurnAndOpen 在开卡前统一 push。 */
  pendingTurnInputs: string[] = []
  /** 用户用 `>>>`(≥3 个 >)主动开启的多条消息缓冲。null = 当前不在多条
   *  收集模式;非 null = 正在累积,直到 `<<<`(≥3 个 <)收尾合并成一条
   *  onUserMessage。跟 pendingMidTurnMsgs 不同:后者是 turn 进行中被动到达
   *  的排队,这个是用户显式分段。状态机在 session-multimsg.ts,永不超时。*/
  multiMsgBuffer: sessionMultimsg.MultiMsgSegment[] | null = null
  /** multiMsgBuffer 里每条消息上挂的 📌 reaction_id('' = addReaction 还在
   *  飞)。flush 时释放 📌,clear 时换成 ❌。*/
  multiMsgReactions = new Map<string, string>()
  /** Most recent userOpenId seen via `onUserMessage`. Used only when a
   * merged batch fires its init event and the daemon needs *some* open_id
   * to scope the eventual `urgent_app` push — there's no obviously right
   * answer when N messages from possibly different users collapse into
   * one turn, and "the most recent sender" is a defensible default for
   * the single-user private-bot scenario this product targets. */
  lastUserOpenId = ''
  /** Feishu message_ids of user messages that arrived while the daemon
   * was busy (turn in flight or mid-open), mapped to the `reaction_id`
   * of the `OneSecond` reaction placed at arrival. The reaction_id is
   * removed when the supplemental card is successfully sent. Native
   * consumption and submit ACKs keep it visible while the card is pending.
   * Stop/exit and terminal cleanup also release their owned reactions.
   * User feedback (2026-05-15): replacing OneSecond with a second
   * CheckMark stacked two emojis on the same row; cleaner UX is
   * "queued → released" via removal, not "queued → done" via
   * stacking. */
  pendingReactionIds = new Map<string, string>()
  /** Snapshot of `pendingReactionIds` taken when the init handler
   * claims a merged batch — these are the Feishu messages whose
   * OneSecond reactions are the currently-open turn's responsibility
   * to clear (via deleteReaction). Empty for eager-opened solo turns. */
  currentBatchReactionIds = new Map<string, string>()
  /** Count of `system/init` events seen this subprocess. The first one is
   * the boot init (claimed by whichever user message lands first); later
   * ones can mark the start of SDK-driven queued user message draining.
   * Reset on stop/restart/exit
   * since `init` re-fires after every spawn. */
  private initCount = 0
  /** Sync guard set before any `await` in the eager-open path of
   * `onUserMessage`, cleared after `currentTurn` is set. Closes the race
   * where an SDK-emitted `init` event lands during the eager open's
   * Feishu API await — without this, the init handler would observe
   * `currentTurn === null && queue empty` (we've already shifted) and
   * incorrectly open a second card for the same user message. The flag
   * tells the init handler "an eager open is already
   * claiming the slot, stand down". */
  openingTurn = false
  private openingTurnOwner: TurnOpenOwner | null = null
  private turnOpenSequence = 0
  /** Every captured close remains registered until its terminal CardKit
   * transaction finishes. Lifecycle replacement waits this set even after
   * closeTurnCard has synchronously removed the old turn from currentTurn. */
  private turnCloseInflight = new Set<Promise<void>>()
  private closingNotice?: Promise<void>
  private fileDeliveries = new Set<Pick<FileDeliveryHandle, 'cancel'>>()
  private volumeMerge?: Promise<void>
  /** 正在合并分卷时才有。`stop` 只取消它，Agent 交付的文件照常传完。 */
  cancelVolumeMerge?: (reason: string) => boolean
  private fileCancellationNotice: Promise<unknown> = Promise.resolve()
  private turnCounter = 0
  /** One-shot: user invoked `stop` during the current turn. Set right
   * before `sendInterrupt`; consumed by the next `result` handler so it
   * does not overwrite the 🛑 footer already painted by the stop path.
   * Reset by exit handler for the proc-died-before-result case. */
  userInterrupted = false
  // Last known resumable thread id. Persisted once a turn starts, so
  // `restart` can resume an in-flight conversation even if the daemon
  // exits before the turn finishes.
  lastSessionId: string | null = null
  private lastSessionRef: ConversationRef | null = null
  selectedProvider: AgentProvider = 'claude'
  selectedModel: string | null = null
  selectedEffort: AgentReasoningEffort | null = null
  /** 当前 token source id(账号)。token source 决定 agent + 凭据 + 模型 + 额度查询。
   *  null = 未配 token source,走旧路径(provider/model 自治)。 */
  selectedTokenSourceId: string | null = null
  modelPanels = new Map<string, sessionModel.ModelPanelState>()
  modelSettingsChange: sessionModel.ModelSettingsChange | null = null
  modelSettingsChangesClosed = false
  modelPanelRefreshEpoch = 0
  /** 补录应答态:点「➕ 补录模型」后置位,下一条群消息(裸词命令除外)作为
   *  模型名消费(校验/补录)。一次性,消费或取消即清。cardMessageId 是补录
   *  提示卡的消息 id —— 消费后原位更新它(通过→effort 卡;失败→红字),
   *  不单发群消息(和正常消息流混淆会产生"下条是否还是模型名"的歧义)。 */
  modelCustomPrompt: { sourceId: string, panelId: string, cardMessageId: string } | null = null
  private startedAt: number = 0
  private procAttachedAt = 0
  private cumStats: CumStats = { tokens: 0, costUsd: 0, turns: 0 }
  private lastTurnDelta: LastTurnDelta | null = null
  private currentTurnUsageBaseline: CodexUsage | null = null
  private currentTurnUsageBaselineKnown = false
  private lastTurnUsage: CodexUsage | null = null
  /** Resume path can restore a historical thread without replaying its
   * absolute token totals into the new subprocess. Until we observe one
   * fresh absolute total snapshot, the next turn's baseline is unknown
   * and must not be guessed as zero. */
  private usageTotalsSeedUnknown = false
  private resumePersistenceError: string | null = null
  /** A failed daemon recovery must not turn the next queued message into a
   * fresh conversation. Retain this intent until an explicit lifecycle action
   * or a successful recovery resolves it. */
  private daemonRestoreRequired = false
  /** Set while the `compact` command owns a status card for a standalone
   * compaction. Suppresses the generic no-turn compaction text alert;
   * command feedback is rendered on that status card instead. */
  manualContextCompactionPending = false
  /** A stop/kill/restart ended the pending `compact`; its status card says so. */
  manualContextCompactionCancelled = false
  /** The pending `compact` was handed to the backend. Before that (its status card is still opening) a cancel only
   * marks it: the command then ends as cancelled without interrupting an idle backend. */
  manualContextCompactionDispatched = false
  /** Claude Code Task 工具(TaskCreate/Update/List/Get)的任务列表镜像。codex
   * 的 TodoWrite 一次就带完整列表,直接渲染即可;但 Claude Code 把它拆成 4
   * 个单点工具,只有 TaskList 才有完整快照。这里跨 turn / rotate 累积一份
   * 以 task id 为 key 的 board(官方 todo-tracking 文档推荐的做法),每次 Task
   * 工具完成时由 session-tools.ts 应用原生结果,渲染整个 board 而非孤立的单条。
   * 未完成任务跨 turn 延续,往轮已完成项在回合结束时归档隐藏,连续多轮未推进的遗留项自动过期,
   * 且仅在本轮实际调用 Task 工具时在卡上展示总览 —— 见 cards/task-board.ts。 */
  taskList: cards.TaskListMirror = cards.newTaskListMirror()
  /** 没进卡片面板的 Task 工具调用(开卡窗口、无卡续写轮、子 Agent 里的调用):原生任务列表
   * 整个会话共用,结果到了照样记进 taskList。tool_use_id → 工具名与输入,有上限。 */
  taskCallsOutsideCard = new Map<string, { name: cards.TaskToolName; input: any }>()
  /** 开卡窗口内是否已有 TaskCreate/TaskUpdate 更新了任务列表(开卡落地时补建实时任务总览)。 */
  taskTouchedBeforeCard = false

  /** 当前任务板(镜像里的列表)。 */
  get taskBoard(): cards.TaskBoardEntry[] {
    return this.taskList.board
  }

  /** 当前进程的原生任务列表归属(Claude Code 按会话 id 存放任务列表)。只有活着的 Claude
   * 进程才有;会话 id 在第一条输入后才到,之前只有原地续接能确定(续接目标),新建与 fork
   * 的新会话 id 未知时返回 null。 */
  taskListSessionId(): string | null {
    const proc = this.proc
    if (!proc || proc.provider !== 'claude' || !proc.isAlive()) return null
    return proc.sessionId ?? proc.resumedSessionId ?? null
  }

  constructor(
    public readonly sessionName: string,
    public readonly chatId: string,
    public opts: SessionOpts = {},
  ) {
    this.agentCards = opts.agentCards ?? createAgentCards()
    const selection = feishu.getSessionModelSelection(sessionName)
    this.selectedProvider = selection?.provider ?? 'claude'
    this.selectedModel = selection?.model ?? null
    this.selectedEffort = selection?.effort ?? null
    // 推导 tokenSourceId(账号):优先持久化值,否则从 provider/model 映射 registry 的 source。
    // 推导到 token source 后,以 ts.agent 校正 selectedProvider(token source 决定 agent)。
    this.selectedTokenSourceId = this.deriveTokenSourceId(selection)
    const derivedTs = getTokenSource(this.selectedTokenSourceId)
    if (derivedTs) {
      this.selectedProvider = derivedTs.agent
      // 仅迁移旧版固定 profile 键。新版 token source 持久化真实模型 slug，
      // 不能再把 GLM-5.2 归一成 claude:glm，否则重启会把错误模型名交给 SDK。
      if (derivedTs.id === 'glm' && this.selectedModel === 'claude:glm') {
        this.selectedModel = derivedTs.defaultModel
        this.selectedEffort = 'max'
      }
    }
    // Restore last-known thread/session id for the selected backend from
    // disk so a daemon restart (systemctl, crash, watchdog) doesn't
    // strand the user with a fresh conversation when they next type
    // `restart`.
    this.lastSessionRef = feishu.getSessionResumeRef(sessionName, this.selectedProvider)
    this.lastSessionId = this.lastSessionRef?.sessionId ?? null
    const pendingLaunch = feishu.getPendingConversationLaunch(sessionName)
    if (pendingLaunch) {
      if (this.selectedProvider !== 'claude') {
        feishu.replaceTurnAnchors(sessionName, [], null, null)
      } else {
        validateConversationLaunch(pendingLaunch.launch, 'claude', this.workDir)
        const stillPending = this.lastSessionId === pendingLaunch.previousSessionId
        const materializedRef = this.lastSessionRef
        const materialized = !stillPending
          && materializedRef?.provider === 'claude'
          && materializedRef.cwd === this.workDir
          && materializedRef.sessionId !== pendingLaunch.launch.source.sessionId
          && materializedRef.sessionId !== pendingLaunch.previousSessionId
        if (!stillPending && !materialized) {
          throw new Error(`pending Claude fork has inconsistent resume binding for session "${sessionName}"`)
        }
        this.pendingConversationMaterialization = pendingLaunch
      }
    }
    // 首次升级时可以回看各后端已绑定的会话。分叉的父会话、其他群的同目录历史均不推断。
    if (opts.groupTpm && feishu.boundChatIdForSession(sessionName) === chatId) {
      for (const provider of AGENT_PROVIDERS) {
        const ref = feishu.getSessionResumeRef(sessionName, provider)
        if (ref && ref.cwd === this.workDir && feishu.sessionNamesBoundToConversation(provider, ref.sessionId).length === 1) {
          opts.groupTpm.remember(provider, ref.sessionId, 0)
        }
      }
    }
    // Registered last: a constructor that throws above must not leave a half-built
    // session in the registry that peers and account scheduling scan.
    Session.all.add(this)
  }

  /** Minimal cross-chat snapshot for the 1:1 panel's active projects.
   * `startedAt` stays private so this is the documented read path. The model
   * follows the footer's live source: the same account and model row tells
   * what the project is actually running. */
  peerSnapshot(): { name: string; status: Status; uptimeMs?: number; codexAccountName?: string; claudeAccountName?: string; accountLabel?: string; model?: string; effort?: string } {
    const proc = this.proc?.isAlive() ? this.proc : null
    const codexAccount = proc ? liveCodexAccount(proc) : null
    const runtime = this.runtimeModelSelection()
    // 订阅进程的账号名仍由下面两个字段给出（选号中、等额度不写）；GLM、DeepSeek、OpenRouter、
    // 中转站、reclaude 等来源与启动卡、群里 hi 同口径写来源名，单聊面板的账号行不再只有模型。
    const subscription = proc?.tokenSourceId === 'claude-sub' || proc?.tokenSourceId === 'codex-sub'
      || (proc?.provider === 'codex' && getTokenSource(proc.tokenSourceId)?.kind === 'codex-subscription')
    const accountLabel = proc && !subscription ? this.accountAssignmentLabel(proc) : null
    return {
      name: this.sessionName,
      status: this.status,
      uptimeMs: this.startedAt ? (Date.now() - this.startedAt) : undefined,
      ...(runtime.model ? { model: runtime.model } : {}),
      ...(runtime.effort ? { effort: runtime.effort } : {}),
      ...(codexAccount !== null ? { codexAccountName: codexAccounts.get(codexAccount).name } : {}),
      ...(proc?.tokenSourceId === 'claude-sub' && processClaudeAccount(proc)
        ? { claudeAccountName: claudeAccounts.get(processClaudeAccount(proc)!).name } : {}),
      ...(accountLabel ? { accountLabel } : {}),
    }
  }

  get workDir(): string {
    // 临时群先剥 * 后缀，再按普通/工作树群名解析；因此从 worktree 发起
    // `btw`/`fk` 仍落在原 worktree，而不是悄悄回主项目目录。
    return sessionWorktree.worktreeSessionDir(this)
  }
  isRunning(): boolean { return !!this.proc && this.proc.isAlive() }
  /** Startup and queued/background work reserve once even before a visible main turn opens. */
  hasActiveConversationWork(): boolean {
    return this.status === 'starting' || this.status === 'working' || this.status === 'awaiting_permission'
      || Boolean(this.currentTurn || this.openingTurn || this.steeringSend
        || this.pendingUserMessageCount > 0 || this.pendingMidTurnMsgs.length > 0 || this.pendingTurnInputs.length > 0
        || cards.hasActiveBgTask(this.backgroundTasks) || this.pendingBgTasks.length > 0 || this.backgroundSync
        || this.bgResumeCardless || this.bgResumePending)
  }
  /** Running native subagents share this conversation's account quota, so account
   *  scheduling counts each one as an extra load unit. */
  activeSubagents(): number {
    return [...this.backgroundTasks, ...this.pendingBgTasks]
      .filter(task => task.type === 'subagent' && !cards.isBgTerminal(task)).length
  }
  private activeBackgroundProcesses(): number {
    return this.backgroundTasks.filter(task => task.type !== 'subagent' && !cards.isBgTerminal(task)).length
  }
  /** What still runs beside the main turn, for hi/bl and the chat-list preview. Subagents are
   * the running rows of the shared task card (foreground included, every backend).
   * Background processes prefer the backend's own live set (Claude's SDK level,
   * Codex's background terminals) and fall back to the task card's non-subagent
   * rows until a backend reports one; an unreadable live set is null (MISS). */
  async workload(): Promise<cards.SessionWorkload> {
    const proc = this.proc
    if (!proc?.isAlive()) return { background: 0, subagents: 0 }
    const subagents = this.activeSubagents()
    const tracked = this.activeBackgroundProcesses()
    if (!proc.backgroundProcessCount) return { background: tracked, subagents }
    try {
      return { background: (await proc.backgroundProcessCount()) ?? tracked, subagents }
    } catch (error) {
      logError('session: background process count failed', error)
      return { background: null, subagents }
    }
  }
  /** Running sessions normally revive after daemon restart. A process kept
   * only because the user's explicit stop could not yet be confirmed must not
   * undo that stop intent on the next boot. */
  shouldRevive(): boolean {
    return this.daemonRestoreRequired || (this.isRunning()
      && this.stoppingProc !== this.proc
      && this.blockedProc !== this.proc)
  }
  /** 保留显式账号；未选择时使用已启用来源，无可用 Claude 来源时明确失败。 */
  private deriveTokenSourceId(selection: { tokenSourceId?: string | null; provider?: string; model?: string | null } | null): string | null {
    const explicit = selection?.tokenSourceId
    // An explicit persisted account is part of the user's routing choice.
    // Preserve it even when temporarily disabled/missing so start() can expose
    // the concrete failure instead of silently billing/sending data through a
    // different account of the same provider.
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()
    const provider: AgentProvider = (selection?.provider as AgentProvider) ?? this.selectedProvider
    const list = listEnabledTokenSourcesByAgent(provider)
    const configuredDefault = list.find(source => config.token_sources?.[source.id]?.default === true)
    if (configuredDefault) return configuredDefault.id
    // 没有可用 Claude 来源时仍保留订阅绑定并报错，不走无来源的本机透传路径。
    if (provider === 'claude' && !list.length && getTokenSource('claude-sub')) return 'claude-sub'
    // 本机默认账号退出登录后来源不算启用，但备注账号照常可用：新群仍走订阅，由自动选号去用它们。
    if (provider === 'codex' && !list.length && codexAccounts.list().some(({ id }) =>
      id !== DEFAULT_CODEX_ACCOUNT && getTokenSourceForAccount('codex-sub', id)?.enabled)) return 'codex-sub'
    // 不跨 provider 使用其他默认账号；无来源的 Codex 仍由原生认证处理，Claude 启动会拒绝。
    return list[0]?.id ?? null
  }

  /** 当前 token source(账号)；未配或已删除时返回 undefined。 */
  currentTokenSource(): TokenSource | undefined {
    return this.tokenSource(this.selectedTokenSourceId)
  }

  /** Pending account selection takes effect only after the old process exits. */
  private codexStartAccountOverride: string | undefined
  /** Only the login that paused this chat may resume it after device authorization. */
  private pausedCodexLogin: symbol | null = null
  private claudeStartAccountOverride: string | undefined
  /** Original Claude account of the conversation being resumed. Consulted only
   *  when every usable account is out of quota, so rs keeps the account the
   *  session was running on instead of falling back to the default route.
   *  Set by rs history selection or from the live process, cleared after spawn. */
  claudeResumeAccountId: string | undefined

  /** 存活 Codex 进程绑定的订阅账号；中转站（API 来源）进程不属于任何订阅账号（与 codex-reset 同按 boundCodexAccount
   *  判定），不当作默认账号，与没有进程时一样取本群下次启动的选择。没有指定账号（自动选号）时是默认账号；
   *  默认账号没登录或登录失效时换成第一个可用的备注账号，否则模型、历史和额度都跟着失效。 */
  codexAccountId(): string {
    const live = this.proc?.isAlive() && this.proc.provider === 'codex' ? boundCodexAccount(this.proc) : null
    return live ?? this.codexStartAccountOverride ?? codexAccounts.preferred(this.sessionName) ?? automaticCodexAccountId()
  }

  /** 自动选号启动前：一个可用账号都没有时当场再查一次，仍没有就写明每个账号差什么。指定了账号的群不检查。 */
  private async requireAutomaticCodexAccount(): Promise<void> {
    if (this.selectedProvider !== 'codex' || this.selectedTokenSourceId !== 'codex-sub'
      || this.codexStartAccountOverride || codexAccounts.preferred(this.sessionName)) return
    await requireUsableCodexAccount()
  }

  /** 登录失效的回合要重新登录，重发消息没有用：把办法写在原生错误前面。 */
  private codexFailureText(proc: AgentProcess, detail: string): string {
    const accountId = boundCodexAccount(proc)
    if (!accountId || !isCodexLoginDead(detail)) return detail
    try {
      const account = codexAccounts.get(accountId)
      const switchable = codexAccounts.preferred(this.sessionName) === null && hasOtherCodexAccount(accountId)
      return `「${account.name}」${codexLoginExpired(account, detail, switchable ? '，或发送 rs 换用其他账号' : '')}`
    } catch { return detail } // 账号记录读不出来不能挡住这一轮收尾。
  }

  tokenSource(id: string | null | undefined): TokenSource | undefined {
    const source = getTokenSource(id)
    if (!source?.forAccount) return source
    if (source.kind === 'claude-subscription') {
      const account = this.proc?.isAlive() && this.proc.tokenSourceId === id
        ? processClaudeAccount(this.proc) : this.claudeStartAccountOverride
      return account ? getTokenSourceForAccount(id, account) : source
    }
    return getTokenSourceForAccount(id, this.codexAccountId())
  }

  tokenSourceAccountId(id: string | null | undefined): string {
    if (getTokenSource(id)?.kind !== 'claude-subscription') return this.codexAccountId()
    return (this.proc?.isAlive() && this.proc.tokenSourceId === id ? processClaudeAccount(this.proc) : null)
      ?? this.claudeStartAccountOverride ?? DEFAULT_CLAUDE_ACCOUNT
  }

  /** Histories belong to the shared native store, regardless of the billing account;
   * only a launcher source (reclaude) keeps its conversations in a directory of its own. */
  claudeHistoryOptions(): { configDir: string } {
    return { configDir: this.currentTokenSource()?.claudeHistoryDir ?? claudeAccounts.sharedConfigDir() }
  }

  currentProvider(): AgentProvider { return this.selectedProvider }

  conversationRouting(): ConversationRouting {
    const apiCodex = !!this.currentTokenSource()?.codexApiProvider
    return {
      provider: this.selectedProvider,
      tokenSourceId: this.selectedTokenSourceId,
      model: this.selectedModel,
      effort: this.selectedEffort,
      ...(this.selectedTokenSourceId === 'claude-sub' && processClaudeAccount(this.proc)
        ? { claudeAccountId: processClaudeAccount(this.proc)! } : {}),
      ...(apiCodex || this.codexAccountId() === DEFAULT_CODEX_ACCOUNT ? {} : { codexAccountId: this.codexAccountId() }),
      ...(!apiCodex && codexAccounts.preferred(this.sessionName) === null ? { codexAccountAutomatic: true } : {}),
    }
  }

  /** Apply an inherited routing snapshot before a temporary Session starts. */
  applyConversationRouting(routing: ConversationRouting): void {
    if (this.isRunning() || this.currentTurn || this.openingTurn) {
      throw new Error('cannot change conversation routing while the session is running')
    }
    const source = getTokenSource(routing.tokenSourceId)
    if (routing.claudeAccountId) claudeAccounts.get(routing.claudeAccountId)
    if (routing.codexAccountId && !source?.codexApiProvider) codexAccounts.get(routing.codexAccountId)
    if (source && source.agent !== routing.provider) {
      throw new Error(`token source "${source.id}" belongs to ${source.agent}, not ${routing.provider}`)
    }
    if (this.selectedProvider !== routing.provider) {
      feishu.replaceTurnAnchors(this.sessionName, [], null, null)
      this.pendingConversationMaterialization = null
    }
    this.selectedProvider = routing.provider
    this.selectedTokenSourceId = routing.tokenSourceId
    this.selectedModel = routing.model
    this.selectedEffort = routing.effort
    this.claudeStartAccountOverride = routing.provider === 'claude' && routing.tokenSourceId === 'claude-sub'
      ? routing.claudeAccountId : undefined
    this.lastSessionRef = feishu.getSessionResumeRef(this.sessionName, routing.provider)
    this.lastSessionId = this.lastSessionRef?.sessionId ?? null
    feishu.bindSessionModelChecked(
      this.sessionName,
      routing.provider,
      routing.model,
      routing.effort,
      routing.tokenSourceId,
    )
    if (!source?.codexApiProvider) {
      const accountId = routing.codexAccountId ?? DEFAULT_CODEX_ACCOUNT
      if (routing.codexAccountAutomatic) codexAccounts.selectAuto(this.sessionName)
      else if (codexAccounts.selected(this.sessionName) !== accountId) codexAccounts.select(this.sessionName, accountId)
    }
  }

  dshEffortForSpawn() {
    if (isDshReasoningEffort(this.selectedEffort)) return this.selectedEffort
    const source = this.currentTokenSource()
    const entry = source && tokenSourceRuntimeModel(source, this.selectedModel ?? source.defaultModel)
    if (!entry || !isDshReasoningEffort(entry.defaultEffort)) throw new Error('DSH model reasoning effort is unavailable')
    return entry.defaultEffort
  }

  /** Antigravity 的档位编在目录 slug 里：持久选择优先，否则用目录给该模型的默认档位。 */
  agyEffortForSpawn(): AgyReasoningEffort {
    if (isAgyReasoningEffort(this.selectedEffort)) return this.selectedEffort
    const source = this.currentTokenSource()
    const entry = source && tokenSourceRuntimeModel(source, this.selectedModel ?? source.defaultModel)
    if (!entry || !isAgyReasoningEffort(entry.defaultEffort)) throw new Error('Antigravity 模型档位 MISS，请通过 md 明确选择')
    return entry.defaultEffort
  }

  async listDshConversations(): Promise<ConversationSummary[]> {
    if (this.selectedProvider !== 'dsh') throw new Error('DSH history requested under a different provider')
    const source = this.currentTokenSource()
    if (!source?.enabled || source.agent !== 'dsh') throw new Error('DSH token source is unavailable')
    const rows: ConversationSummary[] = await queryDshRuntime({ cwd: this.workDir,
      env: source.spawnEnv(process.env), profile: { loadProjectMcp: false } }, 'session/list', { cwd: this.workDir })
    return rows.filter(row => !isAgentSession('dsh', row.sessionId))
  }

  /** 同目录的 Antigravity 会话：经官方 `agy acp` 列出，命令与清洗后的环境与 AgyProcess 相同；委派会话不列出。 */
  async listAgyConversations(): Promise<ConversationSummary[]> {
    if (this.selectedProvider !== 'agy') throw new Error('Antigravity history requested under a different provider')
    const source = this.currentTokenSource()
    if (!source?.enabled || source.agent !== 'agy' || !source.agyCommand) {
      throw new Error(source?.modelCatalogState?.error ?? 'Antigravity CLI 来源不可用（未检测到 agy 命令）')
    }
    const rows = await listAgyConversations(source.agyCommand, source.spawnEnv(scrubAgentHostEnv({ ...process.env })), this.workDir)
    return rows.filter(row => !isAgentSession('agy', row.sessionId))
  }

  /**
   * 已在别的群使用这个 Antigravity 会话的群名：另一个会话名保存的续接点，或别的群里存活的进程。
   * agy 不能分叉，rs 只能就地续接，两个群续接同一会话会同时写它。本群自己的绑定不算。
   * 群按 chat_id 登记：规范化后同名的另一个群（`my proj` 与 `my_proj`）与本群共用按群名保存的续接点、分不出归属，
   * 只有它存活的进程算占用。已经没有群绑定的群名（停止后改名留下的）保存的续接点不算占用。
   */
  agyConversationHolder(sessionId: string): string | null {
    const bound = feishu.sessionNamesBoundToConversation('agy', sessionId)
      .find(name => name !== this.sessionName && feishu.boundChatIdForSession(name) !== null)
    if (bound) return bound
    for (const other of Session.all) {
      if (other === this) continue
      const proc = other.proc
      if (proc?.provider === 'agy' && proc.isAlive() && (proc.sessionId === sessionId || proc.resumedSessionId === sessionId)) {
        return other.sessionName
      }
      if (other.sessionName === this.sessionName) continue
      if (other.lastSessionRef?.provider === 'agy' && other.lastSessionRef.sessionId === sessionId) return other.sessionName
    }
    return null
  }

  /** Query Codex history without attaching the catalog process to this Session. */
  async listCodexConversations(): Promise<ConversationSummary[]> {
    if (this.selectedProvider !== 'codex') throw new Error('Codex history requested for a non-Codex session')
    const raw = this.currentTokenSource()
    if (!raw?.codexApiProvider && !feishu.isOpenAIChatGPTAuthenticated(this.codexAccountId())) throw new Error('Codex 未登录 ChatGPT 账号')
    if (this.selectedTokenSourceId && (!raw || !raw.enabled)) {
      throw new Error(`token source "${this.selectedTokenSourceId}" 不可用，请重新配置或选择其他账号`)
    }
    const source = raw?.enabled ? raw : undefined
    const transformEnv = source
      ? (base: Record<string, string | undefined>) => source.spawnEnv(base)
      : undefined
    const proc = new CodexProcess({
      workDir: this.workDir,
      codexAccountId: this.codexAccountId(),
      launch: { kind: 'fresh' },
      tokenSourceId: source?.id ?? null,
      transformEnv,
      ...(source?.codexApiProvider ? { apiProvider: source.codexApiProvider } : {}),
    })
    let conversations: ConversationSummary[] | null = null
    let queryError: unknown = null
    try {
      conversations = await proc.listConversations()
    } catch (error) {
      queryError = error
    }
    let closeError: unknown = null
    try { await proc.kill(2000) } catch (error) { closeError = error }
    if (queryError && closeError) {
      throw new AggregateError([queryError, closeError], `Codex history query and cleanup failed: ${messageOf(queryError)}; ${messageOf(closeError)}`)
    }
    if (queryError) throw queryError
    if (closeError) throw closeError
    return conversations ?? []
  }

  /** Upgrade a pre-cwd resume record from backend-authoritative metadata. */
  private async resolveLegacyResumeRef(ref: ConversationRef): Promise<ConversationRef> {
    if (ref.cwd !== null) return ref
    if (ref.provider !== this.selectedProvider) {
      throw new Error(`legacy resume provider mismatch: ${ref.provider} != ${this.selectedProvider}`)
    }
    let resolved: ConversationRef
    if (ref.provider === 'dsh') {
      throw new Error('DSH resume reference requires its original cwd')
    } else if (ref.provider === 'agy') {
      throw new Error('Antigravity resume reference requires its original cwd')
    } else if (ref.provider === 'claude') {
      const transcript = claudeTranscriptPath(this.workDir, ref.sessionId, this.claudeHistoryOptions())
      if (!existsSync(transcript)) {
        throw new Error(`旧 Claude 会话不属于当前 cwd，或 transcript 不存在: ${diagnosticIdLabel(ref.sessionId)}`)
      }
      resolved = { ...ref, cwd: this.workDir }
    } else {
      const raw = this.currentTokenSource()
      if (!raw?.codexApiProvider && !feishu.isOpenAIChatGPTAuthenticated(this.codexAccountId())) throw new Error('Codex 未登录 ChatGPT 账号')
      if (this.selectedTokenSourceId && (!raw || !raw.enabled)) {
        throw new Error(`token source "${this.selectedTokenSourceId}" 不可用，请重新配置或选择其他账号`)
      }
      const source = raw?.enabled ? raw : undefined
      const proc = new CodexProcess({
        workDir: this.workDir,
        codexAccountId: this.codexAccountId(),
        launch: { kind: 'fresh' },
        tokenSourceId: source?.id ?? null,
        transformEnv: source ? base => source.spawnEnv(base) : undefined,
        ...(source?.codexApiProvider ? { apiProvider: source.codexApiProvider } : {}),
      })
      let readError: unknown = null
      try { resolved = await proc.readConversationRef(ref.sessionId) }
      catch (error) { readError = error; resolved = ref }
      let closeError: unknown = null
      try { await proc.kill(2000) } catch (error) { closeError = error }
      if (readError && closeError) {
        throw new AggregateError(
          [readError, closeError],
          `Codex legacy resume lookup and cleanup failed: read=${messageOf(readError)}; cleanup=${messageOf(closeError)}`,
        )
      }
      if (readError) throw readError
      if (closeError) throw closeError
    }
    validateConversationLaunch({ kind: 'resume', source: resolved }, this.selectedProvider, this.workDir)
    feishu.bindSessionResumeChecked(this.sessionName, resolved)
    return resolved
  }

  hasRunningPeerSession(sessionName: string): boolean {
    return [...Session.all].some(s => s.sessionName === sessionName && s.isRunning())
  }

  /** 本 daemon 中属于 `baseName`（默认当前会话的项目基名）的临时群会话，供 `bl` 列表：
   * 只列同一项目发起的临时群，WT 群 `<项目>[分支]` 与主项目 `<项目>` 互不混列。
   * 还没被任何消息唤醒的旧临时群不在里面，由持久化租约补全。
   * 先按项目过滤再读 workload，别的项目的运行中会话不会被本群 `bl` 顺带查询。 */
  async tempSessionPeers(baseName: string = feishu.stripTempSuffix(this.sessionName)): Promise<Array<{
    sessionName: string
    chatId: string
    status: Status
    running: boolean
    provider: AgentProvider
    model: string | null
    effort: AgentReasoningEffort | null
    /** 运行中会话的后台进程与子 Agent 数；未运行为 null。 */
    workload: cards.SessionWorkload | null
  }>> {
    const peers = [...Session.all]
      .filter(peer => feishu.tempProjectName(peer.sessionName) !== null)
      .filter(peer => feishu.stripTempSuffix(peer.sessionName) === baseName)
      .map(peer => ({ peer, running: peer.isRunning() }))
    const workloads = await Promise.all(peers.map(({ peer, running }) => running ? peer.workload() : null))
    return peers.map(({ peer, running }, index) => ({
      sessionName: peer.sessionName,
      chatId: peer.chatId,
      status: peer.status,
      running,
      provider: peer.selectedProvider,
      model: peer.selectedModel,
      effort: peer.selectedEffort,
      workload: workloads[index] ?? null,
    }))
  }

  private modelForSpawn(): string | undefined {
    // 无 token source 的旧 Codex 路径不下发 model；Claude 用 selectedModel。
    if (this.selectedProvider === 'codex') return undefined
    return this.selectedModel ?? undefined
  }

  effortForSpawn(): CodexReasoningEffort | undefined {
    // codex 有 token source(订阅):下发 effort(面板选,冷启动随面板,与 model 下发一致);
    // 无 ts 旧路径:走 ~/.codex/config.toml。
    // 热切换 setModelSettings 仍 no-op(thread/settings/update 踩坑避),需重启进程生效。
    if (this.selectedProvider === 'codex') {
      // 与 spawnAgent 一致只认 enabled source:disabled codex-sub(热重建后凭据失效)→ 不下发
      // effort,让 codex 走 ~/.codex/config.toml,避免「model 不下发但 effort 覆盖」的不一致。
      const ts = this.currentTokenSource()
      if (!ts || (!ts.enabled && ts.id !== 'codex-sub')) return undefined
      return isCodexReasoningEffort(this.selectedEffort) ? this.selectedEffort : CODEX_EFFORT
    }
    return CODEX_EFFORT
  }

  claudeEffortForSpawn(): ClaudeReasoningEffort {
    if (this.selectedProvider === 'claude' && isClaudeReasoningEffort(this.selectedEffort)) return this.selectedEffort
    const source = this.currentTokenSource()
    if (this.selectedProvider === 'claude' && source?.agent === 'claude') {
      const model = tokenSourceRuntimeModel(source, this.selectedModel ?? source.defaultModel)
      if (!isClaudeReasoningEffort(model?.defaultEffort)) throw new Error('Claude 默认 effort MISS，请通过 model 面板明确选择')
      return model.defaultEffort
    }
    return CLAUDE_EFFORT
  }

  currentModelLabel(): string | null {
    if (this.modelSettingsChange?.proc === this.proc && this.modelSettingsChange.phase === 'failed') {
      return this.modelSettingsChange.confirmedModel
    }
    // 有 token source 时 fallback 到它声明的真实模型(ts.defaultModel 如 GLM-5.2[1m]),
    // 而非 proc.lastModel —— 那是 SDK alias(如 'opus'),用户看着像切错了模型。
    // 显示/比对统一出口:剥 claude: 前缀和 [1m] 记账后缀 —— 面板选中态比对
    // (session-model)用裸模型名,内部后缀不参与。
    const raw = this.selectedModel ?? this.currentTokenSource()?.defaultModel ?? this.proc?.lastModel ?? null
    return raw?.replace(/^claude:/i, '').replace(/\[1m\]$/i, '') ?? null
  }

  currentEffortLabel(): AgentReasoningEffort | null {
    if (this.modelSettingsChange?.proc === this.proc && this.modelSettingsChange.phase === 'failed') {
      return this.modelSettingsChange.confirmedEffort
    }
    const source = this.currentTokenSource()
    if (this.selectedProvider === 'claude' && source?.agent === 'claude') {
      return this.selectedEffort ?? tokenSourceRuntimeModel(source, this.selectedModel ?? source.defaultModel)?.defaultEffort ?? null
    }
    if (this.selectedProvider === 'dsh') {
      // Display only: without a catalog entry show MISS; dshEffortForSpawn still refuses the spawn.
      const entry = this.selectedEffort ? null : source && tokenSourceRuntimeModel(source, this.selectedModel ?? source.defaultModel)
      return this.selectedEffort ?? (entry && isDshReasoningEffort(entry.defaultEffort) ? entry.defaultEffort : null)
    }
    if (this.selectedProvider === 'agy') {
      // 同 DSH：目录里没有该模型时显示 MISS，agyEffortForSpawn 仍拒绝启动。
      const entry = this.selectedEffort ? null : source && tokenSourceRuntimeModel(source, this.selectedModel ?? source.defaultModel)
      return this.selectedEffort ?? (entry && isAgyReasoningEffort(entry.defaultEffort) ? entry.defaultEffort : null)
    }
    return this.selectedEffort
      ?? this.proc?.lastEffort
      ?? (this.selectedProvider === 'claude' ? CLAUDE_EFFORT : CODEX_EFFORT)
  }

  /** 当前实际进程的显示快照。selected* 是持久目标；只要旧 proc 还活着，
   * footer/console 就必须显示 proc，而不能提前冒充下一次启动目标。
   *  model 剥 claude: 前缀和 [1m] 记账后缀 —— 这是显示层,内部细节不外露。 */
  private runtimeModelSelection(): Pick<TurnState, 'provider' | 'model' | 'effort'> {
    const proc = this.proc?.isAlive() ? this.proc : null
    const provider = proc?.provider ?? this.selectedProvider
    if (proc && this.modelSettingsChange?.proc === proc && this.modelSettingsChange.phase === 'failed') {
      return { provider, model: this.modelSettingsChange.confirmedModel, effort: this.modelSettingsChange.confirmedEffort }
    }
    const selectedMatchesProc = !proc || proc.provider === this.selectedProvider
    const model = (proc?.lastModel
      ?? (selectedMatchesProc ? this.currentModelLabel() : null))
      ?.replace(/^claude:/i, '').replace(/\[1m\]$/i, '') ?? null
    // 选择已换到别的后端、旧进程又没有档位读数时：Claude、Codex 按各自默认显示；DSH、Antigravity 没有可代替的默认档位，
    // 显示 MISS，不拿 Codex 的默认充数。
    const effort = proc?.lastEffort
      ?? (selectedMatchesProc
        ? this.currentEffortLabel()
        : provider === 'claude' ? CLAUDE_EFFORT : provider === 'codex' ? CODEX_EFFORT : null)
    return { provider, model, effort }
  }

  withModel(
    text: string,
    selection?: Pick<TurnState, 'provider' | 'model' | 'effort'>,
  ): string {
    const label = this.modelLine(selection)
    return text.includes(label) ? text : `${text} · ${label}`
  }

  /** 启动与恢复状态里标注的账号分配结果。`proc` 缺省取当前活进程；显式传 null 表示
   *  这次启动还没选定（按显式指定或固定单账号来源展示，订阅池写「选号中」）。
   *  只用于启动阶段文案，常规 turn footer 仍保持 `agent · 模型/effort`。 */
  accountAssignmentLabel(proc?: AgentProcess | null): string | null {
    const live = proc === undefined ? (this.proc?.isAlive() ? this.proc : null) : (proc?.isAlive() ? proc : null)
    const provider = live?.provider ?? this.selectedProvider
    const tokenSourceId = live?.tokenSourceId ?? this.selectedTokenSourceId
    // A live process asks the registry for its own source; an unstarted one uses the
    // Session's current source so tests and temporary-session routing overrides hold.
    const source = live ? getTokenSource(tokenSourceId) : this.currentTokenSource()
    try {
      if (provider === 'claude') {
        if (live) {
          if (live.tokenSourceId === 'claude-sub') {
            const account = processClaudeAccount(live)
            return account ? `Claude·${claudeAccounts.get(account).name}` : 'Claude·选号中'
          }
          return source ? tokenSourceUsageAccount(source).label : null
        }
        if (tokenSourceId === 'claude-sub' || source?.kind === 'claude-subscription') {
          return this.claudeStartAccountOverride
            ? `Claude·${claudeAccounts.get(this.claudeStartAccountOverride).name}`
            : 'Claude·选号中'
        }
        return source ? tokenSourceUsageAccount(source).label : null
      }
      if (provider === 'codex') {
        if (live) {
          if (source?.codexApiProvider) return tokenSourceUsageAccount(source).label
          const account = boundCodexAccount(live)
          if (account) return `Codex·${codexAccounts.get(account).name}`
          return source?.kind === 'codex-subscription' || live.tokenSourceId === 'codex-sub'
            ? 'Codex·选号中' : null
        }
        const preference = this.codexStartAccountOverride ?? codexAccounts.preferred(this.sessionName)
        if (preference) return `Codex·${codexAccounts.get(preference).name}`
        if (source?.codexApiProvider) return tokenSourceUsageAccount(source).label
        if (source?.kind === 'codex-subscription' || tokenSourceId === 'codex-sub') return 'Codex·选号中'
        return 'Codex·默认'
      }
      if (provider === 'dsh' || provider === 'agy') return source ? tokenSourceUsageAccount(source).label : null
      return null
    } catch {
      // 展示标签不能阻断启动；未知账号按未标注处理。
      return null
    }
  }

  /** 启动/恢复状态行：模型行后追加账号分配结果。若 `text` 已带账号段则替换它，
   *  保证模型始终在账号之前、重绘不会叠出两个账号。 */
  withModelAndAccount(
    text: string,
    proc?: AgentProcess | null,
    selection?: Pick<TurnState, 'provider' | 'model' | 'effort'>,
  ): string {
    const marker = ' · 账号 '
    const at = text.lastIndexOf(marker)
    const base = at >= 0 ? text.slice(0, at) : text
    const existing = at >= 0 ? text.slice(at) : ''
    const withModel = this.withModel(base, selection)
    const label = this.accountAssignmentLabel(proc)
    return label ? `${withModel}${marker}${label}` : `${withModel}${existing}`
  }

  /** 冷启动首轮开卡时订阅池还没选出账号，标题先写「选号中」。进程就绪后用实际
   *  分配结果重绘「📥 收到 (N) 🚀」，让卡片顶部一直显示这次启动用的账号。 */
  private async refreshTurnInputAccount(turn: TurnState, proc: AgentProcess): Promise<void> {
    const inputs = turn.userInputs
    const label = this.accountAssignmentLabel(proc)
    if (!inputs?.length || !label || label === turn.userInputAccountLabel) return
    const landed = await cardkit.replaceElementChecked(
      turn.cardId,
      cards.ELEMENTS.userInput,
      cards.userInputPanel(inputs, { turn: turn.turnNo ?? 0, directStart: true, accountLabel: label }),
      { notifyCardFailure: false },
    )
    if (landed) turn.userInputAccountLabel = label
    else logDiagnostic('session: startup account header write failed')
  }

  private async replaceFooterContent(cardId: string, content: string): Promise<cardkit.CardWriteResult> {
    // Live timing is optional: Card Kit logs failures, and the timer pauses
    // without a user notice. Never mark the footer missing or rotate its card.
    // Terminal footer writes use their own checked transaction and still report.
    let failure: cardkit.CardWriteFailure | undefined
    const landed = await cardkit.replaceElementChecked(
      cardId,
      cards.ELEMENTS.footer,
      this.footerElement(content),
      { notifyCardFailure: false, onFailure: detail => { failure = detail } },
    )
    return { landed, failure }
  }

  private footerElement(content: string): object {
    return {
      tag: 'markdown',
      element_id: cards.ELEMENTS.footer,
      content: statusMarkdown(content.trim()) || ' ',
    }
  }

  private modelLine(
    selection: Pick<TurnState, 'provider' | 'model' | 'effort'> = this.currentTurn ?? this.runtimeModelSelection(),
  ): string {
    return cards.footerModelLabel(selection.provider, selection.model, selection.effort)
  }

  backendLabel(provider: AgentProvider = this.selectedProvider): string {
    return agentProviderLabel(provider)
  }

  /** Explicit one-shot launch intent owned by startForked/rollbackTo. */
  private pendingConversationLaunch: ConversationLaunch | null = null
  /** A historical launch waiting for its first Codex process must survive stop + hi <account>. */
  private codexQuotaWaitLaunch: Exclude<ConversationLaunch, { kind: 'fresh' }> | null = null
  /** Durable Claude fork intent until first SDK init returns a new session id. */
  private pendingConversationMaterialization: PendingConversationLaunch | null = null
  /** 异常退出的进程当时承载的对话。下一条普通消息接着它继续；新进程起来、`kill` 或换来源后作废，`hi` 开新对话。 */
  private crashedSessionId: string | null = null
  /** 最近一个 turn 的用户输入预览(首条文本,recordTurnAnchor 用;openTurnCard 时设)。 */
  private lastTurnUserPreview = ''
  /** A very fast Codex turn can complete before the asynchronous authoritative
   * materialization read returns. Retain its fully captured anchor until the
   * exact owning process becomes resumable instead of losing fk/bk history. */
  private pendingCodexTurnAnchors: Array<{
    proc: AgentProcess
    anchor: feishu.TurnAnchor
  }> = []

  /** 只认已经保存了恢复点、并且就是这个进程正在承载的对话：刚启动还没收到消息的进程不能把更早的对话接回来，
   * 运行中已改选别的后端或来源的，与正常结束后一样开新对话。 */
  private rememberCrashedConversation(proc: AgentProcess): void {
    const ref = this.lastSessionRef
    if (!ref || ref.provider !== proc.provider || ref.sessionId !== (proc.sessionId ?? proc.resumedSessionId)
      || proc.tokenSourceId !== this.selectedTokenSourceId) return
    this.crashedSessionId = ref.sessionId
    // 与重启续接一致：所有 Claude 账号都没额度时优先沿用原来的账号。
    this.claudeResumeAccountId = processClaudeAccount(proc) ?? undefined
  }

  private pendingMaterializationLaunch(): ConversationLaunch | null {
    const pending = this.pendingConversationMaterialization
    if (!pending) return null
    validateConversationLaunch(pending.launch, 'claude', this.workDir)
    if (this.selectedProvider !== 'claude') {
      throw new Error('pending Claude fork cannot launch under a non-Claude provider')
    }
    if (this.lastSessionId === pending.previousSessionId) return pending.launch
    const materializedRef = this.lastSessionRef
    if (
      materializedRef?.provider === 'claude'
      && materializedRef.cwd === this.workDir
      && materializedRef.sessionId !== pending.launch.source.sessionId
      && materializedRef.sessionId !== pending.previousSessionId
    ) {
      return { kind: 'resume', source: materializedRef }
    }
    throw new Error('pending Claude fork has no safe launch target')
  }

  private spawnAgent(resumeRef?: ConversationRef, explicitLaunch?: ConversationLaunch): AgentProcess {
    this.agentCapability = randomBytes(32).toString('base64url')
    const hostEnv = {
      LODESTAR_AGENT_URL: agentApiUrl(config.notify.bind, config.notify.port),
      LODESTAR_AGENT_CAPABILITY: this.agentCapability,
      LODESTAR_AGENT_ROLE: 'main',
    }
    const launch: ConversationLaunch = explicitLaunch ?? this.pendingConversationLaunch
      ?? this.pendingMaterializationLaunch()
      ?? (resumeRef
        ? { kind: 'resume', source: resumeRef }
        : { kind: 'fresh' })
    validateConversationLaunch(launch, this.selectedProvider, this.workDir)
    // 只让 enabled source 参与 spawn。显式选择过但当前 disabled/missing 的
    // source 必须 fail closed；无来源的 Claude 同样由共享启动入口拒绝。
    const raw = this.currentTokenSource()
    const codexPool = this.selectedProvider === 'codex' && this.selectedTokenSourceId === 'codex-sub'
    const claudePool = this.selectedProvider === 'claude' && this.selectedTokenSourceId === 'claude-sub'
    if (this.selectedTokenSourceId && (!raw || (!raw.enabled && !codexPool))) {
      throw new Error(raw?.modelCatalogState?.error
        ?? `token source "${this.selectedTokenSourceId}" 不可用，请重新配置或在 model 面板选择其他账号`)
    }
    const ts = raw?.enabled || codexPool ? raw : undefined
    // 固定首次启动选定的账号，避免仅落盘 resume 后按新的默认来源重选账号。
    // 使用 checked 写入且先于进程创建；失败不启动、也不把会话悄悄切到别的来源。
    if (this.selectedProvider === 'claude' && ts && !feishu.getSessionModelSelection(this.sessionName)?.tokenSourceId) {
      feishu.bindSessionModelChecked(this.sessionName, 'claude', this.selectedModel, this.selectedEffort, ts.id)
    }
    const model = ts ? (this.selectedModel ?? ts.defaultModel) : this.modelForSpawn()
    const userMessageTool = this.selectedProvider === 'claude' && runsClaudeModel(ts?.kind, model)
    const created = createAgentProcess({
      provider: this.selectedProvider,
      workDir: this.workDir,
      tokenSourceId: ts?.id ?? null,
      ...(this.selectedProvider === 'codex' ? { codexAccountId: raw?.codexApiProvider
        ? codexAccounts.selected(this.sessionName) : this.codexAccountId() } : {}),
      ...(codexPool ? { codexAccountPreference: this.codexStartAccountOverride ?? codexAccounts.preferred(this.sessionName) } : {}),
      ...(claudePool ? { claudeAccountPreference: this.claudeStartAccountOverride ?? null,
        ...(launch.kind === 'fresh' ? {} : { claudeExhaustedFallbackAccountId: this.claudeResumeAccountId }),
        claudeActiveSessions: countActiveClaudeSessions(Session.all, { excludeChatId: this.chatId }) } : {}),
      model,
      effort: this.selectedProvider === 'dsh'
        ? this.dshEffortForSpawn()
        : this.selectedProvider === 'agy' ? this.agyEffortForSpawn()
        : this.selectedProvider === 'claude' ? this.claudeEffortForSpawn() : this.effortForSpawn(),
      launch,
      developerInstructions: this.spawnDeveloperInstructions(userMessageTool ? USER_MESSAGE_TOOL : null),
      ...(userMessageTool ? { userMessageTool } : {}),
      profile: feishu.projectProfileForDirectory(this.workDir),
      ...(process.env.LODESTAR_DISABLE_SKILL_SYNC === '1' ? {} : { managedSkillPluginPath: MANAGED_CLAUDE_PLUGIN_DIR }),
      hostEnv,
    })
    this.procSourceRevisions.set(created.process, created.sourceRevision)
    this.claudeStartAccountOverride = undefined
    this.claudeResumeAccountId = undefined
    return created.process
  }

  /** A named hi authorizes this launch only; automatic choice resumes next time.
   * `restart` (`rs 备注`) is the same one-launch choice with restart semantics: a running task is
   * interrupted and the same conversation resumes on that account, also when it is the account
   * already in use. The account is verified first, so a wrong name leaves the task running. */
  async startWithClaudeAccount(name: string, opts: LifecycleProgressOpts & { restart?: boolean } = {}): Promise<boolean> {
    return this.runLifecycle(opts.restart ? 'rs-claude-account' : 'hi-claude-account', async () => {
      if (!opts.restart && this.proc?.isAlive() && this.proc.tokenSourceId === 'claude-sub') {
        const running = processClaudeAccount(this.proc)
        const selected = running && claudeAccounts.get(running)
        let requested: string | undefined
        try { requested = claudeAccounts.find(name).id } catch { /* Unknown names are discovered below. */ }
        if (selected && selected.id === requested) {
          opts.onStatus?.(`✅ 正在使用 Claude 订阅「${selected.name}」`)
          return true
        }
      }
      if (!opts.restart && (this.currentTurn || this.openingTurn || this.pendingUserMessageCount > 0
        || this.pendingMidTurnMsgs.length > 0 || this.pendingTurnInputs.length > 0
        || cards.hasActiveBgTask(this.backgroundTasks) || this.modelSettingsChange?.phase === 'pending')) {
        throw new Error('当前任务尚未结束；请结束或停止任务后再指定 Claude 账号，或发送 rs 备注 打断并重启到该账号')
      }
      const root = getTokenSource('claude-sub')
      if (!root) throw new Error('Claude 订阅来源尚未初始化')
      if (config.token_sources?.['claude-sub']?.enabled === false) {
        throw new Error('Claude 订阅已禁用；请先发送 claude-sub on')
      }
      // A launcher source (reclaude) keeps this conversation in its own directory, where a
      // subscription account cannot resume it. Say so before the running task is interrupted.
      const current = opts.restart && this.selectedProvider === 'claude' && this.selectedTokenSourceId !== 'claude-sub'
        ? this.currentTokenSource() : undefined
      if (current?.claudeHistoryDir && (this.proc?.isAlive() || this.lastSessionRef)) {
        throw new Error(`当前会话在 ${current.display} 上，它的会话记录与 Claude 订阅各自独立，订阅账号无法续接这段会话；未重启，当前任务不受影响`)
      }
      opts.onStatus?.(`🔎 检查 Claude 订阅账号「${name}」`)
      const accountId = await enrollClaudeAccount(name, phase => opts.onStatus?.(phase === 'syncing'
        ? `⏳ Claude 订阅「${name}」已登录，正在完成首次同步`
        : `🔎 验证 Claude 订阅账号「${name}」`))
      const source = getTokenSourceForAccount('claude-sub', accountId)
      if (!source) throw new Error('Claude 账号目录未就绪')
      // rs 备注：与 restart() 一样，进行中的模型目录刷新随这次重启作废。账号已核实，之后才动旧进程。
      if (opts.restart) this.modelPanelRefreshEpoch++
      if (this.selectedProvider !== 'claude' || this.selectedTokenSourceId !== 'claude-sub') {
        await this.applyModelSelectionUnlocked('claude', source.defaultModel,
          tokenSourceRuntimeModel(source, source.defaultModel)?.defaultEffort ?? null, 'claude-sub')
      }
      this.claudeStartAccountOverride = accountId
      try {
        const resume = this.pendingConversationLaunch?.kind !== 'fresh'
          && !!(this.proc?.isAlive() || this.lastSessionRef || this.pendingConversationLaunch)
        return resume ? await this.restartUnlocked(true, opts) : await this.startUnlocked(opts)
      } finally {
        this.claudeStartAccountOverride = undefined
      }
    })
  }

  async applyModelSelection(
    provider: AgentProvider,
    model: string,
    effort: AgentReasoningEffort | null,
    tokenSourceId?: string,
  ): Promise<void> {
    await this.runLifecycle('apply-model-selection', () =>
      this.applyModelSelectionUnlocked(provider, model, effort, tokenSourceId)
    )
  }

  async applyModelSelectionUnlocked(
    provider: AgentProvider,
    model: string,
    effort: AgentReasoningEffort | null,
    tokenSourceId?: string,
  ): Promise<void> {
    const previousProvider = this.selectedProvider
    const nextSourceId = tokenSourceId ?? this.selectedTokenSourceId
    const ts = getTokenSource(nextSourceId)
    const nextModel = ts ? model || null : provider === 'codex' ? null : model
    const nextEffort = ts
      ? effort ?? tokenSourceRuntimeModel(ts, model || ts.defaultModel)?.defaultEffort ?? null
      : provider === 'codex' ? null : effort

    // Keep both routing and its durable selection unchanged until the old
    // process has actually stopped. A failed close must remain retryable.
    await this.stopIdleMismatchedProcessUnlocked(provider, nextSourceId, nextModel, nextEffort)
    const previousConversation = previousProvider !== provider ? {
      anchors: feishu.getTurnAnchors(this.sessionName).slice(),
      base: feishu.getSessionBranchBase(this.sessionName),
      pending: feishu.getPendingConversationLaunch(this.sessionName),
    } : null
    if (previousConversation) feishu.replaceTurnAnchors(this.sessionName, [], null, null)
    try {
      feishu.bindSessionModelChecked(this.sessionName, provider, nextModel, nextEffort, nextSourceId)
    } catch (error) {
      if (previousConversation) {
        try {
          feishu.replaceTurnAnchors(this.sessionName, previousConversation.anchors,
            previousConversation.base, previousConversation.pending)
        } catch (restoreError) {
          throw new AggregateError([error, restoreError],
            `model selection write failed: ${messageOf(error)}; conversation state restore failed: ${messageOf(restoreError)}`)
        }
      }
      throw error
    }
    if (previousConversation) this.pendingConversationMaterialization = null
    if (previousConversation || nextSourceId !== this.selectedTokenSourceId) this.crashedSessionId = null
    if (provider !== 'codex' || nextSourceId !== 'codex-sub') this.codexQuotaWaitLaunch = null
    this.selectedProvider = provider
    this.selectedTokenSourceId = nextSourceId
    this.selectedModel = nextModel
    this.selectedEffort = nextEffort
    this.lastSessionRef = feishu.getSessionResumeRef(this.sessionName, provider)
    this.lastSessionId = this.lastSessionRef?.sessionId ?? null
  }

  async stopIdleMismatchedProcess(): Promise<void> {
    await this.runLifecycle('stop-idle-mismatched', () => this.stopIdleMismatchedProcessUnlocked())
  }

  processSourceMatches(source: TokenSource | undefined, model?: string | null): boolean {
    if (this.proc?.quotaWaitPromise && !this.proc.sessionId && this.proc.turnRetry?.reason === 'quota') return true
    if (this.proc?.sourceRevision) return this.proc.sourceRevision() === tokenSourceProcessRevision(source, model)
    return !this.proc || !this.procSourceRevisions.has(this.proc)
      || this.procSourceRevisions.get(this.proc) === tokenSourceProcessRevision(source, model)
  }

  modelSelectionNeedsProcessStop(
    provider = this.selectedProvider,
    tokenSourceId = this.selectedTokenSourceId,
    model = this.selectedModel,
    effort = this.selectedEffort,
  ): boolean {
    const proc = this.proc
    return !!proc?.isAlive() && (
      this.blockedProc === proc
      || proc.provider !== provider
      || proc.tokenSourceId !== tokenSourceId
      || provider === 'claude' && proc.provider === 'claude' && effort !== null
        && ((proc.lastEffort ?? this.selectedEffort) === 'default') !== (effort === 'default')
      || !this.processSourceMatches(this.tokenSource(tokenSourceId), model)
    )
  }

  private async stopIdleMismatchedProcessUnlocked(
    provider = this.selectedProvider,
    tokenSourceId = this.selectedTokenSourceId,
    model = this.selectedModel,
    effort = this.selectedEffort,
  ): Promise<void> {
    // provider 或 token source 任一变化 = 进程 env 不再匹配 → idle 时杀掉,下轮重 spawn 换 env。
    // 同 provider 跨 source(GLM↔DeepSeek↔Claude 订阅)env(base_url/凭据)不同也必须重启,
    // 否则热切换只改 model 不换 env → 模型名打到上一个 source 的 base_url(silent divergence)。
    if (!this.proc || !this.modelSelectionNeedsProcessStop(provider, tokenSourceId, model, effort)) return
    if (this.currentTurn || this.openingTurn || this.bgResumeCardless
      || this.pendingUserMessageCount > 0 || this.pendingMidTurnMsgs.length > 0) return
    await this.stopIdleProcessUnlocked(this.proc)
  }

  private async stopIdleProcessUnlocked(proc: AgentProcess): Promise<void> {
    this.beginProcStop(proc)
    this.initCount = 0
    // 进程换掉:恢复轮标记 / 孤儿缓冲随旧进程作废,否则会泄漏到新进程的
    // boot init,把一次干净启动误判成 bg_task_resume 轮开出幽灵卡。
    this.bgResumePending = false
    this.discardOrphanAssistant()
    this.currentTurnUsageBaseline = null
    this.currentTurnUsageBaselineKnown = false
    this.usageTotalsSeedUnknown = false
    this.status = 'stopped'
    let resumableStateError = await this.settleProcResumableState(proc)
    let killError: unknown = null
    // Use the backend's shutdown deadline: Claude SDK alone allows about 2 s
    // for graceful cleanup, so the former 1 s override reported false failures.
    try { await proc.kill() }
    catch (e) { killError = e }
    resumableStateError = await this.settleProcResumableState(proc)
    // Subagents and background shells die with their process. Left "running", their rows
    // would keep counting as active Claude load.
    let backgroundError: unknown = null
    try { await this.resetBackgroundTasks() }
    catch (e) {
      backgroundError = e
      logError('session: idle stop background cleanup failed', e)
    }
    const confirmed = this.finishProcStop(proc, killError)
    this.opts.onLifecycleChange?.()
    const failures = [
      ...(killError ? [killError] : !confirmed ? [new Error(this.blockedProcReason ?? 'process stop unconfirmed')] : []),
      ...(resumableStateError ? [new Error(resumableStateError)] : []),
      ...(backgroundError ? [backgroundError] : []),
    ]
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) {
      throw new AggregateError(failures, `idle process stop failed: ${failures.map(messageOf).join('; ')}`)
    }
  }

  private startFooterTimer(
    cardId: string,
    initialStatus: string,
    renderContent: (status: string) => string = status => status,
  ): FooterTimer {
    const startedAt = Date.now()
    let status = initialStatus
    let stopped = false
    let pending = false
    let paused = false
    let dirty = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const render = (): void => {
      if (stopped) return
      if (pending) { dirty = true; return }
      pending = true
      dirty = false
      const writtenStatus = status
      void this.replaceFooterContent(cardId, renderContent(timedStatus(status, startedAt))).then(result => {
        pending = false
        if (stopped) return
        if (result.landed) {
          if (dirty) render()
          return
        }
        paused = true
        if (timer) clearTimeout(timer)
        timer = null
        if (dirty && status !== writtenStatus) render()
      })
    }
    // footer 显示「状态词 + 耗时」(见 timedStatus)。bucket 只在档位边界 push;
    // second 前 10m 固定 1s,之后按 5m 档位。setStatus 切换状态也立即 push。
    // elapsedSec 仍基于 startedAt,供 closeStatusCard 结束时显示总耗时。
    const scheduleNext = (): void => {
      if (stopped || paused) return
      const { nextDelayMs } = liveElapsed(Date.now() - startedAt, liveElapsedMode())
      timer = setTimeout(() => { render(); scheduleNext() }, Math.max(1, Math.ceil(nextDelayMs)))
    }
    render()
    scheduleNext()
    return {
      setStatus(next: string): void {
        if (next === status) return
        status = next
        render()
      },
      stop(): void {
        stopped = true
        if (timer) clearTimeout(timer)
      },
      elapsedSec(): number {
        return (Date.now() - startedAt) / 1000
      },
    }
  }

  /** Claude 原生安全分类器拦截：在群里单独发一张提醒卡，不写进本轮对话卡。会话级降级
   * 时本轮 footer 改为实际接着回答的降级模型；子 Agent 的局部降级每轮同一对模型只提醒
   * 一次。卡片发不出去时改发同样内容的纯文本。 */
  private async announceModelRefusal(notice: ModelRefusalNotice): Promise<void> {
    const turn = this.currentTurn
    if (turn && notice.kind === 'fallback' && notice.scope === 'session' && notice.fallbackModel) {
      // 与 runtimeModelSelection 同一显示口径：去掉 claude: 前缀和 [1m] 记账后缀。
      turn.model = notice.fallbackModel.replace(/^claude:/i, '').replace(/\[1m\]$/i, '')
    }
    if (notice.kind === 'fallback' && notice.scope === 'local' && turn) {
      const key = `${notice.originalModel ?? ''}\n${notice.fallbackModel ?? ''}`
      const seen = turn.localRefusalNotices ??= new Set()
      if (seen.has(key)) return
      seen.add(key)
    }
    const card = cards.modelRefusalNoticeCard(notice)
    // 连续降级时，后一条原生通知撤回前一条：原地改写前一张提醒卡，不再多发一张过时的卡。
    const superseded = notice.retracted.map(id => this.refusalNoticeMessages.get(id)).find(Boolean)
    if (superseded) {
      try {
        await feishu.updateCard(superseded, card)
        this.rememberRefusalNotice(notice.uuid, superseded)
        return
      } catch (error) {
        logError('session: model refusal notice update failed', error)
      }
    }
    await this.sendModelNotice(card, cards.modelRefusalNoticeText(notice), sent => this.rememberRefusalNotice(notice.uuid, sent))
  }

  /** 发一张模型提醒卡；卡片发不出去时改发同样内容的纯文本。 */
  private async sendModelNotice(card: object, text: string, onSent?: (messageId: string) => void): Promise<void> {
    let failure: unknown
    const sent = await feishu.sendCard(this.chatId, card, error => { failure = error })
    if (sent) return onSent?.(sent)
    logDiagnostic('session: model notice card failed')
    await feishu.sendTextRaw(this.chatId, `${text}\n（提醒卡发送失败，改发文字：${formatChatFeishuError(failure)}）`)
  }

  /** 「对话记录没存下来」的提醒。进程退出时才会有，停止会话要等它发完，否则 daemon 停机会把它截断。 */
  private writesLostNotice: Promise<unknown> | null = null

  private announceWritesLost(errorCode: string | null): void {
    const cause = errorCode === 'ENOSPC' ? '磁盘已满' : errorCode === 'EDQUOT' ? '磁盘配额已用完' : `写入磁盘失败（${errorCode ?? '原因 MISS'}）`
    this.writesLostNotice = feishu.sendTextRaw(this.chatId,
      `⚠️ ${cause}，Claude Code 有一部分对话记录没存下来，续接后它可能不记得这段内容。请先清理磁盘空间。`)
      .catch(error => logError('session: lost writes notice failed', error))
  }

  /** 本进程已提醒过的换模型（账号、请求的模型、实际回答的模型）。 */
  private readonly announcedReroutes = new Set<string>()

  /** Codex 上游换了模型来回答：本轮 footer 写实际回答的模型，并在群里单独发一张提醒卡。不改 `proc.lastModel`
   * （会话设置没变，账号额度也按它记账）。账号被标记后每一轮都会这样，同样的情况每个进程只提醒一次。 */
  private async announceModelReroute(proc: AgentProcess, notice: ModelReroutedNotice): Promise<void> {
    if (this.currentTurn) this.currentTurn.model = notice.toModel
    const account = this.accountAssignmentLabel(proc)
    const key = [account, notice.fromModel, notice.toModel].join('\n')
    if (this.announcedReroutes.has(key)) return
    this.announcedReroutes.add(key)
    const source = { account, flagged: notice.reason === 'highRiskCyberActivity' && boundCodexAccount(proc) !== null }
    await this.sendModelNotice(cards.modelRerouteNoticeCard(notice, source), cards.modelRerouteNoticeText(notice, source))
  }

  /** 原生降级通知 uuid → 已发提醒卡的 message_id，供后续撤回它的通知原地改写；只留最近几条。 */
  private readonly refusalNoticeMessages = new Map<string, string>()

  private rememberRefusalNotice(uuid: string | null, messageId: string): void {
    if (!uuid) return
    this.refusalNoticeMessages.delete(uuid)
    this.refusalNoticeMessages.set(uuid, messageId)
    while (this.refusalNoticeMessages.size > 16) {
      this.refusalNoticeMessages.delete(this.refusalNoticeMessages.keys().next().value!)
    }
  }

  async openStatusCard(
    title: string,
    initialStatus: string,
    template: 'blue' | 'green' | 'orange' | 'red' | 'grey' | 'turquoise' = 'blue',
  ): Promise<StatusCardHandle | null> {
    const startedAt = Date.now()
    const card = cards.statusCard({
      sessionName: this.sessionName,
      title,
      status: statusMarkdown(timedStatus(initialStatus, startedAt)),
      template,
    })
    let sendFailure: unknown
    const messageId = await feishu.sendCard(this.chatId, card, error => { sendFailure = error })
    if (!messageId) {
      logDiagnostic('session: status card send failed')
      await feishu.sendTextRaw(this.chatId, `❌ 创建状态卡片失败: ${title}\n${formatChatFeishuError(sendFailure)}`)
      return null
    }
    let cardId: string
    try { cardId = await cardkit.convertMessageToCard(messageId) }
    catch (e) {
      logError('session: status card id_convert failed', e)
      await feishu.closeUninitializedCard(messageId, `❌ 状态卡片初始化失败：${title}`)
      await feishu.sendTextRaw(this.chatId, `❌ 状态卡片初始化失败: ${title}\n${formatChatFeishuError(e)}`)
      return null
    }
    cardkit.recordCardCreated(cardId, 1)
    return {
      cardId,
      title,
      timer: this.startFooterTimer(
        cardId,
        initialStatus,
        status => cards.statusCardContent(title, status),
      ),
    }
  }

  setStatusCard(handle: StatusCardHandle | null, status: string): void {
    handle?.timer.setStatus(status)
  }

  async closeStatusCard(handle: StatusCardHandle | null, finalStatus: string): Promise<void> {
    if (!handle) return
    handle.timer.stop()
    const elapsed = handle.timer.elapsedSec()
    const content = cards.statusCardContent(handle.title, `${finalStatus} (${cards.formatDuration(elapsed)})`)
    await cardkit.flush(handle.cardId)
    const result = await this.settleTerminalCard(handle.cardId, content,
      cards.streamingOffSettings({ durationSec: elapsed, suffix: finalStatus }))
    if (!result.ok) {
      logError('session: status card terminal transaction incomplete', result.detail)
      await feishu.sendTextRaw(this.chatId, `⚠️ 状态卡片终态写入失败 (${result.detail})：${finalStatus}\n${cardFailureDetails(result.failures)}`)
    } else if (result.shortened) {
      await feishu.sendTextRaw(this.chatId, `状态卡片空间不足，完整结果如下。\n${content}`)
    }
  }

  /** 终态页脚和关闭设置各自只在飞书明确拒绝大小（200860）时换短文案一次。
   * 禁止删正文腾空间。若仍未落地，保留原诊断与可修复状态，并安排到期回收。 */
  private async settleTerminalCard(
    cardId: string, footer: string | null, settings: object,
    short = { footer: '结果见消息', summary: '已收尾' },
  ) {
    const failures: cardkit.CardWriteFailure[] = []
    const onFailure = (failure: cardkit.CardWriteFailure) => { failures.push(failure) }
    const writeFooter = (text: string) => cardkit.replaceElementChecked(
      cardId, cards.ELEMENTS.footer, this.footerElement(text), { notifyCardFailure: false, onFailure })
    let footerLanded = footer === null || await writeFooter(footer)
    const shortened = !footerLanded && failures.at(-1)?.code === 200860
    if (shortened) footerLanded = await writeFooter(short.footer)
    // 先清掉尚未发出的中间摘要，避免旧进度覆盖终态。
    cardkit.cancelSummary(cardId)
    const footerFailures = failures.length
    // A child can finish while the footer is in flight. Pick up that change
    // here, in the same synchronous block that queues the terminal PATCH.
    let settingsLanded = await cardkit.patchSettingsChecked(cardId, this.backgroundPanel.summarySettings(cardId) ?? settings, onFailure)
    if (!settingsLanded && failures.length > footerFailures && failures.at(-1)?.code === 200860) {
      settingsLanded = await cardkit.patchSettingsChecked(cardId, cards.streamingOffSettings({ suffix: short.summary }), onFailure)
    }
    const ok = footerLanded && settingsLanded
    if (!ok) cardkit.disposeLater(cardId)
    else if (!this.backgroundPanel.retain(cardId)) await cardkit.dispose(cardId)
    return { ok, shortened, failures, detail: `footer=${footerLanded ? 'ok' : 'MISS'}, settings=${settingsLanded ? 'ok' : 'MISS'}` }
  }

  private async runLifecycle<T>(_label: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.lifecycleTail
    let release!: () => void
    this.lifecycleTail = new Promise<void>(resolve => { release = resolve })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }

  private beginTurnOpen(
    proc: AgentProcess | null = this.proc,
    procEpoch = this.procEpoch,
    backendTurnStarted = false,
  ): TurnOpenOwner {
    if (this.openingTurnOwner) {
      throw new Error(
        `turn card open already owned by token=${this.openingTurnOwner.token}; ` +
        'same-process opens must wait for the current owner',
      )
    }
    this.unclaimedClaudeInit = false
    let resolveDone!: () => void
    const done = new Promise<void>(resolve => { resolveDone = resolve })
    const owner: TurnOpenOwner = {
      token: ++this.turnOpenSequence,
      proc,
      procEpoch,
      sawResult: false,
      terminalForcePush: false,
      pendingCompactions: [],
      backendTurnStarted,
      userStopped: false,
      done,
      resolveDone,
    }
    // Antigravity 会在没有 prompt 的情况下自行唤醒：任何开卡窗口里都可能先到它的输出（此时本轮输入还没发出），
    // 先按序攒着，卡片落地后回放（见 wireProc 的 dispatch 与 replayOpenWindowEvents）。
    if (proc?.provider === 'agy') owner.bufferedEvents = []
    this.openingTurnOwner = owner
    this.openingTurn = true
    return owner
  }

  /** stop 落在开卡窗口（openTurnCard 在途、currentTurn 还是空的）：这一轮同样被打断。
   * 实际可达的是不经同群消息队列开卡的入口：init 开的排队批次与 SDK 恢复轮、⏰ 唤醒/DSH
   * 「继续执行」、上一轮收尾后为排队消息开卡；冷启动与空闲直开的消息和 stop 同在一个群队列里
   * 串行，那两处的同类检查只是直接调用时的防御。只做标记，卡片落地后由开卡方以「🛑 打断」
   * 收尾、不再提交输入；后端已经开始的轮次同时中断，其 result 按打断丢弃。没有在开的卡，或
   * 这一轮的 result 已经到达（后端已结束、没有可停的）时返回 false。 */
  stopOpeningTurn(): boolean {
    const owner = this.openingTurnOwner
    if (this.currentTurn || !owner || owner.sawResult || owner.claudeOpen?.resultReceived) return false
    this.unclaimedClaudeInit = false
    if (owner.userStopped) return true
    owner.userStopped = true
    if (owner.backendTurnStarted || owner.proc?.hasAutonomousTurn?.()) {
      this.userInterrupted = true
      this.interrupt()
    }
    return true
  }

  /** stop 落在开卡失败后无卡续写的恢复轮/⏰ 轮（`bgResumeCardless`）：后端这一轮还在跑，同样打断，不回「当前没有
   * 正在执行的 turn」。没有卡可收尾：续窗立即结束，孤儿缓冲随打断作废、不兜底（同 kill），result 按打断丢弃。 */
  stopCardlessTurn(): boolean {
    if (!this.bgResumeCardless || this.currentTurn || this.openingTurn) return false
    this.unclaimedClaudeInit = false
    this.discardOrphanAssistant()
    this.userInterrupted = true
    this.interrupt()
    return true
  }

  private ownsTurnOpen(owner: TurnOpenOwner): boolean {
    return this.openingTurnOwner === owner
      && this.proc === owner.proc
      && this.procEpoch === owner.procEpoch
  }

  private releaseTurnOpen(owner: TurnOpenOwner): void {
    if (this.openingTurnOwner !== owner) return
    this.openingTurnOwner = null
    this.openingTurn = false
    // 用户的卡没开成或消息没送出，而 Claude 自己开始的那一轮还在跑：交还认领，它接下来的输出另开一张卡。
    if (!this.currentTurn && !owner.backendTurnStarted && owner.proc?.hasAutonomousTurn?.()) this.unclaimedClaudeInit = true
    this.replayOpenWindowEvents(owner)
    owner.resolveDone()
    // 此时 Claude 缓冲的 result 可以收掉这张卡，紧随其后的 init 可以立即认领下一张。
    if (owner.claudeOpen && !owner.userStopped) {
      for (const dispatch of owner.claudeOpen.events) {
        try { dispatch() } catch (error) { logError('session: Claude resume event failed', error) }
      }
    }
    this.steerPendingInputs()
  }

  private invalidateTurnOpen(): void {
    const owner = this.openingTurnOwner
    // 进程已被替换：攒下的是旧进程的事件，丢弃。
    if (owner) owner.bufferedEvents = undefined
    this.openingTurnOwner = null
    this.openingTurn = false
    owner?.resolveDone()
  }

  /** Wait for a same-process card-open transaction to finish. Process
   * replacement invalidates the old owner and fails this wait, preserving the
   * existing “new process supersedes old open” lifecycle while prohibiting two
   * opens in one process generation from migrating/rendering concurrently. */
  private async waitForTurnOpenSlot(proc: AgentProcess, epoch: number): Promise<boolean> {
    while (this.openingTurnOwner) {
      const owner = this.openingTurnOwner
      await owner.done
      if (this.proc !== proc || this.procEpoch !== epoch || !proc.isAlive()) return false
    }
    return this.proc === proc && this.procEpoch === epoch && proc.isAlive()
  }

  private attachProc(proc: AgentProcess): void {
    this.procAttachedAt = Date.now()
    this.crashedSessionId = null
    this.announcedReroutes.clear()
    this.submittedSteering.clear()
    this.steeringBoundary?.start()
    this.steeringBoundary = null
    this.modelSettingsChange?.cancel('原进程已更换')
    this.modelSettingsChange = null
    this.invalidateTurnOpen()
    this.unclaimedClaudeInit = false
    this.backgroundInputs.clear()
    this.stoppingProc = null
    this.blockedProc = null
    this.blockedProcReason = null
    this.proc = proc
    const epoch = ++this.procEpoch
    this.wireProc(proc, epoch)
  }

  private detachProc(proc: AgentProcess): boolean {
    if (this.proc !== proc) return false
    this.submittedSteering.clear()
    this.steeringBoundary?.start()
    this.steeringBoundary = null
    this.modelSettingsChange?.cancel('原进程已退出')
    this.modelSettingsChange = null
    this.invalidateTurnOpen()
    this.unclaimedClaudeInit = false
    this.backgroundInputs.clear()
    this.proc = null
    this.agentCapability = null
    if (this.stoppingProc === proc) this.stoppingProc = null
    if (this.blockedProc === proc) {
      this.blockedProc = null
      this.blockedProcReason = null
    }
    this.procEpoch++
    return true
  }

  private beginProcStop(proc: AgentProcess): void {
    this.steeringGeneration++
    this.submittedSteering.clear()
    this.steeringBoundary?.start()
    this.steeringBoundary = null
    if (this.modelSettingsChange?.proc === proc) {
      this.modelSettingsChange.cancel('原进程正在停止')
      this.modelSettingsChange = null
    }
    this.stoppingProc = proc
    this.agentCapability = null
    // The pending post-interrupt result belongs to this process, whose ordinary events
    // are ignored from here on. Left set, it would swallow the next process's first result.
    this.userInterrupted = false
  }

  acceptsAgentCapability(value: string): boolean {
    const expected = this.agentCapability
    if (!expected || !value || !this.proc?.isAlive()) return false
    const a = Buffer.from(expected)
    const b = Buffer.from(value)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  async cancelAgentRuns(reason = '用户取消'): Promise<void> {
    await this.opts.onCancelAgentRuns?.(this.sessionName, this.chatId, reason)
  }

  /** Returns true only when process termination is confirmed. */
  private finishProcStop(proc: AgentProcess, error: unknown): boolean {
    if (this.stoppingProc === proc) this.stoppingProc = null
    if (!proc.isAlive()) {
      this.discardPendingCodexTurnAnchors(proc, 'confirmed process stop')
      this.detachProc(proc)
      return true
    }
    this.blockedProc = proc
    this.blockedProcReason = error ? messageOf(error) : 'kill returned while process still reports alive'
    logError('session: process stop unconfirmed; lifecycle blocked', this.blockedProcReason)
    return false
  }

  blockedProcessMessage(): string | null {
    const proc = this.blockedProc
    if (!proc) return null
    if (!proc.isAlive()) {
      this.detachProc(proc)
      return null
    }
    return `旧 ${this.backendLabel(proc.provider)} 进程尚未确认退出，会话已阻断: ${this.blockedProcReason ?? '未知原因'}`
  }

  private async stopFailedInitialization(proc: AgentProcess): Promise<boolean> {
    if (this.proc !== proc) return !proc.isAlive()
    this.beginProcStop(proc)
    let error: unknown = null
    // Claude SDK 的 close() 自身会等 2 秒。沿用 Claude 的正常退出时限，避免提前误报终止未确认。
    try { await proc.kill(proc.provider === 'claude' ? undefined : 1_000) }
    catch (e) { error = e }
    return this.finishProcStop(proc, error)
  }

  /** Settle the exact process-owned Codex persistence transaction without
   * consulting mutable Session routing. Safe both before kill (barrier can
   * finish) and after close (late verified flag/failure is observable). */
  private async settleProcResumableState(proc: AgentProcess): Promise<string | null> {
    let materializationError: string | null = null
    const barrier = proc.conversationMaterializationBarrier?.()
    if (barrier) {
      try { await barrier }
      catch (error) {
        materializationError = `Codex 会话落盘确认失败: ${messageOf(error)}`
      }
    }
    const lateFailure = proc.conversationMaterializationFailure?.()
    if (lateFailure && proc.isConversationResumable?.() !== true) {
      materializationError = `Codex 会话落盘确认失败: ${messageOf(lateFailure)}`
    }
    const persistenceError = this.persistResumableSessionId(false, proc, false)
    return [materializationError, persistenceError].filter(Boolean).join('；') || null
  }

  // ── Lifecycle ──────────────────────────────────────────────────────
  private resetFreshConversationState(): void {
    this.daemonRestoreRequired = false
    this.crashedSessionId = null
    this.codexQuotaWaitLaunch = null
    this.turnCounter = 0
    this.pendingConversationMaterialization = null
    feishu.replaceTurnAnchors(this.sessionName, [], { kind: 'fresh' }, null)
    this.currentGoal = null
    this.cumStats = { tokens: 0, costUsd: 0, turns: 0 }
    this.lastTurnDelta = null
    this.currentTurnUsageBaseline = null
    this.currentTurnUsageBaselineKnown = false
    this.lastTurnUsage = null
    this.usageTotalsSeedUnknown = false
    this.taskList = cards.newTaskListMirror()
    this.taskCallsOutsideCard.clear()
    this.taskTouchedBeforeCard = false
  }

  async start(opts: LifecycleProgressOpts = {}): Promise<boolean> {
    return await this.runLifecycle('start', () => this.startUnlocked(opts))
  }

  /** Release only this chat's idle native writer. Never hold the lifecycle
   * queue while the user is in the browser, or stop another chat's process. */
  async pauseForCodexLogin(accountId: string, proc: AgentProcess | null): Promise<() => Promise<boolean>> {
    // Other chats were already ruled out by name (`assertCodexAccountFree`).
    const inUse = '账号正在被委派任务或后台查询使用，请稍后重试'
    if (!proc) throw new Error(inUse)
    return this.runLifecycle('pause-codex-login', async () => {
      const assertIdle = () => {
        if (!proc.isAlive() || proc !== this.proc || liveCodexAccount(proc) !== accountId
          || (proc instanceof CodexAccountProcess ? !proc.canReleaseForLogin(accountId) : codexAccountInUse(accountId, false, proc))) {
          throw new Error(inUse)
        }
        if (this.status !== 'idle' || this.hasActiveConversationWork() || this.hasActiveBackgroundWork()
          || this.fileDeliveries.size || this.manualContextCompactionPending || this.modelSettingsChange
          || this.pendingAsks.size || this.pendingPermissions.size || this.multiMsgBuffer
          || this.blockedProc || this.stoppingProc || this.modelSettingsChangesClosed
          || !Session.all.has(this) || this.selectedProvider !== 'codex' || this.selectedTokenSourceId !== 'codex-sub') {
          throw new Error('本群还有任务或操作未结束，请等会话空闲后再登录')
        }
      }
      assertIdle()
      const error = await this.settleProcResumableState(proc)
      if (error) throw new Error(error)
      const { background } = await this.workload()
      if (background === null) throw new Error('无法确认后台终端已结束，请稍后再登录')
      if (background) throw new Error('本群仍有后台终端在运行，请结束后再登录')
      assertIdle()
      const resume = proc.isConversationResumable?.() === true
      const empty = proc.launchKind === 'fresh' && this.turnCounter === 0
      if (resume ? !proc.sessionId : !empty) {
        throw new Error('原对话尚未确认保存，已保留当前进程，请稍后再登录')
      }
      this.modelPanelRefreshEpoch++
      await this.stopIdleProcessUnlocked(proc)
      const ref = this.lastSessionRef
      const token = Symbol()
      this.pausedCodexLogin = token
      return () => this.runLifecycle('resume-codex-login', async () => {
        if (this.pausedCodexLogin !== token) return false
        this.pausedCodexLogin = null
        if (this.proc || this.modelSettingsChangesClosed || !Session.all.has(this)
          || this.selectedProvider !== 'codex' || this.selectedTokenSourceId !== 'codex-sub'
          || this.lastSessionRef !== ref || isCodexLoginPending(accountId)) return false
        let status = ''
        this.codexStartAccountOverride = accountId
        try {
          const opts = { announce: false, afterCodexLogin: true, onStatus: (message: string) => { status = message } }
          const ok = resume ? await this.restartUnlocked(true, opts) : await this.startUnlocked(opts)
          if (!ok) throw new Error(status || '原会话恢复失败')
          return true
        } finally { this.codexStartAccountOverride = undefined }
      })
    })
  }

  private async reportPendingLogin(opts: LifecycleProgressOpts): Promise<false> {
    const message = '⏳ 本群正在更换 Codex 登录，请先完成或取消授权'
    opts.onStatus?.(message)
    if (opts.announce !== false) await feishu.sendText(this.chatId, message)
    return false
  }

  /** hi <name> is an explicit, one-start account override. Native errors remain authoritative.
   * `restart` (`rs 备注`) restarts and resumes on that account even when it is the one in use. */
  async startWithCodexAccount(accountId: string, opts: LifecycleProgressOpts & { restart?: boolean } = {}): Promise<boolean> {
    return this.runLifecycle(opts.restart ? 'rs-account' : 'hi-account', async () => {
      if (this.pausedCodexLogin) return this.reportPendingLogin(opts)
      codexAccounts.get(accountId)
      if (opts.restart) this.modelPanelRefreshEpoch++
      if (this.selectedProvider !== 'codex' || this.currentTokenSource()?.codexApiProvider) {
        if (this.proc?.isAlive()) await this.stopUnlocked('切换到 Codex', { ...opts, announce: false })
        const source = getTokenSourceForAccount('codex-sub', accountId)
        const model = source?.defaultModel || null
        feishu.replaceTurnAnchors(this.sessionName, [], null, null)
        feishu.bindSessionModelChecked(this.sessionName, 'codex', model, null, 'codex-sub')
        this.pendingConversationMaterialization = null
        this.selectedProvider = 'codex'
        this.selectedTokenSourceId = 'codex-sub'
        this.selectedModel = model
        this.selectedEffort = null
        this.lastSessionRef = feishu.getSessionResumeRef(this.sessionName, 'codex')
        this.lastSessionId = this.lastSessionRef?.sessionId ?? null
      }
      if (this.selectedTokenSourceId !== 'codex-sub') {
        feishu.bindSessionModelChecked(this.sessionName, 'codex', this.selectedModel, this.selectedEffort, 'codex-sub')
        this.selectedTokenSourceId = 'codex-sub'
      }
      this.codexStartAccountOverride = accountId
      const previousLaunch = this.pendingConversationLaunch
      this.pendingConversationLaunch ??= this.codexQuotaWaitLaunch
      try {
        // 中转站进程（`codex-account` 只改选择、来源被移出配置时仍在运行）不绑定订阅账号，不算「正在使用」默认账号。
        if (!opts.restart && this.proc?.isAlive() && this.proc.provider === 'codex' && boundCodexAccount(this.proc) === accountId
          && this.proc.turnRetry?.reason !== 'quota') {
          opts.onStatus?.(`✅ 正在使用「${codexAccounts.get(accountId).name}」`)
          return true
        }
        const resume = this.pendingConversationLaunch?.kind !== 'fresh'
          && !!(this.proc?.isAlive() || this.lastSessionRef || this.pendingConversationLaunch)
        return resume ? await this.restartUnlocked(true, opts) : await this.startUnlocked(opts)
      } finally {
        this.pendingConversationLaunch = previousLaunch
        this.codexStartAccountOverride = undefined
      }
    })
  }

  private async startUnlocked(opts: LifecycleProgressOpts = {}): Promise<boolean> {
    if (this.pausedCodexLogin) return this.reportPendingLogin(opts)
    const announce = opts.announce ?? true
    const report = opts.onStatus
    const blocked = this.blockedProcessMessage()
    if (blocked) {
      this.status = 'stopped'
      report?.(`❌ ${blocked}`)
      if (announce) await feishu.sendText(this.chatId, `❌ ${blocked}。请重试 stop/restart，或等待旧进程退出。`)
      return false
    }
    if (this.proc && !this.proc.isAlive()) this.detachProc(this.proc)
    if (this.isRunning()) {
      if (this.proc?.provider === this.selectedProvider) {
        report?.(this.withModelAndAccount(`✅ ${this.backendLabel()} 已运行`, this.proc))
        return true
      }
      await this.stopIdleMismatchedProcessUnlocked()
      if (this.proc?.isAlive()) {
        report?.(`⚠️ 当前 ${this.backendLabel(this.proc.provider)} turn 尚未结束，模型切换将在后续新 turn 生效`)
        return true
      }
    }
    if (this.selectedProvider === 'codex') report?.(this.currentTokenSource()?.codexApiProvider ? '🔎 检查 Codex API 来源' : '🔎 检查 Codex 登录')
    else report?.(this.selectedProvider === 'claude' ? '🔎 检查 Claude Code' : `🔎 检查 ${this.backendLabel()}`)
    if (this.selectedProvider === 'codex' && this.selectedTokenSourceId !== 'codex-sub'
      && !this.currentTokenSource()?.codexApiProvider
      && !feishu.isOpenAIChatGPTAuthenticated(this.codexAccountId())) {
      this.status = 'stopped'
      this.opts.onLifecycleChange?.()
      report?.('❌ Codex 未登录 ChatGPT 账号')
      if (announce) {
        let failure: unknown
        const sent = await feishu.sendCard(this.chatId, codexAccountCard({ phase: 'warning', title: '需要登录',
          hint: '默认：codex-login · 额外：codex-login 备注' }), error => { failure = error })
        if (!sent) await feishu.sendTextRaw(this.chatId,
          `❌ Codex 未登录，请发送 codex-login 或 codex-login 备注。\n登录引导卡片发送失败：${formatChatFeishuError(failure)}`)
      }
      return false
    }
    if (!existsSync(this.workDir)) {
      report?.(`🆕 创建项目目录 ~/${this.sessionName}`)
      if (announce) await feishu.sendText(this.chatId, `🆕 目录 ~/${this.sessionName} 不存在，正在创建…`)
      try { await feishu.provisionProject(this.workDir) }
      catch (e) {
        this.status = 'stopped'
        this.opts.onLifecycleChange?.()
        report?.(`❌ 创建项目失败: ${e}`)
        if (announce) await feishu.sendText(this.chatId, `❌ 创建项目失败: ${e}`)
        return false
      }
    }

    if (!opts.freshConversationStateAlreadyReset && !this.pendingConversationMaterialization) {
      this.resetFreshConversationState()
    }
    this.status = 'starting'
    report?.(this.withModelAndAccount(
      this.pendingConversationLaunch?.kind === 'resume' ? '🔁 恢复上一会话' : `🚀 启动 ${this.backendLabel()}`, null))
    let proc: AgentProcess
    try {
      await this.requireAutomaticCodexAccount()
      proc = this.spawnAgent()
    } catch (e) {
      const message = `${this.backendLabel()} 启动失败: ${messageOf(e)}`
      logError('session: Agent startup failed', e)
      report?.(`❌ ${message}`)
      if (announce) await feishu.sendText(this.chatId, `❌ ${message}`)
      this.status = 'stopped'
      this.opts.onLifecycleChange?.()
      return false
    }
    this.attachProc(proc)
    const backend = this.backendLabel()
    report?.(this.selectedProvider === 'claude'
      ? this.withModelAndAccount(`⏳ 检查 ${backend} 启动`, proc)
      : this.withModelAndAccount(`⏳ 等待 ${backend} init`, proc))
    const init = await this.initializeProcess(proc, () => {
      report?.(this.withModelAndAccount(`⏳ 仍在等待 ${backend} 启动`, proc))
    })
    if (init.state === 'error' || init.state === 'exit') {
      const detail = init.error ? messageOf(init.error) : init.state
      logError('session: init failed', detail)
      const stopConfirmed = await this.stopFailedInitialization(proc)
      const cleanup = stopConfirmed
        ? ''
        : `；进程终止未确认: ${this.blockedProcReason ?? '未知原因'}`
      const failure = `❌ ${backend} 启动失败: ${detail}${cleanup}`
      report?.(failure)
      if (announce) await feishu.sendText(this.chatId, failure)
      this.status = 'stopped'
      this.opts.onLifecycleChange?.()
      return false
    }
    if (init.state === 'timeout') {
      logDiagnostic('session: init wait timeout')
      const stopConfirmed = await this.stopFailedInitialization(proc)
      const cleanup = stopConfirmed
        ? ''
        : `；进程终止未确认: ${this.blockedProcReason ?? '未知原因'}`
      const message = `❌ ${backend} 启动超时（${SESSION_INIT_TIMEOUT_MS / 60_000} 分钟）${cleanup}`
      report?.(message)
      if (announce) await feishu.sendText(this.chatId, message)
      this.status = 'stopped'
      this.opts.onLifecycleChange?.()
      return false
    }
    if (this.proc !== proc || !proc.isAlive()) {
      const message = `${backend} 启动期间已退出`
      logDiagnostic('session: Agent exited during startup')
      report?.(`❌ ${message}`)
      if (announce) await feishu.sendText(this.chatId, `❌ ${message}`)
      this.detachProc(proc)
      this.status = 'stopped'
      this.opts.onLifecycleChange?.()
      return false
    }

    // The native authentication gate may observe a manual CLI re-login during
    // startup. Capture that one verified revision now; later changes must
    // still invalidate this process instead of being silently absorbed.
    this.captureAuthenticatedClaudeRevision(proc)

    if (init.state === 'waiting_quota') {
      if (this.pendingConversationLaunch && this.pendingConversationLaunch.kind !== 'fresh') {
        this.codexQuotaWaitLaunch = this.pendingConversationLaunch
      }
      this.status = 'starting'
      this.startedAt = Date.now()
      this.opts.onLifecycleChange?.()
      report?.(this.withModelAndAccount('⏳ 账号额度用尽 · 自动等待恢复，可用后继续', proc))
      if (announce) {
        let failure: unknown
        const sent = await feishu.sendCard(this.chatId, codexAccountCard({ phase: 'checking', title: '等待额度恢复',
          message: '额度恢复后自动继续', hint: 'stop 可取消等待' }), error => { failure = error })
        if (!sent) await feishu.sendTextRaw(this.chatId,
          `⏳ 等待额度恢复，可用后自动继续，stop 可取消等待。\n额度卡片发送失败：${formatChatFeishuError(failure)}`)
      }
      return true
    }
    if (announce) {
      const modelLine = this.withModelAndAccount(this.modelLine(), proc)
      await feishu.sendText(this.chatId, [
        this.withWorktreeInstructionNotice(`✅ Lodestar session "${this.sessionName}" 已就绪，发消息开始对话。`),
        modelLine,
      ].filter(Boolean).join('\n'))
    }
    this.status = 'idle'
    this.startedAt = Date.now()
    this.daemonRestoreRequired = false
    this.opts.onLifecycleChange?.()
    report?.(this.withModelAndAccount(this.withWorktreeInstructionNotice(`✅ ${this.backendLabel()} 已就绪`), proc))
    return true
  }

  private captureAuthenticatedClaudeRevision(proc: AgentProcess): void {
    if (proc.provider === 'claude' && proc.tokenSourceId === 'claude-sub' && processClaudeAccount(proc)) {
      const source = getTokenSourceForAccount('claude-sub', processClaudeAccount(proc)!)
      this.procSourceRevisions.set(proc, tokenSourceProcessRevision(source, this.selectedModel))
    }
  }

  /** 新建、恢复与分叉共用一个就绪时限。Claude 的 stream init 要到第一条输入才来，
   * 所以等 SDK 初始化（含订阅账号校验），其他后端等原生会话打开。 */
  private async initializeProcess(
    proc: AgentProcess,
    onStillWaiting: () => void,
  ): Promise<{ state: 'init' | 'ready' | 'error' | 'exit' | 'timeout' | 'waiting_quota'; error?: unknown }> {
    // Claude 可能在 sendInitialize 里同步报错，须先监听。短暂观察期结束不能跳过账号校验。
    const early = proc.provider === 'claude' ? this.waitForProcEarlyFailure(proc, CLAUDE_STARTUP_GRACE_MS) : null
    let initialization: Promise<void> | undefined
    try {
      proc.sendInitialize()
      initialization = proc.initializationPromise?.()
    } catch (error) {
      return { state: 'error', error }
    }
    if (!initialization || typeof initialization.then !== 'function') {
      if (early) return early
      return { state: 'error', error: new Error(`${this.backendLabel(proc.provider)} 初始化未提供确认事务`) }
    }
    return new Promise(resolve => {
      let settled = false
      const finish = (state: 'init' | 'ready' | 'error' | 'exit' | 'timeout' | 'waiting_quota', error?: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(noticeTimer)
        clearTimeout(timeoutTimer)
        resolve({ state, error })
      }
      const noticeTimer = setTimeout(() => {
        if (settled) return
        try { onStillWaiting() }
        catch (error) { finish('error', error) }
      }, SESSION_INIT_NOTICE_MS)
      const timeoutTimer = setTimeout(() => finish('timeout'), SESSION_INIT_TIMEOUT_MS)
      void early?.then(result => {
        if (result.state === 'error' || result.state === 'exit') finish(result.state, result.error)
      })
      void initialization.then(
        () => finish(early ? 'ready' : 'init'),
        error => finish('error', error),
      )
      void proc.quotaWaitPromise?.().then(() => finish('waiting_quota'), error => finish('error', error))
    })
  }

  private waitForProcEarlyFailure(
    proc: AgentProcess,
    graceMs: number,
  ): Promise<{ state: 'init' | 'error' | 'exit' | 'ready'; error?: unknown }> {
    return new Promise(resolve => {
      let settled = false
      const finish = (state: 'init' | 'error' | 'exit' | 'ready', error?: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        proc.off('init', onInit)
        proc.off('error', onError)
        proc.off('exit', onExit)
        resolve({ state, error })
      }
      const timer = setTimeout(() => finish('ready'), graceMs)
      const onInit = () => finish('init')
      const onError = (e: unknown) => finish('error', e)
      // The exit event carries `{ code, signal, expected }`, not an Error; reported as is
      // it reads 「启动失败: [object Object]」.
      const onExit = (e: { code?: number | null; signal?: string | null } | undefined) =>
        finish('exit', new Error(`进程已退出 (code=${e?.code ?? 'null'}, signal=${e?.signal ?? 'null'})`))
      proc.once('init', onInit)
      proc.once('error', onError)
      proc.once('exit', onExit)
    })
  }

  /** Drop every ⏳ OneSecond reaction this session is currently holding
   * on user chat messages, then empty the two tracking maps. Used by
   * every tear-down path (proc exit, kill, restart) so reactions don't
   * outlive the conversation that placed them — without this, a Codex
   * crash / daemon SIGTERM leaves orphan ⏳ stuck on user messages until
   * Feishu's UI eventually GCs them (which it doesn't, in practice).
   * closeTurnCard has its own release pass (with the slightly-early
   * merged-batch trade-off documented there); this is the catastrophic-
   * exit pass. Direct `deleteReaction` calls are fire-and-forget and
   * swallow their own failures (see feishu.deleteReaction). */
  private releaseAllReactions(): void {
    for (const [msgId, rid] of [
      ...this.pendingReactionIds.entries(),
      ...this.currentBatchReactionIds.entries(),
    ]) {
      if (rid) void feishu.deleteReaction(msgId, rid)
    }
    this.pendingReactionIds = new Map()
    this.currentBatchReactionIds = new Map()
  }

  clearStaleIdleQueueState(_reason: string): void {
    if (this.initCount < 1 || this.currentTurn || this.openingTurn || this.pendingUserMessageCount === 0) return
    this.pendingUserMessageCount = 0
    // Release stale ⏳ reactions left on the abandoned batch's chat
    // messages. addReaction callbacks still in flight will fall through
    // to the orphan path in onUserMessage's trackReaction helper.
    for (const [m, rid] of this.pendingReactionIds) {
      if (rid) void feishu.deleteReaction(m, rid)
    }
    this.pendingReactionIds = new Map()
  }

  async stop(reason = '已终止', opts: LifecycleProgressOpts = {}): Promise<void> {
    this.modelPanelRefreshEpoch++
    if (!opts.keepFiles) this.cancelFileDeliveries(reason)
    await this.runLifecycle('stop', () => this.stopUnlocked(reason, opts))
  }

  /** 生图与分卷恢复和普通附件共用会话取消登记，覆盖已经摘下的卡和换卡窗口。 */
  registerFileOperation() {
    const controller = new AbortController()
    const handle = {
      cancel(reason: string) {
        if (controller.signal.aborted) return false
        controller.abort(new DOMException(reason, 'AbortError'))
        return true
      },
    }
    this.fileDeliveries.add(handle)
    return { signal: controller.signal, cancel: handle.cancel, release: () => this.fileDeliveries.delete(handle) }
  }

  /** Keep the chat actor free to accept stop while the host streams a large download. */
  startVolumeMerge(managerOpenId: string, messageId: string, choice?: number): void {
    if (this.volumeMerge) {
      void feishu.sendText(this.chatId, '本群正在合并分卷，请等合并完成或发 stop 取消。')
      return
    }
    const { signal, cancel, release } = this.registerFileOperation()
    this.cancelVolumeMerge = cancel
    this.volumeMerge = mergeDeliveryVolumes({
      chatId: this.chatId, projectName: this.sessionName, managerOpenId, createdAt: Date.now(),
    }, messageId, choice, signal).catch(async error => {
      if (signal.aborted) return
      logError('file delivery: volume merge failed', error)
      await feishu.sendText(this.chatId, `❌ 合并分卷未完成\n${redactMemberIds(messageOf(error))}`)
    }).catch(error => logError('file delivery: volume merge notice failed', error)).finally(() => {
      release()
      this.volumeMerge = undefined
      this.cancelVolumeMerge = undefined
    })
  }

  /** `kill`、重启、停机和群解散才取消还没传完的文件；`stop` 只打断任务，文件照常传完。 */
  private cancelFileDeliveries(reason: string): void {
    for (const delivery of this.fileDeliveries) delivery.cancel(reason)
  }

  /** 没有正在执行的 turn 时：还有文件没传完。 */
  hasUnfinishedFiles(): boolean { return this.fileDeliveries.size > 0 }

  /** 取消了未完成的文件上传后，在群里说哪些没发出；云空间文件另由交付卡列出。 */
  private async announceFileCancellation(unsent: string[]): Promise<void> {
    this.fileCancellationNotice = feishu.sendText(this.chatId, `🛑 已取消未完成的文件上传，已上传文件保留（未发出：${unsent.join('、')}）`)
    await this.fileCancellationNotice
  }

  private async stopUnlocked(reason = '已终止', opts: LifecycleProgressOpts = {}): Promise<void> {
    this.pausedCodexLogin = null
    if (!opts.keepFiles) this.cancelFileDeliveries(reason)
    // 群已解散或机器人已退群：卡片收尾与文字提示发不出去，失败还要等满一分钟恢复窗口，只做本地清理。
    const chatGone = opts.chatGone === true
    const merging = chatGone ? undefined : this.volumeMerge
    const announce = !chatGone && (opts.announce ?? true)
    const report = opts.onStatus
    this.daemonRestoreRequired = false
    this.crashedSessionId = null
    const proc = this.proc
    // Close admission before delegated cancellation can await network/process
    // cleanup. The old main process must not create replacements during it.
    if (proc) this.beginProcStop(proc)
    let cancellationError: unknown = null
    try { await this.cancelAgentRuns(reason) }
    catch (error) { cancellationError = error }
    if (!proc) {
      // 还在后台传的文件刚被取消，等它们说完哪些没发出：停机时这里一返回 daemon 就退出。
      if (!chatGone && !opts.keepFiles) {
        await this.waitForTurnCloses().then(() => this.fileCancellationNotice)
          .catch(e => logError('session: stop file cancellation notice failed', e))
      }
      if (merging) await merging
      this.status = 'stopped'
      this.opts.onLifecycleChange?.()
      if (cancellationError) throw cancellationError
      report?.('⚪ session 当前未运行')
      if (announce) await feishu.sendText(this.chatId, `⚪ session "${this.sessionName}" 当前未运行`)
      return
    }
    // Close the tiny materialization→stop window: Codex sets its durable flag
    // before emitting conversation_materialized, so an immediately following
    // stop can still persist the exact process-owned resume point.
    let stopResumeError = this.persistResumableSessionId(false, proc, false)
    let stopMaterializationError: string | null = null
    report?.(`🛑 停止 ${this.backendLabel(proc.provider)}`)
    // Flip lifecycle state SYNCHRONOUSLY before awaiting kill — daemon's
    // SIGTERM cleanup snapshots `isRunning()` and if we're still mid-
    // `proc.kill()` await it'll see proc!=null and write us into the
    // alive marker, which makes the next boot auto-revive a session
    // the user explicitly killed. Reordering the null-out fixes that
    // race (bug observed 2026-05-15: `kill` immediately followed by
    // `systemctl restart` revived the killed session on boot).
    this.invalidateTurnOpen()
    let currentClose: Promise<void> | undefined
    if (this.currentTurn && chatGone) this.dropTurnCardLocally()
    else if (this.currentTurn) {
      currentClose = this.closeTurnCard(`🛑 ${reason}`, { filesInBackground: opts.keepFiles }).catch(e => {
        logError('session: stop current main-card close failed', e)
      })
    }
    // 群已不存在时也不等在途的卡片收尾：它们写不进去，自行结束。文件照常传完时只等这一轮的卡，更早的可能还在等上传。
    // 停机时这里一返回 daemon 就退出，所以也等取消的文件说完哪些没发出。
    const turnClose = chatGone || opts.keepFiles ? currentClose : this.waitForTurnCloses().then(() => this.fileCancellationNotice)
      .catch(e => logError('session: stop main-card close failed', e))
    this.beginProcStop(proc)
    this.status = 'stopped'
    const lifecycleErrors: unknown[] = []
    // Persist the user's stop intent before the first kill await. If the
    // daemon is hard-killed while the backend exits, the alive marker must
    // already exclude this Session.
    try { this.opts.onLifecycleChange?.() }
    catch (e) {
      lifecycleErrors.push(e)
      logError('session: stop intent lifecycle write failed', e)
    }
    const materializationBarrier = proc.conversationMaterializationBarrier?.()
    if (materializationBarrier) {
      try { await materializationBarrier }
      catch (error) {
        stopMaterializationError = `Codex 会话落盘确认失败: ${messageOf(error)}`
      }
      stopResumeError = this.persistResumableSessionId(false, proc, false)
    }
    this.clearMultiMsgBuffer('stop')
    this.pendingUserMessageCount = 0
    this.pendingMidTurnMsgs = []
    this.pendingTurnInputs = []
    this.lastUserOpenId = ''
    this.releaseAllReactions()
    this.initCount = 0
    this.invalidateTurnOpen()
    this.bgResumePending = false
    this.unclaimedClaudeInit = false
    this.backgroundInputs.clear()
    // 用户主动停止:孤儿缓冲随轮作废,不兜底推送。
    this.discardOrphanAssistant()
    this.pendingAsks.clear()
    this.pendingPermissions.clear()
    this.currentTurnUsageBaseline = null
    this.currentTurnUsageBaselineKnown = false
    this.usageTotalsSeedUnknown = false
    // 进程的普通事件已不再处理，它名下的任务不会再变：任务行的收尾与结束进程同时进行。launchd 默认只给 5 秒退出时间，
    // 逐行写卡排在后面，daemon 停机时会来不及写完，卡上一直显示运行中。
    const backgroundClose = Promise.allSettled([this.resetBackgroundTasks(chatGone)])
    let killError: unknown = null
    try { await proc.kill() }
    catch (e) { killError = e }
    const lateMaterializationFailure = proc.conversationMaterializationFailure?.()
    if (lateMaterializationFailure && proc.isConversationResumable?.() !== true) {
      stopMaterializationError = `Codex 会话落盘确认失败: ${messageOf(lateMaterializationFailure)}`
    }
    // A turn may materialize while SIGTERM is in flight. wireProc deliberately
    // ignores ordinary events once stopping begins, but Codex flips its
    // verified resumable flag before emitting the event; persist that exact
    // owned process once more before detach.
    stopResumeError = this.persistResumableSessionId(false, proc, false)
    // Card cleanup is independent from process ownership. Never let a
    // Feishu/CardKit failure skip finishProcStop: that would leave
    // stoppingProc set without blockedProc and turn later inputs into a black
    // hole whose backend events are deliberately ignored.
    const cleanupResults = [
      ...await backgroundClose, ...await Promise.allSettled([turnClose, merging, this.writesLostNotice]),
    ]
    const cleanupErrors = cleanupResults
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map(result => result.reason)
    for (const error of cleanupErrors) {
      logError('session: stop terminal cleanup failed', error)
    }
    const confirmed = this.finishProcStop(proc, killError)
    try { this.opts.onLifecycleChange?.() }
    catch (e) {
      lifecycleErrors.push(e)
      logError('session: stop final lifecycle write failed', e)
    }
    const failures: unknown[] = [
      ...(cancellationError ? [cancellationError] : []),
      ...(killError ? [killError] : []),
      ...(!confirmed && !killError ? [new Error(this.blockedProcReason ?? 'process stop unconfirmed')] : []),
      ...cleanupErrors,
      ...lifecycleErrors,
      ...(stopResumeError ? [new Error(stopResumeError)] : []),
      ...(stopMaterializationError && proc.isConversationResumable?.() !== true
        ? [new Error(stopMaterializationError)]
        : []),
    ]
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) {
      throw new AggregateError(failures, `stop failed: ${failures.map(messageOf).join('; ')}`)
    }
    report?.(`✅ ${reason}`)
    if (announce) await feishu.sendText(this.chatId, `🔴 ${reason} (session: ${this.sessionName})`)
  }

  async restart(resume = false, opts: LifecycleProgressOpts = {}): Promise<boolean> {
    this.modelPanelRefreshEpoch++
    return await this.runLifecycle('restart', () => this.restartUnlocked(resume, opts))
  }

  requireDaemonRestore(): void {
    this.daemonRestoreRequired = true
  }

  async restoreAfterDaemonRestart(): Promise<boolean> {
    return await this.runLifecycle('daemon-restore', async () => {
      this.requireDaemonRestore()
      if (!this.lastSessionRef && !this.pendingMaterializationLaunch()) {
        const message = '❌ daemon 重启后没有可用的恢复点。请发送 rs 选择历史会话，或 hi 明确启动新会话。'
        this.status = 'stopped'
        this.opts.onLifecycleChange?.()
        await feishu.sendText(this.chatId, message)
        return false
      }
      return await this.restartUnlocked(true)
    })
  }

  /** Explicit local restart exception: one new continuation request on the
   * restored conversation, never a replay or an implicit fresh start. */
  async continueAfterDaemonRestart(): Promise<void> {
    await this.runLifecycle('daemon-continue', async () => {
      const proc = this.proc
      // Codex and DSH report init and their session id when the conversation opens. Claude reports
      // both only with its first native message, which needs an input: a restored Claude process is
      // ready once initialized, before any init (the state the first ordinary message after a restore
      // is delivered in), and is identified by the saved conversation it resumes in place.
      // Antigravity CLI (ACP) emits init once its handshake has resumed the session, so a restored process
      // normally has initCount >= 1; a process identified only by its resumed session id is accepted the same way.
      const initialized = this.initCount >= 1 || proc?.provider === 'claude' || proc?.provider === 'agy'
      const procSessionId = proc?.sessionId ?? proc?.resumedSessionId ?? null
      if (this.daemonRestoreRequired || this.status !== 'idle' || !initialized || !proc?.isAlive()
        || !this.lastSessionRef || !procSessionId || procSessionId !== this.lastSessionRef.sessionId
        || proc.provider !== this.lastSessionRef.provider || this.lastSessionId !== procSessionId
        || this.modelSelectionNeedsProcessStop()
        || this.currentTurn || this.openingTurn || this.steeringSend
        || this.pendingUserMessageCount > 0 || this.pendingMidTurnMsgs.length > 0) {
        // 恢复没有失败，只是续接原会话的 Codex 进程在等全部账号的额度（普通消息此时提示「正在等待 Codex 额度恢复」
        // 并排队）。同样不发续接请求、不重试，群里改为说明原因与之后怎么继续。
        if (this.daemonRestoreRequired && this.status === 'starting' && proc?.isAlive() && proc.provider === 'codex'
          && proc.quotaWaitPromise && proc.turnRetry?.reason === 'quota') throw new RestartContinuationQuotaWaitError()
        throw new Error('原会话尚未恢复为空闲可用状态，未发送自动续接请求')
      }
      // 重启后进程里已经没有发送者：续接轮的加急通知，以及它交付大文件时的
      // 发起人，都必须是原会话里最后发消息的那个人。实时读取会话尾部，身份不落盘。
      const recipient = this.lastUserOpenId || await this.lastMessageSender()
      // 固定字面量，只在真正找回推送对象时记一条。
      if (recipient) logDiagnostic('session: restart continuation sender restored')
      await this.onUserMessageUnlocked(
        '[宿主重启自动续接] daemon 已重启并恢复本会话。按用户已授权的范围继续尚未完成的工作，先核对已有执行结果，不要重复已完成的测试或操作。若工作已完成，直接报告结果。',
        [], recipient, '', proc,
      )
    })
  }

  private async restartUnlocked(
    resume = false,
    opts: LifecycleProgressOpts & { afterCodexLogin?: boolean } = {},
    onResumeInvalidated?: (sessionId: string) => void,
  ): Promise<boolean> {
    if (this.pausedCodexLogin) return this.reportPendingLogin(opts)
    // An exception must not leave the internal status card's footer timer running forever.
    const owned: { statusCard: StatusCardHandle | null } = { statusCard: null }
    try {
      return await this.restartWithStatusCard(resume, opts, onResumeInvalidated, owned)
    } catch (error) {
      const statusCard = owned.statusCard
      owned.statusCard = null
      if (statusCard) {
        await this.closeStatusCard(statusCard, `❌ 重启失败: ${messageOf(error)}`)
          .catch(closeError => logError('session: restart failure status-card close failed', closeError))
      }
      throw error
    }
  }

  private async restartWithStatusCard(
    resume: boolean,
    opts: LifecycleProgressOpts & { afterCodexLogin?: boolean },
    onResumeInvalidated: ((sessionId: string) => void) | undefined,
    owned: { statusCard: StatusCardHandle | null },
  ): Promise<boolean> {
    const announce = opts.announce ?? true
    let report = opts.onStatus
    const statusBeforeResumeValidation = this.status
    let cancelledPending: PendingConversationLaunch | null = null
    if (!resume && !this.pendingConversationLaunch && this.pendingConversationMaterialization) {
      // Explicit clear/fresh restart cancels a prepared fork before any process
      // is stopped. Persistence failure leaves both routing and process intact.
      cancelledPending = this.pendingConversationMaterialization
      feishu.setPendingConversationLaunchChecked(this.sessionName, null)
      this.pendingConversationMaterialization = null
    }
    const explicitLaunch = this.pendingConversationLaunch
      ?? (resume ? this.codexQuotaWaitLaunch : null)
      ?? this.pendingMaterializationLaunch()
    // Keep the account the conversation was running on. It is only used when
    // every usable Claude account is out of quota (never for a fresh start),
    // so an rs restart resumes on the original account instead of another one.
    if (this.selectedProvider === 'claude' && !this.claudeResumeAccountId
      && (resume || explicitLaunch?.kind === 'resume' || explicitLaunch?.kind === 'fork')) {
      this.claudeResumeAccountId = processClaudeAccount(this.proc) ?? undefined
    }
    let prevSessionRef = this.lastSessionRef
    if (resume && !explicitLaunch && prevSessionRef?.cwd === null) {
      try {
        prevSessionRef = await this.resolveLegacyResumeRef(prevSessionRef)
        this.lastSessionRef = prevSessionRef
        this.lastSessionId = prevSessionRef.sessionId
      } catch (error) {
        const invalidation = this.invalidateMissingCodexResume(
          prevSessionRef.sessionId,
          error,
          onResumeInvalidated,
        )
        const status = invalidation
          ? `❌ 旧会话不可恢复: ${messageOf(error)}；${invalidation}`
          : `❌ 旧会话 cwd 校验失败: ${messageOf(error)}；请在进程已停时发送 rs 重新选择历史会话`
        this.status = this.proc?.isAlive() ? statusBeforeResumeValidation : 'stopped'
        report?.(status)
        if (announce) await feishu.sendText(this.chatId, status)
        return false
      }
    }
    let prevSessionId = prevSessionRef?.sessionId ?? null
    let launchSourceId = explicitLaunch && explicitLaunch.kind !== 'fresh'
      ? explicitLaunch.source.sessionId
      : prevSessionId
    let prevThreadLabel = launchSourceId ? diagnosticIdLabel(launchSourceId) : ''
    let resumeRefreshError: string | null = null
    const refreshMaterializedCodexResume = (current: AgentProcess | null = this.proc): void => {
      if (
        !resume
        || explicitLaunch
        || current?.provider !== 'codex'
        || current.isConversationResumable?.() !== true
      ) return
      resumeRefreshError = this.persistResumableSessionId(false, current, false)
      prevSessionRef = this.lastSessionRef
      prevSessionId = prevSessionRef?.sessionId ?? null
      launchSourceId = prevSessionId
      prevThreadLabel = launchSourceId ? diagnosticIdLabel(launchSourceId) : ''
    }
    let statusCard: StatusCardHandle | null = null
    if (!report && announce && resume && prevSessionId) {
      const initialStatus = this.proc
        ? this.withModelAndAccount(`🔁 重启 ${this.backendLabel(this.proc.provider)}`, null)
        : this.withModelAndAccount(`🔁 恢复上一会话 thread=${prevThreadLabel}`, null)
      statusCard = await this.openStatusCard('restart', initialStatus)
      owned.statusCard = statusCard
      if (statusCard) report = status => this.setStatusCard(statusCard, status)
    }
    const announceText = announce && !statusCard
    const closeInternalStatusCard = async (finalStatus: string): Promise<void> => {
      owned.statusCard = null
      if (statusCard) await this.closeStatusCard(statusCard, finalStatus)
    }
    const hadActiveConversationWork = Boolean(
      this.currentTurn
      || this.openingTurn
      || this.pendingUserMessageCount > 0
      || this.pendingMidTurnMsgs.length > 0
      || this.pendingTurnInputs.length > 0
      || cards.hasActiveBgTask(this.backgroundTasks)
      || this.pendingBgTasks.length > 0
      || this.backgroundSync,
    )
    // 主动重启:孤儿缓冲随轮作废,不兜底推送。必须在 kill 之前丢弃 ——
    // 否则 kill 触发的 exit 处理器会抢先把缓冲当作"进程崩溃残留"兜底推出去,
    // 违背 restart 的作废语义。null this.proc 也放到 kill 之前,让 exit 走
    // stale-proc 早退,不再重复兜底(与 stop() 同一模式)。
    this.bgResumePending = false
    this.invalidateTurnOpen()
    this.discardOrphanAssistant()
    this.cancelFileDeliveries('会话正在重启')
    if (this.currentTurn) {
      void this.closeTurnCard('🔁 已中止，正在重启').catch(e => {
        logError('session: restart current main-card close failed', e)
      })
    }
    const turnClose = this.waitForTurnCloses()
      .catch(e => logError('session: restart main-card close failed', e))
    let killError: unknown = null
    let cancellationError: unknown = null
    let stoppedProc: AgentProcess | null = null
    if (this.proc) {
      const proc = this.proc
      report?.(`🛑 停止当前 ${this.backendLabel(proc.provider)}`)
      stoppedProc = proc
      // Seal the old owner before awaiting materialization. Otherwise a result
      // in this window can drain queued user input into the branch we are
      // about to kill, then restart clears that queue as if it never ran.
      const previousCapability = this.agentCapability
      this.beginProcStop(proc)
      try { await this.cancelAgentRuns('会话正在重启') }
      catch (error) { cancellationError = error }
      const materializationBarrier = proc.conversationMaterializationBarrier?.()
      if (materializationBarrier) {
        try { await materializationBarrier }
        catch (error) {
          resumeRefreshError = `Codex 会话落盘确认失败: ${messageOf(error)}`
        }
      }
      // Freeze any verified materialization after the old owner's event gate
      // has closed but before the process is signalled.
      refreshMaterializedCodexResume(proc)
      if (
        resume
        && !explicitLaunch
        && resumeRefreshError
        && !cancellationError
        && !hadActiveConversationWork
        && proc.isAlive()
      ) {
        if (this.proc === proc && this.stoppingProc === proc) {
          this.stoppingProc = null
          this.agentCapability = previousCapability
        }
        this.status = statusBeforeResumeValidation
        logError('session: restart checkpoint refresh failed', resumeRefreshError)
        const finalStatus = `❌ ${this.backendLabel(proc.provider)} 恢复点尚未安全落盘，已保留当前进程: ${resumeRefreshError}`
        report?.(finalStatus)
        if (announceText) await feishu.sendText(this.chatId, finalStatus)
        await closeInternalStatusCard(finalStatus)
        return false
      }
      try { await proc.kill() }
      catch (e) { killError = e }
      const lateMaterializationFailure = proc.conversationMaterializationFailure?.()
      if (lateMaterializationFailure && proc.isConversationResumable?.() !== true) {
        resumeRefreshError = `Codex 会话落盘确认失败: ${messageOf(lateMaterializationFailure)}`
      }
      // Also close the beginStop→process-exit window (see stopUnlocked).
      refreshMaterializedCodexResume(proc)
    } else if (!opts.afterCodexLogin) {
      // A prior stop can leave a delegated process whose exit was not yet
      // confirmed. Do not launch a new owner until that cleanup succeeds.
      // A login pause only released the idle main process. Leave unrelated
      // delegates on their own accounts running across its resume.
      try { await this.cancelAgentRuns('会话正在重启') }
      catch (error) { cancellationError = error }
    }
    this.clearMultiMsgBuffer('restart')
    this.pendingUserMessageCount = 0
    this.pendingMidTurnMsgs = []
    this.pendingTurnInputs = []
    this.lastUserOpenId = ''
    this.releaseAllReactions()
    this.initCount = 0
    this.invalidateTurnOpen()
    // bgResumePending / 孤儿缓冲已在 kill 前作废(见上)。
    this.pendingAsks.clear()
    this.pendingPermissions.clear()
    this.currentTurnUsageBaseline = null
    this.currentTurnUsageBaselineKnown = false
    // 后台任务随轮作废:旧 proc 的活跃 entry 不能带进新会话(会跨会话「复活」
    // 到新卡)。清理失败与 kill 失败分别保留，但二者都不能跳过进程所有权收敛。
    const cleanupResults = await Promise.allSettled([this.resetBackgroundTasks(), turnClose])
    const cleanupErrors = cleanupResults
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map(result => result.reason)
    for (const error of cleanupErrors) {
      logError('session: restart terminal cleanup failed', error)
    }
    const stopConfirmed = stoppedProc ? this.finishProcStop(stoppedProc, killError) : true
    const stopFailures = [
      ...(cancellationError ? [`agents=${messageOf(cancellationError)}`] : []),
      ...(killError ? [`kill=${messageOf(killError)}`] : []),
      ...(!stopConfirmed && !killError ? [`kill=${this.blockedProcReason ?? 'process stop unconfirmed'}`] : []),
      ...cleanupErrors.map(error => `cleanup=${messageOf(error)}`),
      ...(resumeRefreshError ? [`resume=${resumeRefreshError}`] : []),
    ]
    if (stopFailures.length > 0 && cancelledPending) {
      try {
        feishu.setPendingConversationLaunchChecked(this.sessionName, cancelledPending)
        this.pendingConversationMaterialization = cancelledPending
      } catch (error) {
        stopFailures.push(`pendingRestore=${messageOf(error)}`)
      }
    }
    if (stopFailures.length > 0) {
      const finalStatus = `❌ 旧 ${this.backendLabel()} 进程停止/清理失败: ${stopFailures.join('; ')}`
      this.status = 'stopped'
      this.opts.onLifecycleChange?.()
      report?.(finalStatus)
      if (announceText) await feishu.sendText(this.chatId, finalStatus)
      await closeInternalStatusCard(finalStatus)
      return false
    }
    const hasExplicitHistoricalLaunch = explicitLaunch?.kind === 'resume' || explicitLaunch?.kind === 'fork'
    if ((resume && prevSessionRef) || hasExplicitHistoricalLaunch) {
      this.status = 'starting'
      this.usageTotalsSeedUnknown = true
      report?.(this.withModelAndAccount(`🔁 恢复上一会话 thread=${prevThreadLabel}`, null))
      let proc: AgentProcess
      try {
        await this.requireAutomaticCodexAccount()
        proc = this.spawnAgent(prevSessionRef ?? undefined, explicitLaunch ?? undefined)
      } catch (e) {
        const finalStatus = `❌ ${this.backendLabel()} 恢复失败: ${messageOf(e)}`
        logError('session: resume failed before spawn', e)
        report?.(finalStatus)
        if (announceText) await feishu.sendText(this.chatId, finalStatus)
        this.status = 'stopped'
        this.opts.onLifecycleChange?.()
        await closeInternalStatusCard(finalStatus)
        return false
      }
      this.attachProc(proc)
      const backend = this.backendLabel()
      report?.(this.selectedProvider === 'claude'
        ? this.withModelAndAccount(`⏳ 检查 ${backend} 恢复启动`, proc)
        : this.withModelAndAccount(`⏳ 等待 ${backend} init 确认`, proc))
      const init = await this.initializeProcess(proc, () => {
        report?.(this.withModelAndAccount(`⏳ 仍在等待 ${backend} 恢复 thread=${prevThreadLabel}`, proc))
      })
      if (init.state === 'error' || init.state === 'exit' || init.state === 'timeout') {
        const invalidation = init.state === 'error'
          ? this.invalidateMissingCodexResume(launchSourceId, init.error, onResumeInvalidated)
          : null
        const detail = [init.error ? messageOf(init.error) : init.state, invalidation]
          .filter(Boolean)
          .join('；')
        logError('session: resume failed', detail)
        const stopConfirmed = await this.stopFailedInitialization(proc)
        const cleanup = stopConfirmed
          ? ''
          : `；进程终止未确认: ${this.blockedProcReason ?? '未知原因'}`
        const finalStatus = init.state === 'timeout'
          ? `❌ ${backend} 恢复超时（${SESSION_INIT_TIMEOUT_MS / 60_000} 分钟）${cleanup}`
          : `❌ ${backend} 恢复失败: ${detail}${cleanup}`
        report?.(finalStatus)
        if (announceText) await feishu.sendText(this.chatId, finalStatus)
        this.status = 'stopped'
        this.opts.onLifecycleChange?.()
        await closeInternalStatusCard(finalStatus)
        return false
      }
      if (this.proc !== proc || !proc.isAlive()) {
        const finalStatus = `❌ ${backend} 恢复期间已退出`
        report?.(finalStatus)
        if (announceText) await feishu.sendText(this.chatId, finalStatus)
        this.detachProc(proc)
        this.status = 'stopped'
        this.opts.onLifecycleChange?.()
        await closeInternalStatusCard(finalStatus)
        return false
      }
      this.captureAuthenticatedClaudeRevision(proc)
      const msg = this.withModelAndAccount(this.withWorktreeInstructionNotice(
        init.state === 'waiting_quota' ? '⏳ 账号额度用尽 · 等待后自动恢复原会话'
        : this.selectedProvider === 'claude' && init.state === 'ready'
          // Antigravity 经 ACP 的 session/resume 确认续接的会话并随即公布；没有公布（只有 resumedSessionId）时
          // 续接要等第一条输入时才算确认。
          || this.selectedProvider === 'agy' && !proc.sessionId
          ? `✅ 已准备恢复上一会话 thread=${prevThreadLabel}`
          : `✅ 已恢复上一会话 thread=${prevThreadLabel}`,
      ), proc)
      if (init.state === 'waiting_quota') {
        const launch = explicitLaunch ?? (prevSessionRef ? { kind: 'resume' as const, source: prevSessionRef } : null)
        if (launch && launch.kind !== 'fresh') this.codexQuotaWaitLaunch = launch
      }
      report?.(msg)
      if (announceText) await feishu.sendText(this.chatId, msg)
      this.status = init.state === 'waiting_quota' ? 'starting' : 'idle'
      this.startedAt = Date.now()
      if (init.state !== 'waiting_quota') this.daemonRestoreRequired = false
      this.opts.onLifecycleChange?.()
      try { await closeInternalStatusCard(msg) } catch (error) {
        logError('session: restart succeeded but status-card close failed', error)
        // 状态卡更新失败的飞书原文可能回显成员 ID：群内提示先去掉。
        await feishu.sendTextRaw(this.chatId, `⚠️ ${msg}\n状态卡收尾失败: ${redactMemberIds(messageOf(error))}`)
      }
      return true
    } else {
      // Resume requested but no prior session_id on file — surface it
      // explicitly rather than silently fresh-starting (the old behavior
      // hid the daemon-restart sessionId-loss bug for months).
      if (resume && !explicitLaunch) {
        report?.('⚠️ 没有可恢复的上一会话，将以新会话启动')
        if (announceText) await feishu.sendText(this.chatId, '⚠️ 没有可恢复的上一会话，将以新会话启动')
      }
      // Fresh conversation — drop cumulative stats and the visible turn
      // number so the next card starts from turn 1.
      this.resetFreshConversationState()
      return await this.startUnlocked({ ...opts, freshConversationStateAlreadyReset: true })
    }
  }

  /** Start a new Session process from a backend-native fork source. */
  async startForked(launch: Extract<ConversationLaunch, { kind: 'fork' }>, opts: LifecycleProgressOpts = {}): Promise<boolean> {
    return await this.runLifecycle('start-forked', async () => {
      validateConversationLaunch(launch, this.selectedProvider, this.workDir)
      const previousPending = feishu.getPendingConversationLaunch(this.sessionName)
      const pendingMaterialization: PendingConversationLaunch | null = this.selectedProvider === 'claude'
        ? { launch, previousSessionId: this.lastSessionId }
        : null
      if (pendingMaterialization) {
        // Persist before spawning. A daemon crash during Claude's startup grace
        // must still leave enough intent for the next boot/message to fork the
        // selected source rather than silently starting fresh.
        feishu.setPendingConversationLaunchChecked(this.sessionName, pendingMaterialization)
        this.pendingConversationMaterialization = pendingMaterialization
      }
      this.pendingConversationLaunch = launch
      try {
        const ok = await this.startUnlocked(opts)
        if (!ok && pendingMaterialization) {
          feishu.setPendingConversationLaunchChecked(this.sessionName, previousPending)
          this.pendingConversationMaterialization = previousPending
        }
        return ok
      } catch (error) {
        if (!pendingMaterialization) throw error
        try {
          feishu.setPendingConversationLaunchChecked(this.sessionName, previousPending)
          this.pendingConversationMaterialization = previousPending
        } catch (restoreError) {
          throw new AggregateError(
            [error, restoreError],
            `fork start and pending-intent restore failed: ${messageOf(error)}; ${messageOf(restoreError)}`,
          )
        }
        throw error
      } finally {
        this.pendingConversationLaunch = null
      }
    })
  }

  /** Stop the current process and bind this group to an explicit new launch.
   * Branch metadata commits only after the replacement backend is ready. If
   * that checked write fails, the replacement process is stopped and the old
   * resume/branch snapshot is restored before the failure escapes. */
  async rollbackTo(
    launch: ConversationLaunch,
    branchState?: {
      anchors: feishu.TurnAnchor[]
      base: ConversationBranchBase
      pendingLaunch?: PendingConversationLaunch | null
    },
    opts: LifecycleProgressOpts = {},
  ): Promise<boolean> {
    return await this.runLifecycle('rollback', async () => {
      validateConversationLaunch(launch, this.selectedProvider, this.workDir)
      const nextBranchState = branchState
        ? {
            anchors: branchState.anchors.slice(),
            base: branchState.base,
            pendingLaunch: branchState.pendingLaunch !== undefined
              ? branchState.pendingLaunch
              : this.selectedProvider === 'claude' && launch.kind === 'fork'
                ? { launch, previousSessionId: this.lastSessionId }
                : null,
          }
        : null
      const previousProc = this.proc
      const previousLastSessionId = this.lastSessionId
      const previousLastSessionRef = this.lastSessionRef
      const previousAnchors = feishu.getTurnAnchors(this.sessionName).slice()
      const previousBranchBase: ConversationBranchBase = feishu.getSessionBranchBase(this.sessionName)
      const previousPendingLaunch = feishu.getPendingConversationLaunch(this.sessionName)
      const previousState = {
        codexQuotaWaitLaunch: this.codexQuotaWaitLaunch,
        turnCounter: this.turnCounter,
        currentGoal: this.currentGoal,
        cumStats: { ...this.cumStats },
        lastTurnDelta: this.lastTurnDelta ? { ...this.lastTurnDelta } : null,
        currentTurnUsageBaseline: this.currentTurnUsageBaseline ? { ...this.currentTurnUsageBaseline } : null,
        currentTurnUsageBaselineKnown: this.currentTurnUsageBaselineKnown,
        lastTurnUsage: this.lastTurnUsage ? { ...this.lastTurnUsage } : null,
        usageTotalsSeedUnknown: this.usageTotalsSeedUnknown,
      }
      let invalidatedPreviousResume = false
      const restore = (): void => {
        if (invalidatedPreviousResume) {
          this.lastSessionId = null
          this.lastSessionRef = null
          feishu.clearSessionResumeChecked(this.sessionName, 'codex')
        } else {
          this.lastSessionId = previousLastSessionId
          this.lastSessionRef = previousLastSessionRef
          if (previousLastSessionRef) feishu.bindSessionResumeChecked(this.sessionName, previousLastSessionRef)
          else feishu.clearSessionResumeChecked(this.sessionName, this.selectedProvider)
        }
        feishu.replaceTurnAnchors(
          this.sessionName,
          previousAnchors,
          previousBranchBase,
          previousPendingLaunch,
        )
        this.pendingConversationMaterialization = previousPendingLaunch
        this.codexQuotaWaitLaunch = previousState.codexQuotaWaitLaunch
        this.turnCounter = previousState.turnCounter
        this.currentGoal = previousState.currentGoal
        this.cumStats = previousState.cumStats
        this.lastTurnDelta = previousState.lastTurnDelta
        this.currentTurnUsageBaseline = previousState.currentTurnUsageBaseline
        this.currentTurnUsageBaselineKnown = previousState.currentTurnUsageBaselineKnown
        this.lastTurnUsage = previousState.lastTurnUsage
        this.usageTotalsSeedUnknown = previousState.usageTotalsSeedUnknown
      }
      let pendingPrecommitted = false
      if (nextBranchState?.pendingLaunch) {
        // Claude does not emit the forked session id until first input. Commit
        // its launch intent before touching the process so a crash inside the
        // startup grace can be recovered on the next daemon boot.
        feishu.replaceTurnAnchors(
          this.sessionName,
          nextBranchState.anchors,
          nextBranchState.base,
          nextBranchState.pendingLaunch,
        )
        this.pendingConversationMaterialization = nextBranchState.pendingLaunch
        pendingPrecommitted = true
      }
      this.pendingConversationLaunch = launch
      const onResumeInvalidated = (sessionId: string): void => {
        invalidatedPreviousResume = previousLastSessionRef?.provider === 'codex'
          && previousLastSessionRef.sessionId === sessionId
      }
      try {
        let ok: boolean
        try {
          ok = launch.kind === 'fresh'
            ? await this.restartUnlocked(false, opts, onResumeInvalidated)
            : await this.restartUnlocked(true, opts, onResumeInvalidated)
        } catch (error) {
          // restartUnlocked can throw after a replacement has already been
          // attached (for example a ready/status callback failure). Never put
          // the old resume id back while that new fork is still alive.
          let stopError: unknown = null
          const candidate = this.proc && this.proc !== previousProc ? this.proc : null
          if (candidate) {
            try {
              await this.stopUnlocked('回滚启动事务失败', { announce: false })
            } catch (candidateStopError) {
              stopError = candidateStopError
            }
          }
          const candidateStopped = !candidate || (this.proc !== candidate && !candidate.isAlive())
          if (!candidateStopped && !stopError) {
            stopError = new Error('replacement process stop was not confirmed')
          }
          let restoreError: unknown = null
          if (candidateStopped) {
            try { restore() } catch (stateRestoreError) { restoreError = stateRestoreError }
          }
          const failures = [error, ...(stopError ? [stopError] : []), ...(restoreError ? [restoreError] : [])]
          if (failures.length === 1) throw error
          throw new AggregateError(
            failures,
            `rollback launch and cleanup failed: ${failures.map(messageOf).join('; ')}`,
          )
        }
        if (!ok) {
          restore()
          return false
        }
        // 就地续接（Antigravity 的 rs：agy 不能分叉）：本群从此写所选会话。进程以 session/resume 恢复后就改绑续接点，
        // 不等第一条输入，否则 daemon 重启或进程存活时的 rs 会回到旧会话。
        const inPlace = launch.kind === 'resume' ? launch.source : null
        if (nextBranchState || inPlace) {
          try {
            if (nextBranchState && !pendingPrecommitted) {
              feishu.replaceTurnAnchors(
                this.sessionName,
                nextBranchState.anchors,
                nextBranchState.base,
                nextBranchState.pendingLaunch,
              )
            }
            if (nextBranchState) this.pendingConversationMaterialization = nextBranchState.pendingLaunch
            if (inPlace) {
              feishu.bindSessionResumeChecked(this.sessionName, inPlace)
              this.lastSessionRef = { ...inPlace }
              this.lastSessionId = inPlace.sessionId
              if (inPlace.sessionId !== previousLastSessionId) {
                // 接上的是另一段会话：上一段的轮次编号、Goal 与累计统计不带过去（下一张卡从 #1 起，同 daemon 重启后恢复）。
                this.turnCounter = 0
                this.currentGoal = null
                this.cumStats = { tokens: 0, costUsd: 0, turns: 0 }
                this.lastTurnDelta = null
                this.lastTurnUsage = null
              }
            }
          } catch (commitError) {
            let stopError: unknown = null
            const candidate = this.proc
            try {
              await this.stopUnlocked('回滚分支状态持久化失败', { announce: false })
            } catch (error) {
              stopError = error
            }
            const candidateStopped = !candidate || (this.proc !== candidate && !candidate.isAlive())
            if (!candidateStopped && !stopError) {
              stopError = new Error('replacement process stop was not confirmed')
            }
            let restoreError: unknown = null
            if (candidateStopped) {
              try { restore() } catch (error) { restoreError = error }
            }
            const failures = [commitError, ...(stopError ? [stopError] : []), ...(restoreError ? [restoreError] : [])]
            if (failures.length === 1) throw commitError
            throw new AggregateError(
              failures,
              `rollback branch commit failed: ${failures.map(messageOf).join('; ')}`,
            )
          }
        }
        return ok
      } finally {
        this.pendingConversationLaunch = null
      }
    })
  }

  /** daemon 解散临时群(bye)时调:从 Session.all registry 移除,避免长期运行的 daemon
   *  因临时群不断建/散而累积孤立 Session 实例(sessions Map 已 delete,但 static all 不会)。 */
  dispose(): void {
    this.modelPanelRefreshEpoch++
    this.stopBackgroundRefresh()
    this.backgroundPanel.dispose()
    Session.all.delete(this)
  }

  /** Clean result 时记 backend-native checkpoint + 用户输入预览 + 文件变更记录。 */
  private recordTurnAnchor(checkpoint: ConversationCheckpoint | null | undefined): string | null {
    const proc = this.proc
    if (!proc?.sessionId || !checkpoint) return null
    if (
      checkpoint.provider !== proc.provider
      || checkpoint.source.sessionId !== proc.sessionId
      || checkpoint.source.cwd !== this.workDir
    ) {
      const message = `拒绝了与当前会话不匹配的 checkpoint provider=${checkpoint.provider} source=${checkpoint.source.sessionId}`
      logDiagnostic('session: checkpoint ownership mismatch')
      this.lastTurnUserPreview = ''
      return message
    }
    const anchor: feishu.TurnAnchor = {
      checkpoint,
      preview: redactPersonIdentifiers(this.lastTurnUserPreview.slice(0, 80)),
      ts: Date.now(),
      writes: this.currentTurn?.fileWrites ?? [],
    }
    this.lastTurnUserPreview = ''
    if (proc.provider === 'codex' && proc.isConversationResumable?.() !== true) {
      const pendingForProc = this.pendingCodexTurnAnchors.filter(pending => pending.proc === proc).length
      if (pendingForProc >= 64) {
        const message = 'Codex rollout 长期未确认，延迟 checkpoint 队列已满'
        logDiagnostic('session: checkpoint confirmation queue exhausted')
        return message
      }
      this.pendingCodexTurnAnchors.push({ proc, anchor })
      return null
    }
    return this.appendTurnAnchor(anchor)
  }

  private appendTurnAnchor(anchor: feishu.TurnAnchor): string | null {
    try {
      feishu.appendTurnAnchorChecked(this.sessionName, anchor)
      return null
    } catch (error) {
      const message = `分叉 checkpoint 持久化失败: ${messageOf(error)}`
      logError('session: checkpoint persistence failed', error)
      return message
    }
  }

  private flushPendingCodexTurnAnchors(proc: AgentProcess): string | null {
    let failure: string | null = null
    const remaining: typeof this.pendingCodexTurnAnchors = []
    for (const pending of this.pendingCodexTurnAnchors) {
      if (pending.proc !== proc || failure) {
        remaining.push(pending)
        continue
      }
      failure = this.appendTurnAnchor(pending.anchor)
      if (failure) remaining.push(pending)
    }
    this.pendingCodexTurnAnchors = remaining
    return failure
  }

  private discardPendingCodexTurnAnchors(proc: AgentProcess, _reason: string): void {
    if (proc.provider !== 'codex') return
    this.pendingCodexTurnAnchors = this.pendingCodexTurnAnchors.filter(pending => pending.proc !== proc)
  }

  worktreeProjectName(): string {
    return sessionWorktree.worktreeProjectName(this)
  }

  worktreeProjectDir(): string {
    return sessionWorktree.worktreeProjectDir(this)
  }

  private spawnDeveloperInstructions(userMessageTool?: string | null): string {
    return sessionWorktree.spawnDeveloperInstructions(this, userMessageTool)
  }

  delegatedAgentDeveloperInstructions(provider: AgentProvider): string {
    return sessionWorktree.delegatedAgentDeveloperInstructions(this, provider)
  }

  worktreeInstructionLoadedNotice(): string | null {
    return sessionWorktree.worktreeInstructionLoadedNotice(this)
  }

  withWorktreeInstructionNotice(text: string): string {
    return sessionWorktree.withWorktreeInstructionNotice(this, text)
  }

  worktreeExtraInstruction(): string | null {
    return sessionWorktree.worktreeExtraInstruction(this)
  }

  runWorktreeCommand(arg: string, userOpenId: string, requester?: RequesterTenant): Promise<void> {
    return sessionWorktree.runWorktreeCommand(this, arg, userOpenId, requester)
  }

  showWorktrees(): Promise<void> {
    return sessionWorktree.showWorktrees(this)
  }

  showAgentIdentityPanel(userOpenId = ''): Promise<void> {
    return sessionAgentIdentities.showAgentIdentityPanel(this, userOpenId)
  }

  onAgentIdentityPage(panelId: string, page: unknown, userOpenId: string): ModelActionResult {
    return sessionAgentIdentities.onAgentIdentityPage(panelId, page, userOpenId)
  }

  runCompactCommand(): Promise<void> {
    return sessionCompact.runCompactCommand(this)
  }

  showModelPanel(): Promise<void> {
    this.abandonModelCustomPrompt()
    return sessionModel.showModelPanel(this)
  }

  finishModelSettingsChange(change: sessionModel.ModelSettingsChange, outcome: sessionModel.ModelSettingsOutcome): Promise<ModelActionResult> {
    return this.runLifecycle('model-settings-complete', () => sessionModel.finishModelSettingsChange(this, change, outcome))
  }

  closeModelSettingsChanges(): void {
    this.modelPanelRefreshEpoch++
    this.modelSettingsChangesClosed = true
    this.modelSettingsChange?.cancel('daemon 正在停止')
  }

  modelSettingsBlockReason(): string | null {
    const change = this.modelSettingsChange
    if (!change || change.proc !== this.proc || !change.proc.isAlive()) return null
    return change.phase === 'pending'
      ? '模型设置仍在等待后端确认，请等待结果；取消切换请发 kill 或 restart。'
      : change.error ?? '模型设置未确认，请重新发送 md 选择模型。'
  }

  resumeInputAfterModelSettingsChange(): void {
    void this.drainMidTurnAndOpen().catch(async error => {
      const message = `模型设置已完成，但排队输入提交失败：${messageOf(error)}`
      logError('session: queued input submission failed', error)
      await feishu.sendTextRaw(this.chatId, `❌ ${message}`)
    })
  }

  onModelSelect(modelRaw: string, panelIdRaw = '', userOpenId = '', actionValue: any = null): Promise<ModelActionResult> {
    this.abandonModelCustomPrompt()
    return this.runLifecycle('model-select', () =>
      sessionModel.onModelSelect(this, modelRaw, panelIdRaw, userOpenId, actionValue)
    )
  }

  onModelEffortSelect(modelRaw: string, effortRaw: string, panelIdRaw = '', userOpenId = '', providerRaw = ''): Promise<ModelActionResult> {
    return this.runLifecycle('model-effort-select', () =>
      sessionModel.onModelEffortSelect(this, modelRaw, effortRaw, panelIdRaw, userOpenId, providerRaw)
    )
  }
  onProviderSelect(sourceIdRaw: string, panelIdRaw = '', refresh = false): Promise<ModelActionResult> {
    this.abandonModelCustomPrompt()
    return sessionModel.onProviderSelect(this, sourceIdRaw, panelIdRaw, refresh)
  }
  onModelPage(panelId: string, sourceId: string, page: number): Promise<ModelActionResult> {
    return sessionModel.onModelPage(this, panelId, sourceId, page)
  }
  onModelAddOpen(panelId: string, sourceId: string, refresh = false): Promise<ModelActionResult> {
    return sessionModel.onModelAddOpen(this, panelId, sourceId, refresh)
  }
  onModelListEdit(panelId: string, sourceId: string, model: string, action: 'add' | 'remove' | 'delete'): Promise<ModelActionResult> {
    return this.runLifecycle('model-list-edit', () => sessionModel.onModelListEdit(this, panelId, sourceId, model, action))
  }
  onModelPanelCancel(panelIdRaw = ''): Promise<ModelActionResult> {
    return sessionModel.onModelPanelCancel(this, panelIdRaw)
  }
  abandonModelCustomPrompt(): void { sessionModel.abandonModelCustomPrompt(this) }
  onModelCustomPrompt(sourceIdRaw: string, panelIdRaw: string, cardMessageId = ''): Promise<ModelActionResult> {
    return sessionModel.onModelCustomPrompt(this, sourceIdRaw, panelIdRaw, cardMessageId)
  }
  consumeModelCustomMessage(text: string, user: string): Promise<boolean> {
    return sessionModel.consumeModelCustomMessage(this, text, user)
  }

  onWorktreeDisband(slugRaw: string): Promise<WorktreeActionResult> {
    return sessionWorktree.onWorktreeDisband(this, slugRaw)
  }

  // ── 临时会话 / fork / back / rs 恢复(委托 session-temp)──
  showForkList(userOpenId = ''): Promise<void> { return sessionTemp.showForkList(this, userOpenId) }
  showBackList(userOpenId = ''): Promise<void> { return sessionTemp.showBackList(this, userOpenId) }
  showResumeList(userOpenId = ''): Promise<void> { return sessionTemp.showResumeList(this, userOpenId) }
  /** `requester` 只说明发起人是否外部联系人，事件到达时算出，缺省按内部成员处理。 */
  runBtwCommand(userOpenId: string, role = '', requester?: RequesterTenant): Promise<void> {
    return sessionTemp.runBtwCommand(this, userOpenId, role, requester)
  }
  runAutoBtwSwitch(on: boolean): Promise<void> { return sessionTemp.runAutoBtwSwitch(this, on) }
  runBtwListCommand(): Promise<void> { return sessionTemp.runBtwListCommand(this) }
  runByeCommand(userOpenId = ''): Promise<void> { return sessionTemp.runByeCommand(this, userOpenId) }
  onForkSelect(panelId: string, choiceId: string, userOpenId = '', requester?: RequesterTenant): Promise<sessionTemp.TempSelectionResult> {
    return sessionTemp.onForkSelect(this, panelId, choiceId, userOpenId, requester)
  }
  onBackSelect(panelId: string, choiceId: string, userOpenId = ''): Promise<sessionTemp.TempSelectionResult> {
    return sessionTemp.onBackSelect(this, panelId, choiceId, userOpenId)
  }
  onResumeSelect(panelId: string, choiceId: string, userOpenId = ''): Promise<sessionTemp.TempSelectionResult> {
    return sessionTemp.onResumeSelect(this, panelId, choiceId, userOpenId)
  }

  /** Run a bare-text control command (`hi`, `stop`, `kill`, `restart`, `clear`, `compact`, `model`)
   * plus their two-letter aliases where applicable.
   * Returns true if the command was consumed (don't forward to Codex). */
  runCommand(raw: string, userOpenId = '', messageId?: string, requester?: RequesterTenant, parentMessageId?: string): Promise<boolean> {
    return sessionCommands.runCommand(this, raw, userOpenId, messageId, requester, parentMessageId)
  }

  /** Build the group hi-panel snapshot: this project only — status, model, and the
   * account its live process actually uses with that account's cached quota.
   * Every project, the host and every account's quota are in the 1:1 panel. */
  async buildConsoleOpts(): Promise<cards.ConsoleOpts> {
    const runtime = this.runtimeModelSelection()
    const [workload, account, tpm] = await Promise.all([this.workload(), this.consoleAccount(), this.consoleTpm()])
    return {
      sessionName: this.sessionName,
      status: this.status,
      provider: runtime.provider,
      model: runtime.model ?? undefined,
      effort: runtime.effort ?? 'MISS',
      worktreeInstructionNotice: this.worktreeInstructionLoadedNotice(),
      ...(autoBtwEnabled(this.sessionName) ? { autoBtw: true } : {}),
      ...(this.isRunning() && this.startedAt ? { uptimeMs: Date.now() - this.startedAt } : {}),
      workload,
      account,
      tpm,
    }
  }

  private async consoleTpm(): Promise<cards.ConsoleOpts['tpm']> {
    const { groupTpm } = this.opts
    if (!groupTpm) return
    try {
      return await tpmWithin(() => groupTpm.read(), GROUP_TPM_WAIT_MS)
    } catch (error) {
      logError('session: console TPM read failed', error)
      return null
    }
  }

  /** The account this chat's live process actually runs on, with its cached quota (hi reads
   * caches only). Null without a live process or while Codex has not settled on an account —
   * the same cases in which the 1:1 panel omits the account name. A failed lookup shows
   * MISS instead of failing the whole card. */
  private async consoleAccount(): Promise<AccountUsage | null> {
    const proc = this.proc?.isAlive() ? this.proc : null
    if (!proc) return null
    try {
      // The live process decides, never the chat's next-start selection: `codex-account` switches the
      // selection without a restart, and a relay can leave the config while its process still runs.
      if (proc.provider === 'codex') {
        const source = getTokenSource(proc.tokenSourceId)
        if (source?.codexApiProvider) return await readTokenSourceAccountUsage(source)
        const account = liveCodexAccount(proc)
        return account === null ? null : await readCodexAccountUsage(account)
      }
      // Claude 订阅取本进程的账号视图（Claude·备注）；其他来源一个计费账号一行（GLM、DeepSeek、中转站）。
      const source = this.tokenSource(proc.tokenSourceId)
      if (!source || source.kind === 'claude-subscription' && !processClaudeAccount(proc)) return null
      return await readTokenSourceAccountUsage(source)
    } catch (error) {
      logError('session: console account MISS', error)
      return { id: 'error', label: 'MISS', usage: { state: 'network', windows: [], reason: messageOf(error) } }
    }
  }

  private async patchConsoleUsage(cardId: string): Promise<void> {
    // The usage panel shows only this project's account: no other project, host or account is read.
    const opts: cards.ConsoleOpts = { sessionName: this.sessionName, status: this.status, account: await this.consoleAccount() }
    let failure: cardkit.CardWriteFailure | undefined
    const landed = await cardkit.replaceElementChecked(
      cardId,
      cards.ELEMENTS.consoleUsage,
      cards.consoleUsageElement(opts),
      { notifyCardFailure: false, onFailure: detail => { failure = detail } },
    )
    if (!landed) throw new Error(`console usage element replace rejected: ${formatChatFeishuError(failure)}`)
  }

  /** Run a one-shot mutation on a static card, then close any streaming mode
   * that a 300309 recovery may have reopened. Only tombstone local state once
   * the close is confirmed; a failed close remains available for diagnosis or
   * a later repair instead of becoming an unwritable streaming orphan. */
  private async mutateStaticCard(
    cardId: string,
    label: string,
    mutation: () => Promise<void>,
  ): Promise<boolean> {
    let mutationLanded = true
    const failures: string[] = []
    try {
      await mutation()
    } catch (e) {
      mutationLanded = false
      failures.push(messageOf(e))
      logError('session: mutation failed', e)
    }
    let closed = false
    try {
      closed = await cardkit.patchSettingsChecked(cardId, { config: { streaming_mode: false } }, failure => {
        failures.push(formatChatFeishuError(failure))
      })
    } catch (e) {
      failures.push(formatChatFeishuError(e))
      logError('session: streaming-off failed', e)
    }
    if (!mutationLanded || !closed) {
      cardkit.disposeLater(cardId)
      await feishu.sendTextRaw(this.chatId, `⚠️ 卡片更新失败 (${label})。\n${failures.join('\n') || formatChatFeishuError(undefined)}`)
      return false
    }
    try { await cardkit.dispose(cardId) }
    catch (e) {
      logError('session: dispose failed', e)
      return false
    }
    return mutationLanded
  }

  private patchConsoleUsageLater(cardId: string): void {
    void this.mutateStaticCard(cardId, 'console usage', () => this.patchConsoleUsage(cardId))
  }

  async replaceStatusCardWithConsole(handle: StatusCardHandle, finalStatus: string): Promise<void> {
    handle.timer.stop()
    const elapsed = handle.timer.elapsedSec()
    const consoleOpts = await this.buildConsoleOpts()
    await cardkit.flush(handle.cardId)
    const failures: cardkit.CardWriteFailure[] = []
    const onFailure = (failure: cardkit.CardWriteFailure) => { failures.push(failure) }
    const projectLanded = await cardkit.replaceElementChecked(
      handle.cardId,
      cards.ELEMENTS.footer,
      cards.consoleProjectElement(consoleOpts, cards.ELEMENTS.footer),
      { onFailure },
    )
    const usageLanded = await cardkit.addElementChecked(
      handle.cardId,
      cards.consoleUsageElement(consoleOpts),
      { type: 'insert_after', targetElementId: cards.ELEMENTS.footer, onFailure },
    )
    const tpmLanded = consoleOpts.tpm === undefined || (usageLanded && await cardkit.addElementChecked(
      handle.cardId,
      tpmElement('本群', consoleOpts.tpm),
      { type: 'insert_after', targetElementId: cards.ELEMENTS.consoleUsage, onFailure },
    ))
    if (!projectLanded || !usageLanded || !tpmLanded) {
      await this.sendConsoleFallback(consoleOpts, cardFailureDetails(failures))
      await this.mutateStaticCard(handle.cardId, 'console structure', async () => {})
      return
    }
    cardkit.cancelSummary(handle.cardId)
    const closed = await cardkit.patchSettingsChecked(handle.cardId, cards.streamingOffSettings({
      durationSec: elapsed,
      suffix: finalStatus,
    }), onFailure)
    if (!closed) await feishu.sendTextRaw(this.chatId, `⚠️ 控制台卡片状态写入失败。\n${cardFailureDetails(failures)}`)
    this.patchConsoleUsageLater(handle.cardId)
  }

  async showConsole(): Promise<void> {
    // The first card already contains the current cached account snapshots.
    const opts = await this.buildConsoleOpts()
    let failure: unknown
    if (!await feishu.sendCard(this.chatId, cards.consoleCard(opts), error => { failure = error })) {
      await this.sendConsoleFallback(opts, formatChatFeishuError(failure))
    }
  }

  private async sendConsoleFallback(opts: cards.ConsoleOpts, detail: string): Promise<void> {
    // 复用本次 hi 已读取的本项目快照，不因卡片异常另查额度或发送其他群的信息。
    const usage = opts.account?.usage
    const text = [
      consoleProjectContent(opts),
      opts.account && `📊 账号额度\n${consoleUnifiedUsageContent(usage)}`,
      opts.tpm !== undefined && `${tpmTitle('本群', opts.tpm)}\n${tpmContent(opts.tpm)}`,
    ].filter(Boolean).join('\n').replace(/<\/?font\b[^>]*>|\*\*|`/g, '')
      .replace(/&#(38|60|62|92|96|42|95|91|93|126);/g, (_, n) => String.fromCharCode(Number(n)))
    await feishu.sendTextRaw(this.chatId, [
      text, opts.account && accountUsageError(usage), '⚠️ 控制台卡片写入失败，改发文字。', detail,
    ].filter(Boolean).join('\n'))
  }

  /** stop 打断已经开卡的这一轮：卡片以「🛑 打断」收尾，后端停下这一轮。后端还欠这一轮的 result 时才置
   * `userInterrupted`（那条 result 按打断丢弃，不重画已收尾的卡片）；result 已经到了的——卡片还在收尾，或事件
   * 暂存在追加消息的换卡里、随打断作废——不会再有第二条，置上会把下一轮的 result 吞掉，下一张卡永远收不了尾。
   * 先摘下卡片再打断：后端可能当场给出 result，那时 `currentTurn` 只会是打断之后新开的一轮。
   * 没有卡片要收就不等：更早的卡可能还在等上传。 */
  interruptTurn(): Promise<void> {
    const finished = this.status === 'idle' || !!this.steeringBoundary?.resultReceived
    this.userInterrupted = !finished
    const closing = this.currentTurn ? this.closeTurnCard('🛑 打断', { filesInBackground: true }) : Promise.resolve()
    this.interrupt()
    if (finished) this.status = 'idle'
    return closing
  }

  interrupt(): void {
    this.steeringGeneration++
    this.submittedSteering.clear()
    this.steeringBoundary?.start()
    this.steeringBoundary = null
    if (!this.proc) {
      // No backend will answer this interrupt, so no result may be skipped for it.
      this.userInterrupted = false
      return
    }
    this.proc.sendInterrupt()
  }

  /** `compact` keeps this chat's queue until the native compaction ends, so the command
   * that should end it would wait behind it. This runs as that command arrives, before it
   * is queued. `force` (kill/restart/clear) also stops a backend that ignores the interrupt. */
  cancelManualCompaction(force: boolean, graceMs = 10_000): void {
    const proc = this.proc
    if (!this.manualContextCompactionPending || !proc?.isAlive()) return
    this.manualContextCompactionCancelled = true
    // 状态卡还没开好、压缩尚未发出：只记取消，runCompactCommand 开卡回来即以「已取消」收尾，不打断空闲的后端。
    if (!this.manualContextCompactionDispatched) return
    proc.sendInterrupt()
    if (!force) return
    const timer = setTimeout(() => {
      if (!this.manualContextCompactionPending || this.proc !== proc || !proc.isAlive()) return
      void proc.kill().catch(error => logError('session: compaction force stop failed', error))
    }, graceMs)
    timer.unref?.()
  }

  private disabledClaudeSourceMessage(sourceId = this.selectedTokenSourceId): string | null {
    const source = this.tokenSource(sourceId)
    return source?.kind === 'claude-subscription' && !source.enabled
      ? source.modelCatalogState?.error ?? 'Claude Code 订阅未启用，请发送 claude-sub 查看状态'
      : null
  }

  /** Register the SDK-input claim before the write. AgentProcess implementations
   * may emit init/turn_started synchronously in tests or immediately on their
   * read loop, so incrementing after sendUserText leaves a boundary race. */
  private async sendClaimedUserText(proc: AgentProcess, text: string): Promise<boolean> {
    const settingsBlocked = this.modelSettingsBlockReason()
    if (settingsBlocked) throw new Error(settingsBlocked)
    // 其他群可能在开卡期间关闭全局开关；真正送入进程前再检查一次。
    const blocked = this.disabledClaudeSourceMessage(proc.tokenSourceId)
    if (blocked) {
      const message = `❌ ${blocked}。消息未送给 Agent，请启用后重发或通过 md 切换来源。`
      this.pendingTurnInputs = []
      if (this.currentTurn) await this.closeTurnCard(message, { unsubmitted: true, forcePush: !this.stoppingProc })
      else await feishu.sendText(this.chatId, message)
      this.status = 'idle'
      return false
    }
    this.unclaimedClaudeInit = false
    // Claude 正在跑自己开始的一轮：普通发送会中断它，它出错的 result 还会收掉这张卡，回答另落一张。按追加送入，原生在
    // 下一个空隙接上，合起来只来一次 result。消息已在卡首，不登记换卡；并入时没有新的 init，不占计数。刚被 stop 的那一轮
    // 除外：它的 result 要单独到达并丢弃。
    if (!this.userInterrupted && proc.hasAutonomousTurn?.()
      && await proc.steerUserText?.(withSteeringNote(text, proc.userMessageTool), [], undefined, 'bg_task_resume')) return true
    this.pendingUserMessageCount++
    try {
      proc.sendUserText(text, [])
    } catch (error) {
      this.pendingUserMessageCount = Math.max(0, this.pendingUserMessageCount - 1)
      throw error
    }
    return true
  }

  /** 卡片已经落地、`sendClaimedUserText` 却抛错（输入没送进后端）：不会再有 result 来收尾，卡片在这里以失败
   * 结束，否则 `currentTurn` 悬空，之后的消息都排在它后面等不到收尾。与 `drainMidTurnAndOpen` 的处理一致。 */
  private async failUnsubmittedTurn(turn: TurnState, proc: AgentProcess, error: unknown, notify: boolean): Promise<void> {
    logError('session: sendUserText failed after card open', error)
    const backend = this.backendLabel(proc.provider)
    if (this.currentTurn === turn) await this.closeTurnCard(`❌ ${backend} 接收消息失败`, { unsubmitted: true, forcePush: !this.stoppingProc })
    if (notify) await feishu.sendTextRaw(this.chatId, `❌ ${backend} 接收消息失败: ${messageOf(error)}。这条消息未开始处理，请重发。`)
    this.status = 'idle'
  }

  private async startColdUserTurn(text: string, wireText: string, userOpenId: string): Promise<void> {
    // 待生成的 Claude 分支有自己的启动意图；否则上一个进程异常退出时接着那段对话，其余情况是新对话。
    const crashed = !this.pendingConversationMaterialization && this.lastSessionRef?.sessionId === this.crashedSessionId
      ? this.lastSessionRef : null
    if (crashed) this.usageTotalsSeedUnknown = true
    else if (!this.pendingConversationMaterialization) this.resetFreshConversationState()
    const bootStatus = this.withModelAndAccount(crashed ? '🔁 恢复上一会话' : `🚀 启动 ${this.backendLabel()}`, null)
    const boot = async (onStatus: (status: string) => void): Promise<boolean> => {
      this.pendingConversationLaunch = crashed ? { kind: 'resume', source: crashed } : null
      let ok = false
      try {
        ok = await this.startUnlocked({ announce: false, freshConversationStateAlreadyReset: true, onStatus })
        return ok
      } finally {
        this.pendingConversationLaunch = null
        // 没接上时仍记着原对话：重发会再试一次。
        if (!ok && crashed) this.crashedSessionId = crashed.sessionId
      }
    }
    this.pendingTurnInputs.push(text)
    const openOwner = this.beginTurnOpen()
    try {
      const opened = await this.openTurnCard(openOwner, userOpenId, 'user_message', {
        initialFooter: 'Waiting...(0s)',
        startThinking: false,
        directStart: true,
        startupAccount: true,
      })
      const turn = opened
      if (!turn || this.currentTurn !== turn) return
      if (openOwner.userStopped) {
        // 防御：群里的 stop 经同群队列排在这条消息之后，冷启动期间到不了这里；直接调用 Session 时
        // 卡片还没落地就被 stop，则卡片以「🛑 打断」收尾、这条消息不再送入，进程照常启动留给下一条
        // 消息。卡片已经收尾，启动失败改发文字说明。
        await this.closeTurnCard('🛑 打断', { unsubmitted: true, filesInBackground: true })
        let lastStatus = ''
        const started = await boot(status => { lastStatus = status })
        if (!started) await feishu.sendText(this.chatId, lastStatus.startsWith('❌') ? lastStatus : '❌ 启动失败')
        return
      }
      const bootTimer = this.startFooterTimer(turn.cardId, bootStatus, status => this.withModel(status))
      let lastBootStatus = bootStatus
      let ok: boolean
      try {
        ok = await boot(status => {
          lastBootStatus = status
          bootTimer.setStatus(status)
        })
      } finally { bootTimer.stop() }
      await cardkit.flush(turn.cardId)
      if (!ok) {
        this.pendingUserMessageCount = 0
        this.pendingMidTurnMsgs = []
        this.pendingTurnInputs = []
        this.releaseAllReactions()
        const failure = lastBootStatus.startsWith('❌') ? lastBootStatus : '❌ 启动失败'
        // 退出处理可能已经收走这张卡；没有当前回合时 closeTurnCard 会等更早那些还在传文件的卡，下面同理。
        const close = this.currentTurn === turn ? this.closeTurnCard(
          crashed ? `${failure}。原来的对话没有接上：重发会再试一次，要重新开始请发 hi` : failure, { forcePush: true }) : null
        this.lastUserOpenId = ''
        await close
        return
      }
      const proc = this.proc
      if (!proc?.isAlive()) {
        if (this.currentTurn === turn) await this.closeTurnCard(`❌ ${this.backendLabel()} 启动后已退出`, { forcePush: true })
        return
      }
      // 防御：群里的 stop 经同群队列排在这条消息之后、按正常打断处理。直接调用 Session 时若启动
      // 期间本轮已被 stop 收尾（卡片显示「🛑 打断」、待发输入已清空），这条消息不能再送进后端执行；
      // 后端没有在跑的轮次，不会再有被打断轮的 result，等它的标记要清掉，否则会吞掉下一轮的
      // result；进程保持就绪，留给下一条消息。
      if (this.currentTurn !== turn) {
        this.userInterrupted = false
        return
      }
      this.startThinkingFooter(turn)
      this.notifyQuotaWaitIfNeeded(turn, proc.turnRetry)
      let submitted: boolean
      try { submitted = await this.sendClaimedUserText(proc, wireText) }
      catch (error) {
        await this.failUnsubmittedTurn(turn, proc, error, true)
        return
      }
      if (!submitted) return
      this.status = 'working'
      // 账号此时才确定；标题重绘排在用户输入送入后端之后，不拖慢首轮。
      await this.refreshTurnInputAccount(turn, proc)
    } finally {
      this.releaseTurnOpen(openOwner)
    }
  }

  // ── Inbound from Feishu ────────────────────────────────────────────
  /** 群里的一条普通消息（`>>>` … `<<<` 合并的算一条，`messageIds` 列出各段）：开着自动 BTW 时转到新开的
   * BTW 群处理，在本群队列之外进行；否则交给本群的 Agent。 */
  async acceptGroupMessage(
    text: string, files: string[], userOpenId: string, messageIds: string[], requester?: RequesterTenant,
  ): Promise<void> {
    if (!autoBtwEnabled(this.sessionName)) {
      await this.onUserMessage(text || '(empty)', files, userOpenId, messageIds.at(-1) ?? '')
      return
    }
    sessionCommands.backgroundSourceCommand(this,
      sessionTemp.runAutoBtw(this, { text, files, messageIds }, userOpenId, requester), '自动 BTW 失败')
  }

  /** Idle input starts a turn. Running Codex/Claude tasks receive native
   * steering input without interruption; opening/recovering processes and
   * backends without steering retain the explicit pending batch. */
  async onUserMessage(text: string, files: string[] = [], userOpenId = '', msgId = ''): Promise<void> {
    await this.runLifecycle('user-message', () => this.onUserMessageUnlocked(text, files, userOpenId, msgId))
  }

  private async onUserMessageUnlocked(text: string, files: string[], userOpenId: string, msgId: string, resumedProc?: AgentProcess): Promise<void> {
    if (this.pausedCodexLogin) {
      await feishu.sendText(this.chatId, '⏳ 本群正在更换 Codex 登录，这条消息未提交。请完成或取消授权后重发。')
      return
    }
    const settingsBlocked = this.modelSettingsBlockReason()
    if (settingsBlocked) {
      await feishu.sendText(this.chatId, `⚠️ ${settingsBlocked} 本条消息未送给 Agent，请确认设置后重发。`)
      if (resumedProc) throw new Error(settingsBlocked)
      return
    }
    const subscriptionDisabled = this.disabledClaudeSourceMessage()
    if (subscriptionDisabled) {
      await feishu.sendText(this.chatId, `❌ ${subscriptionDisabled}。消息未送给 Agent，请启用后重发或通过 md 切换来源。`)
      if (resumedProc) throw new Error(subscriptionDisabled)
      return
    }
    const blocked = this.blockedProcessMessage()
    if (blocked) {
      await feishu.sendText(this.chatId, `❌ ${blocked}。请重试 stop/restart，或等待旧进程退出。`)
      if (resumedProc) throw new Error(blocked)
      return
    }
    if (this.daemonRestoreRequired) {
      const waiting = this.proc
      if (this.status === 'starting' && waiting?.isAlive() && waiting.provider === 'codex' && waiting.quotaWaitPromise
        && waiting.turnRetry?.reason === 'quota' && !resumedProc) {
        // 恢复没有失败：续接原会话的 Codex 进程在等全部账号的额度。消息与普通的额度等待一样交给它排队，额度恢复、
        // 原会话续接后再处理（不新建会话）；等待失败后进程不再处于额度等待，仍按下面的恢复失败处理。
        await feishu.sendText(this.chatId, '⏳ 正在等待 Codex 额度恢复，恢复后在原会话中处理这条消息；发送 stop 可取消等待。')
      } else {
        await feishu.sendText(this.chatId, '❌ daemon 重启后的会话恢复尚未成功，这条消息未送给 Agent。请发送 rs 选择历史会话，或 hi 明确启动新会话，然后重发消息。')
        if (resumedProc) throw new Error('daemon 会话恢复尚未成功')
        return
      }
    }
    // Garbage-collect leftover state from a batch the SDK abandoned —
    // most commonly an AskUserQuestion mid-turn, which makes the SDK
    // emit `QUEUE remove × N` and drop every msg we'd already
    // sendText'd into its queue. The daemon doesn't see those remove
    // events, so `pendingUserMessageCount` and `pendingReactionIds`
    // stay stuck. If the SDK is idle right now (no turn, no eager-
    // open in flight) AND init has already fired at least once
    // (otherwise we'd be in the bootstrap race window where
    // leftover count IS valid — see wasBusy comment below), the
    // leftover count is stale and must be cleared BEFORE the
    // wasBusy computation — otherwise this fresh solo message is
    // misclassified as queued and its card closes with `📨 转交新卡`
    // instead of `✅`.
    this.clearStaleIdleQueueState('user_message')
    if (
      this.proc?.isAlive() &&
      !this.currentTurn &&
      !this.openingTurn &&
      !this.steeringSend &&
      this.pendingUserMessageCount === 0 &&
      this.pendingMidTurnMsgs.length === 0
    ) {
      await this.stopIdleMismatchedProcessUnlocked()
    }
    // Capture busy-state SYNC, before any state mutation — this decides
    // whether the message will visibly queue (gets the OneSecond → later
    // CheckMark lifecycle reactions on its Feishu chat message) or
    // eager-open its own card (no reaction needed; the card itself is
    // the acknowledgement).
    //
    // `pendingUserMessageCount > 0` catches the bootstrap race: daemon
    // just spawned, `initCount` is still 0 so no card is open yet, but
    // we've already sendText'd a previous user message into the SDK.
    // The next message lands in the SAME merged-batch SDK queue, so
    // it IS mid-flight from the SDK's perspective — without this
    // check, the daemon would mark it as solo (no ⏳ reaction) and
    // lose track of the queued turn.
    const wasBusy = this.currentTurn !== null || this.openingTurn
      || this.pendingUserMessageCount > 0 || this.pendingMidTurnMsgs.length > 0
    this.lastUserOpenId = userOpenId
    // File hint **inline 在 wireText 内部**,而不是依赖 sendUserText 把
    // files 拼到 message 整体头部。原因:drainMidTurnAndOpen merge N 条
    // wireText 时,若 files 还按整体拼接 → 所有 file hint 全堆在 long
    // message 开头,模型分不清哪个文件配哪条。inline 后每条 sub-message
    // 自带 file hint,SDK side 所有 sendUserText 调用 files 一律传空。
    const filePrefix = files.length ? files.map(f => `[file: ${f}]`).join(' ') + '\n' : ''
    const wireText = filePrefix + text

    // Reaction helper: track the OneSecond reaction so deleteReaction can
    // clear it later. Use empty-string sentinel until addReaction returns.
    const trackReaction = (id: string) => {
      this.pendingReactionIds.set(id, '')
      void (async () => {
        const rid = await feishu.addReaction(id, 'OneSecond')
        if (!rid) return
        if (this.pendingReactionIds.has(id)) {
          this.pendingReactionIds.set(id, rid)
        } else if (this.currentBatchReactionIds.has(id)) {
          this.currentBatchReactionIds.set(id, rid)
        } else {
          // Orphan: both maps cleared before our add returned. Delete
          // directly so the user doesn't see a stale ⏳ forever.
          void feishu.deleteReaction(id, rid)
        }
      })().catch(e => {
        logError('session: reaction tracking failed', e)
      })
    }

    if (resumedProc && (this.proc !== resumedProc || !resumedProc.isAlive())) {
      throw new Error('原会话进程已退出，未发送自动续接请求，也未创建新会话')
    }
    if (!this.isRunning()) {
      if (this.openingTurn || this.currentTurn) {
        this.pendingMidTurnMsgs.push({ text, wireText, userOpenId, msgId })
        if (msgId) trackReaction(msgId)
        return
      }
      await this.startColdUserTurn(text, wireText, userOpenId)
      return
    }

    // 开卡失败后无卡续写的恢复轮/⏰ 轮（bgResumeCardless）后端仍在跑：同样排队，等它的 result 再为这批消息开卡，
    // 不能另开新卡把输入送进去——那一轮的输出会混进新卡，它的 result 还会提前收掉新卡。
    if (this.currentTurn !== null || this.steeringSend || this.bgResumeCardless) {
      this.pendingMidTurnMsgs.push({ text, wireText, userOpenId, msgId })
      if (msgId) trackReaction(msgId)
      this.steerPendingInputs()
      return
    }

    // No in-flight turn: send straight to SDK. This path handles
    //   - first message after spawn (init not yet fired)
    //   - bootstrap race (sibling msgs landing before init#1)
    //   - solo message after a prior turn has fully closed
    // Eager-open path: open the card BEFORE feeding SDK, so a card-open
    // failure doesn't strand the daemon with SDK processing a turn we
    // have nowhere to render. `!openingTurn` means no sibling is mid-
    // open; `initCount >= 1` means SDK boot init has fired (otherwise
    // the init handler owns turn opening and we just feed the queue
    // below). On failure openTurnCard surfaces a red banner via
    // sendTextRaw; SDK was idle so no interrupt needed.
    if (!this.openingTurn && this.initCount >= 1) {
      const proc = this.proc!
      const epoch = this.procEpoch
      const openOwner = this.beginTurnOpen(proc, epoch)
      try {
        // openTurnCard 内部读 pendingTurnInputs 渲染 "📥 收到" panel,要在
        // 它之前 push;之后再 sendUserText 给 SDK,顺序无关紧要(panel 是
        // daemon 自渲染,跟 SDK input 流分离)。
        this.pendingTurnInputs.push(text)
        const opened = await this.openTurnCard(openOwner, userOpenId, 'user_message')
        if (openOwner.userStopped) {
          // 防御：群里的 stop 经同群队列排在这条消息之后，到不了这里；直接调用 Session 时卡片还没
          // 落地就被 stop，则这条消息不再送入，卡片以「🛑 打断」收尾。
          if (opened && this.currentTurn === opened) await this.closeTurnCard('🛑 打断', { unsubmitted: true, filesInBackground: true })
          if (resumedProc) throw new Error('用户已停止，未发送自动续接请求')
          return
        }
        if (!opened || this.currentTurn !== opened) {
          if (resumedProc) throw new Error('自动续接卡片未打开，未发送续接请求')
          return
        }
        if (this.proc !== proc || this.procEpoch !== epoch || !proc.isAlive()) {
          await this.closeTurnCard(`⚠️ ${this.backendLabel(proc.provider)} 已退出`, {
            unsubmitted: true,
            forcePush: !this.stoppingProc && !this.blockedProc,
          })
          if (resumedProc) throw new Error('原会话进程已退出，未发送自动续接请求')
          return
        }
        let submitted: boolean
        try { submitted = await this.sendClaimedUserText(proc, wireText) }
        catch (error) {
          // 自动续接的失败由调用方统一报告，这里只收尾卡片。
          await this.failUnsubmittedTurn(opened, proc, error, !resumedProc)
          if (resumedProc) throw error
          return
        }
        if (!submitted) {
          if (resumedProc) throw new Error('自动续接请求提交失败，未重试')
          return
        }
        this.status = 'working'
      } finally {
        this.releaseTurnOpen(openOwner)
      }
      return
    }

    // Non-eager path 分两支:
    //   A) openingTurn=true 或 pendingUserMessageCount>0 — sibling 在
    //      openTurnCard,或者 cold-start 第一条 sendUserText 已经发出在
    //      等 SDK init#1。两种情况下直接 sendUserText 都会让 SDK
    //      把这条偷偷合并进 sibling 的 turn(或第一条触发的 cold-start
    //      turn),但 panel input 已经被 snapshot 决定 → "内容跟响应不
    //      一致"race(02:22 + 03:19 现场,以及 commit 2258af4 注释里的
    //      cold-start "first write lands in idle SDK" empirical 行为)。
    //      改成 mid-turn buffer 风格:不 sendUserText、不 push
    //      pendingTurnInputs,等 sibling turn close 后由 result handler
    //      的 midBuffer drain 走 merge 一致处理。
    //   B) cold start 第一条 (initCount===0 且 pendingCount===0) — init
    //      还没来,必须 sendUserText 喂 SDK 才能 wake;init handler 后续
    //      触发 openTurnCard 时一次性消费 pendingTurnInputs。
    if (this.openingTurn || this.pendingUserMessageCount > 0) {
      this.pendingMidTurnMsgs.push({ text, wireText, userOpenId, msgId })
      if (msgId) trackReaction(msgId)
      return
    }
    this.pendingTurnInputs.push(text)
    if (!await this.sendClaimedUserText(this.proc!, wireText)) {
      if (resumedProc) throw new Error('自动续接请求提交失败，未重试')
      return
    }
    if (wasBusy && msgId) {
      // Bootstrap race / sibling-opening race: until a card is open,
      // the OneSecond ⏳ is the only ack the user gets. The init handler
      // inherits these via currentBatchReactionIds when it opens.
      trackReaction(msgId)
    }
  }

  // ── External API delegated to helpers ──────────────────────────────
  // Thin wrappers so daemon.ts keeps its `session.xxx(...)` call style;
  // bodies live in session-ask.ts / session-permission.ts.

  hasPendingAsk(): boolean {
    return sessionAsk.hasPendingAsk(this)
  }

  refreshPendingAsks(): void {
    sessionAsk.refreshPendingAsks(this)
  }

  askBlockReason(toolUseId: string): string | null {
    return sessionAsk.askBlockReason(this, toolUseId)
  }

  /** 多条消息缓冲入口(`>>>` 开始 / `<<<` 收尾 / 中段普通消息)。返回 true
   *  表示这条已被缓冲或已合并 flush,daemon 不应再调 onUserMessage。*/
  onMultiMessageInbound(text: string, files: string[], userOpenId: string, msgId: string, requester?: RequesterTenant): Promise<boolean> {
    return sessionMultimsg.onMultiMessageInbound(this, text, files, userOpenId, msgId, requester)
  }

  /** 丢弃多条消息缓冲并给每条打 ❌。stop/kill/restart/clear/exit 调用。*/
  clearMultiMsgBuffer(reason: string): void {
    sessionMultimsg.clearMultiMsgBuffer(this, reason)
  }

  onAskMessageAnswer(text: string, user: string, msgId: string): Promise<void> {
    return sessionAsk.onAskMessageAnswer(this, text, user, msgId)
  }

  onAskAnswer(toolUseId: string, questionIdx: number, optionIdx: number, user: string): Promise<boolean> {
    return sessionAsk.onAskAnswer(this, toolUseId, questionIdx, optionIdx, user)
  }

  onAskCustomAnswer(toolUseId: string, questionIdx: number, customText: string, user: string): Promise<boolean> {
    return sessionAsk.onAskCustomAnswer(this, toolUseId, questionIdx, customText, user)
  }

  onPermissionDecision(
    requestId: string,
    decision: 'allow' | 'allow_always' | 'deny',
    user: string,
  ): Promise<{ ok: boolean; message: string }> {
    return sessionPermission.onPermissionDecision(this, requestId, decision, user)
  }

  // ── Wiring Codex → Feishu ──────────────────────────────────────────
  /** A fresh Codex init only owns an in-memory thread id. Remove any older
   * selected Codex binding after the new process is ready so an idle stop or
   * daemon restart cannot revive either that ghost id or the pre-fresh
   * conversation. The checked write is part of the init transaction. */
  private clearResumeBindingForFreshCodex(proc: AgentProcess): void {
    if (proc.isConversationResumable?.()) {
      throw new Error('fresh Codex thread was unexpectedly marked resumable during init')
    }
    feishu.clearSessionResumeChecked(this.sessionName, 'codex')
    if (this.selectedProvider === 'codex') {
      this.lastSessionRef = null
      this.lastSessionId = null
    }
  }

  /** Migrate a ghost binding created by older Lodestar versions, but only
   * when the app-server explicitly confirms the exact bound Codex id has no
   * rollout. Other resume failures keep the binding for diagnosis/retry. */
  private invalidateMissingCodexResume(
    sessionId: string | null,
    error: unknown,
    onInvalidated?: (sessionId: string) => void,
  ): string | null {
    if (!sessionId || this.selectedProvider !== 'codex') return null
    const rpcError = findCodexRpcResponseError(error)
    if (
      !rpcError
      || !['thread/read', 'thread/resume', 'thread/fork'].includes(rpcError.method)
      || rpcError.serverCode !== -32600
      || rpcError.serverMessage !== `no rollout found for thread id ${sessionId}`
    ) return null
    const bound = feishu.getSessionResumeRef(this.sessionName, 'codex')
    if (!bound || bound.sessionId !== sessionId) return null
    try {
      feishu.clearSessionResumeChecked(this.sessionName, 'codex')
    } catch (clearError) {
      const failure = `已确认恢复点无 rollout，但作废失败: ${messageOf(clearError)}`
      logError('session: resume checkpoint invalidation failed', clearError)
      return failure
    }
    if (this.lastSessionRef?.provider === 'codex' && this.lastSessionRef.sessionId === sessionId) {
      this.lastSessionRef = null
      this.lastSessionId = null
    }
    onInvalidated?.(sessionId)
    const receipt = `已作废无 rollout 的恢复点 thread=${diagnosticIdLabel(sessionId)}`
    return receipt
  }

  private persistResumableSessionId(
    fatal = false,
    proc: AgentProcess | null = this.proc,
    notify = true,
  ): string | null {
    const pendingMaterialization = proc?.provider === 'claude'
      ? this.pendingConversationMaterialization
      : null
    const sessionId = proc?.sessionId
    if (!proc) return null
    // Codex thread/start returns an id before its rollout exists. Only
    // resume/fork init or the explicit conversation_materialized signal may
    // advance the durable resume binding.
    if (proc.provider === 'codex' && proc.isConversationResumable?.() !== true) return null
    if (!sessionId) {
      if (!pendingMaterialization) return null
      const error = new Error('Claude pending fork did not provide a materialized session id')
      logError('session: fork checkpoint missing', error)
      if (fatal) throw error
      return error.message
    }
    // A replacement may have materialized the pending fork under a new
    // account. Its confirmed id supersedes the original waiting owner's intent.
    if (proc.provider === 'codex') this.codexQuotaWaitLaunch = null
    const ref: ConversationRef = { provider: proc.provider, sessionId, cwd: this.workDir }
    if (
      pendingMaterialization
      && (
        sessionId === pendingMaterialization.launch.source.sessionId
        || (
          pendingMaterialization.previousSessionId !== null
          && sessionId === pendingMaterialization.previousSessionId
        )
      )
    ) {
      const error = new Error(`Claude fork did not materialize an independent session id (${sessionId})`)
      logError('session: fork checkpoint invalid', error)
      if (fatal) throw error
      return error.message
    }
    // Native history is account-shared; keep which subscription ran this
    // conversation so rs can show it and keep it when every account is out of quota.
    if (proc.provider === 'claude') {
      const accountId = processClaudeAccount(proc)
      if (accountId) recordClaudeSessionAccount(sessionId, accountId)
    }
    try {
      feishu.bindSessionResumeChecked(this.sessionName, ref)
    } catch (error) {
      const message = `会话恢复点持久化失败: ${messageOf(error)}`
      const firstReport = this.resumePersistenceError !== message
      this.resumePersistenceError = message
      if (proc.provider === this.selectedProvider) {
        this.lastSessionRef = ref
        this.lastSessionId = sessionId
      }
      logError('session: resume checkpoint persistence failed', error)
      if (fatal) throw error
      if (firstReport && notify) {
        void feishu.sendTextRaw(this.chatId, `⚠️ ${message}；当前进程可继续，但 daemon 重启前请先解决本机状态目录写入问题。`)
      }
      return message
    }
    this.opts.groupTpm?.remember(proc.provider, sessionId, this.procAttachedAt)
    if (proc.provider === this.selectedProvider) {
      this.lastSessionRef = ref
      this.lastSessionId = sessionId
    }
    const anchorError = proc.provider === 'codex'
      ? this.flushPendingCodexTurnAnchors(proc)
      : null
    if (anchorError) {
      const firstReport = this.resumePersistenceError !== anchorError
      this.resumePersistenceError = anchorError
      if (fatal) throw new Error(anchorError)
      if (firstReport && notify) void feishu.sendTextRaw(this.chatId, `⚠️ ${anchorError}`)
      return anchorError
    }
    this.resumePersistenceError = null
    return null
  }

  /** The first Claude result proves the prepared fork has materialized and
   * completed its first turn. Until then the durable marker lets process exit
   * or daemon restart resume the new id (if init arrived) or retry the fork. */
  private consumePendingConversationMaterialization(): string | null {
    const pending = this.pendingConversationMaterialization
    if (!pending) return null
    const ref = this.lastSessionRef
    if (
      ref?.provider !== 'claude'
      || ref.cwd !== this.workDir
      || ref.sessionId === pending.launch.source.sessionId
      || ref.sessionId === pending.previousSessionId
    ) {
      const message = 'Claude 待生成分支没有可验证的新会话恢复点，保留 pending marker'
      logDiagnostic('session: fork checkpoint unavailable')
      return message
    }
    try {
      feishu.setPendingConversationLaunchChecked(this.sessionName, null)
      this.pendingConversationMaterialization = null
      return null
    } catch (error) {
      const message = `Claude 待生成分支标记清除失败: ${messageOf(error)}`
      logError('session: fork marker cleanup failed', error)
      return message
    }
  }

  // ── 原生子 Agent / 后台任务 → 主卡底部 ───────────────────────

  /** 当前双池快照 —— 喂给纯函数累积器的入参。 */
  private bgStore(): cards.BgStore {
    const active = this.unboundAgentStarts.size
      ? [...this.backgroundTasks, ...this.unboundAgentStarts.values()] : this.backgroundTasks
    return { active, pending: this.pendingBgTasks }
  }

  /** 把 BgStore 双池结果写回 backgroundTasks(active)+ pendingBgTasks。
   *  bg_task_* 事件与子 agent tool_use/tool_result 累积的统一落点。 */
  private applyBgStore(next: cards.BgStore): void {
    this.backgroundTasks = this.unboundAgentStarts.size ? next.active.filter(task => {
      if (!this.unboundAgentStarts.has(task.id)) return true
      this.unboundAgentStarts.set(task.id, task)
      return false
    }) : next.active
    this.pendingBgTasks = next.pending
  }

  /** 主线程推进(新的主线程 tool_use / assistant 段定稿):pending 观察池里还没结算
   *  的 task 都没在阻塞主线程 —— 判为后台,提升到 active 入卡。治 run_in_background
   *  的 Bash 不发 is_backgrounded、永远卡 pending 不渲染。 */
  private onMainThreadAdvance(): void {
    if (this.pendingBgTasks.length === 0) return
    this.applyBgStore(cards.promotePendingOnAdvance(this.bgStore()))
    this.onBackgroundTaskChanged()
  }

  /** parentToolUseId 是否归属某个已知后台 task(active 入卡池或 pending 观察池)。
   *  子 agent 前台跑时在 pending,提升后在 active,两池都要认才能持续累积 steps。 */
  private bgTaskOwns(parentToolUseId: string): boolean {
    return this.unboundAgentStarts.has(parentToolUseId)
      || this.backgroundTasks.some(t => ownsBgTool(t, parentToolUseId))
      || this.pendingBgTasks.some(t => ownsBgTool(t, parentToolUseId))
  }

  private unboundAgentSlots(): cards.BgTaskEntry[] {
    return this.backgroundTasks.filter(task => task.type === 'subagent' &&
      task.id === task.toolUseId && !cards.isBgTerminal(task))
  }

  /** Only an exact SDK pair (or a single unambiguous legacy pair) can
   * combine a launch with an existing task. Preserve its button and any
   * progress that came between task_started and the receipt. */
  private bindAgentSlot(toolId: string, taskId: string, backgrounded = false): boolean {
    const slot = this.backgroundTasks.find(task => task.type === 'subagent'
      && task.toolUseId === toolId && task.id === toolId && !cards.isBgTerminal(task))
    if (!slot) return false
    const native = this.unboundAgentStarts.get(taskId) ?? this.backgroundTasks.find(task => task.id === taskId)
    if (native && (native.type !== 'subagent' || native.toolUseId && native.toolUseId !== toolId)) return false
    if (native && native !== slot && !this.unboundAgentStarts.delete(taskId)) {
      this.backgroundPanel.mergeLaunchRows(toolId, taskId)
    }
    const tool = this.nativeAgentTools.get(toolId)
    if (tool) {
      tool.confirmed = true
      if (native?.model && native !== slot) tool.modelObserved = true
    }
    const bound = native && native !== slot ? bindBgAgentLaunch(slot, native) : { ...slot, id: taskId }
    if (backgrounded) {
      bound.isBackgrounded = true
      bound.explicitForeground = undefined
    }
    this.backgroundTasks = this.backgroundTasks.map(task => task === slot ? bound : task)
      .filter(task => task !== native)
    return true
  }

  private rememberBackgroundInput(id: string, input: BackgroundInput): void {
    this.backgroundInputs.delete(id)
    this.backgroundInputs.set(id, input)
    if (this.backgroundInputs.size > BACKGROUND_TOOL_LIMIT) {
      this.backgroundInputs.delete(this.backgroundInputs.keys().next().value!)
    }
    const task = this.backgroundTasks.find(t => t.toolUseId === id)
      ?? this.pendingBgTasks.find(t => t.toolUseId === id)
    if (task) this.attachBackgroundInput(task, input)
  }

  private attachBackgroundInput(task: cards.BgTaskEntry, input: BackgroundInput): void {
    const { command, prompt, requestedEffort, monitor } = input
    const backgrounded = input.mainCommand && input.taskId === task.id
    this.applyBgStore(cards.applyBgTaskUpdated(this.bgStore(), {
      task_id: task.id, patch: {
        command, prompt: task.prompt ?? prompt, requestedEffort,
        ...(backgrounded || monitor ? { is_backgrounded: true } : {}),
        ...(monitor ? { monitor: true } : {}),
      },
    }))
    this.onBackgroundTaskChanged()
  }

  /** A successful shell receipt with a backgroundTaskId confirms a background
   * launch even if task_started or the foreground-to-background patch was lost. */
  private bindBackgroundCommand(toolId: string, taskId: string, input: BackgroundInput): void {
    if (!taskId.trim() || (!input.command && !input.monitor)) return
    const task = this.backgroundTasks.find(t => t.id === taskId)
      ?? this.pendingBgTasks.find(t => t.id === taskId)
    if (task && task.type !== 'shell' && task.type !== 'monitor') return
    if (task?.toolUseId && task.toolUseId !== toolId) return
    const conflicts = (t: cards.BgTaskEntry) => t.toolUseId === toolId && t.id !== taskId
    if (this.backgroundTasks.some(conflicts) || this.pendingBgTasks.some(conflicts)) return
    input.taskId = taskId
    if (task) {
      this.attachBackgroundInput(task, input)
    } else if (input.mainCommand) {
      // Subagents' own commands can be intentionally absent from the main
      // panel. Only reconstruct launches made directly by this conversation.
      const { description, startedAt, settled } = input.mainCommand
      const started = cards.applyBgTaskStarted(this.bgStore(), {
        task_id: taskId, tool_use_id: toolId, task_type: input.monitor ? 'monitor' : 'local_bash',
        is_backgrounded: true, command: input.command,
        description: description || shellCommandPresentation(input.command).description
          || (input.monitor ? '监控' : '后台命令'),
      }, startedAt)
      this.applyBgStore(settled?.event.task_id === taskId
        ? cards.applyBgTaskSettled(started, settled.event, settled.at) : started)
      this.onBackgroundTaskChanged()
    }
  }

  hasPendingAgentTool(): boolean {
    return this.nativeAgentTools.size > 0
  }

  private onBackgroundTaskChanged(report?: TaskReport): void {
    // 详情始终从最新事件取。最近动作、进度等不影响摘要，无需重画折叠面板。
    if (this.backgroundPanel.observe(this.backgroundTasks, this.currentTurn, report)) this.paintBackground()
  }

  private stopBackgroundRefresh(): void {
    if (this.backgroundRefreshTimer) clearTimeout(this.backgroundRefreshTimer)
    this.backgroundRefreshTimer = null
  }

  private paintBackground(turn = this.currentTurn, clockOnly = false): void {
    this.stopBackgroundRefresh()
    const cardId = turn?.cardId
    void this.refreshBackgroundCardFull(turn, clockOnly).then(landed => {
      if (!landed || !turn || this.currentTurn !== turn || turn.cardId !== cardId || this.backgroundRefreshTimer
        || !this.hasActiveBackgroundWork()) return
      this.backgroundRefreshTimer = setTimeout(() => {
        this.backgroundRefreshTimer = null
        this.paintBackground(turn, true)
      }, 30_000)
      this.backgroundRefreshTimer.unref?.()
    }).catch(error => this.reportBackgroundWriteFailure(error))
  }

  /** Only a button owned by this session can select a task. */
  showBackgroundTaskDetail(detailId: string): Promise<void> {
    return this.backgroundPanel.showDetail(detailId, this.chatId)
  }

  refreshBackgroundTaskDetail(detailId: string, messageId: string): Promise<void> {
    return this.backgroundPanel.refreshDetail(detailId, messageId)
  }

  hasActiveBackgroundWork(): boolean {
    return this.backgroundTasks.some(task => !cards.isBgTerminal(task))
  }

  /** 有真正后台化的工作（is_backgrounded 提升，或 workflow 这类天生后台）在跑：stop 只打断当前回合，它们会照常跑完。 */
  hasBackgroundedWork(): boolean {
    return this.backgroundTasks.some(task => cards.isAwaitedBgTask(task) && task.isBackgrounded === true)
  }

  async resolveNotificationRecipient(userOpenId = '', fallbackOpenId = this.lastUserOpenId): Promise<string> {
    return userOpenId || fallbackOpenId || this.lastUserOpenId || await this.lastMessageSender()
  }

  /** Who the phone push belongs to when this process never saw the request:
   * a daemon restart clears the sender from memory, while the host-started
   * continuation turn still finishes work somebody asked for. Reading the
   * real chat tail back is exact and keeps person identity out of state.
   * Failures are logged and leave the recipient unknown — never guessed. */
  private async lastMessageSender(): Promise<string> {
    try {
      return await feishu.lastUserMessageSender(this.chatId) ?? ''
    } catch (error) {
      logError('session: last message sender lookup failed', error)
      return ''
    }
  }

  /** 模型在一条消息里写了 `[[notice: 文字]]`：写在最后的由这一轮收尾时推送，中途的过 `AGENT_NOTICE_CLOSE_GRACE_MS`
   * 就推，每条消息各推一次。何时通知完全由模型判断，常规结束不自动推送。 */
  private queueAgentNotice(turn: TurnState, text: string): void {
    this.pushAgentNotice(turn) // 上一条还没推，后面又写了新的：上一条是中途的消息。
    turn.agentNotice = text
    if (this.currentTurn !== turn) return // 已经在收尾，由它推送。
    turn.agentNoticeTimer = setTimeout(() => this.pushAgentNotice(turn), AGENT_NOTICE_CLOSE_GRACE_MS)
    turn.agentNoticeTimer.unref?.()
  }

  /** 收尾之前的推送，一条发完再发下一条。加急接口不带文字，手机显示的是卡片摘要，所以先写摘要再加急。 */
  private pushAgentNotice(turn: TurnState): void {
    const text = turn.agentNotice
    if (turn.agentNoticeTimer) clearTimeout(turn.agentNoticeTimer)
    turn.agentNotice = undefined
    // 提问、审批自己会推送，也占着卡片摘要。
    const waitingForUser = (): boolean => this.pendingAsks.size > 0 || this.pendingPermissions.size > 0
    if (!text || waitingForUser()) return
    const previous = turn.agentNoticePush
    const push = (async () => {
      await previous
      while (turn.rotating && turn.assistantHold) await turn.rotating // 等新卡接手
      const { cardId, messageId } = turn
      cardkit.cancelSummary(cardId)
      await cardkit.patchSettings(cardId, { config: { summary: { content: cards.urgentPreview(this.sessionName, text) } } })
      const recipient = await this.resolveNotificationRecipient(turn.userOpenId)
      if (waitingForUser()) return
      if (recipient) await feishu.urgentApp(messageId, [...new Set([recipient, ...turn.steeredBy ?? []])],
        () => !this.stoppingProc && !this.blockedProc, { notice: 'agent', provider: turn.provider, trigger: turn.trigger })
    })().catch(error => logError('session: agent notice failed', error)).finally(() => {
      if (turn.agentNoticePush === push) turn.agentNoticePush = undefined
    })
    turn.agentNoticePush = push
  }

  private refreshBackgroundCardFull(turn = this.currentTurn, clockOnly = false): Promise<boolean> {
    const operation = this.backgroundPanel.render(turn, clockOnly)
    const guarded = operation.then(landed => {
      if (landed) this.backgroundWriteErrors.clear()
      return landed
    }).finally(() => {
      if (this.backgroundSync === guarded) this.backgroundSync = null
    })
    this.backgroundSync = guarded
    return guarded
  }

  private async reportBackgroundWriteFailure(error: unknown): Promise<void> {
    const messages = backgroundFailureNotices(error)
    logDiagnostic('session: task panel update failed')
    const notices = messages.filter(message => {
      // A new request id does not mean a new fault. Keep each original error
      // in the log, and show each cause once until the panel sync recovers.
      const key = message.replace(/\s+log_id=\S+/gi, '').replace(/\s+/g, ' ').trim()
      if (this.backgroundWriteErrors.has(key)) return false
      this.backgroundWriteErrors.add(key)
      return true
    })
    if (!notices.length) return
    await feishu.sendTextRaw(this.chatId, `⚠️ 运行任务面板更新失败：${notices.join('; ')}`)
  }

  /** `chatGone`：群已不存在，不等在途写入、不再刷新，只清本地状态。 */
  private async resetBackgroundTasks(chatGone = false): Promise<void> {
    this.stopBackgroundRefresh()
    const now = Date.now()
    this.backgroundTasks = this.backgroundTasks.map(task => cards.isBgTerminal(task)
      ? task : { ...task, status: 'killed', endTime: task.endTime ?? now })
    this.pendingBgTasks = []
    // A previous write may have failed, but terminal cleanup still attempts its
    // own authoritative snapshot and propagates any final failure to stop().
    if (this.backgroundSync && !chatGone) {
      try { await this.backgroundSync }
      catch { /* The terminal refresh below retries the failed presentation. */ }
    }
    // 旧写入完成时按当时的状态决定是否释放卡片。等它结束再把剩余任务标为已终止，
    // 避免它在最后一次面板更新前误以为所有任务都已经收尾。
    if (!chatGone) {
      this.backgroundPanel.observe(this.backgroundTasks, this.currentTurn)
      await this.refreshBackgroundCardFull()
    }
    this.stopBackgroundRefresh()
    if (chatGone) this.backgroundPanel.dispose()
    else this.backgroundPanel.reset()
    this.backgroundTasks = []
    this.nativeAgentTools.clear()
    this.backgroundInputs.clear()
    this.unboundAgentStarts.clear()
  }

  /** Claude SDK Cron prompts are injected outside Lodestar's sendUserText
   * path, so they have neither a pending input claim nor a daemon-opened card.
   * Claim the turn as soon as the SDK exposes its meta user message; this puts
   * the open guard in place before assistant/tool events begin. */
  private startScheduledTurnCard(
    p: AgentProcess,
    epoch: number,
    text: string,
    _promptId: string | null,
    trigger: 'scheduled_wakeup' | 'bg_task_resume' = 'scheduled_wakeup',
    backendTurnRunning = false,
  ): void {
    if (this.proc !== p || this.procEpoch !== epoch || !p.isAlive()) return
    // If another visible owner already exists, the SDK has folded this prompt
    // into that turn and its output will render there. Never create a second
    // card over a live/opening user or background turn.
    if (
      this.currentTurn ||
      this.openingTurn ||
      this.pendingUserMessageCount > 0 ||
      (this.bgResumePending && !backendTurnRunning)
    ) return

    let openOwner: TurnOpenOwner
    try {
      openOwner = this.beginTurnOpen(p, epoch, true)
    } catch (error) {
      logError('session: scheduled turn-open ownership conflict', error)
      return
    }
    const preview = text.replace(/\s+/g, ' ').trim()
    if (preview) {
      this.lastTurnUserPreview = `${trigger === 'bg_task_resume' ? '🔁' : '⏰'} ${preview.slice(0, 78)}`
    }

    void (async () => {
      try {
        // A backend-started turn has no sender of its own. It still finishes
        // work the last user asked for, so that user is its phone-push target.
        const opened = await this.openTurnCard(openOwner, this.lastUserOpenId, trigger)
        if (this.proc !== p || this.procEpoch !== epoch) {
          openOwner.bufferedEvents = undefined
          if (opened && this.currentTurn === opened) {
            await this.closeTurnCard(`⚠️ ${this.backendLabel(p.provider)} 已退出`, {
              forcePush: !p.isAlive() && this.stoppingProc !== p && this.blockedProc !== p && this.proc === null,
            })
          }
          return
        }
        if (openOwner.userStopped) {
          openOwner.bufferedEvents = undefined
          // 卡片还没落地时用户已 stop：后端这一轮已中断（result 按打断丢弃），卡片落地就以「🛑 打断」收尾。
          if (opened && this.currentTurn === opened) await this.closeTurnCard('🛑 打断', { unsubmitted: true, filesInBackground: true })
          return
        }
        if (!opened || this.currentTurn !== opened) {
          if (!this.ownsTurnOpen(openOwner)) {
            openOwner.bufferedEvents = undefined
            return
          }
          // The scheduled turn is already executing inside the SDK. Preserve
          // its report via the same cardless buffer used by background resume
          // turns; result/exit will send an explicit raw-text fallback.
          this.bgResumeCardless = true
          // 开卡失败：攒下的正文进孤儿缓冲（随 result 纯文本兜底），没有卡可写的工具事件照常无处显示。
          this.replayOpenWindowEvents(openOwner)
          if (openOwner.sawResult) {
            openOwner.sawResult = false
            logDiagnostic('session: scheduled open failed after result')
            const report = await this.flushOrphanAssistantToChat('scheduled open failed, result already arrived')
            // 这一轮已经结束，没有续窗。
            this.bgResumeCardless = false
            await this.notifyCardlessTurnClose(openOwner.terminalSuffix, openOwner.terminalForcePush, report)
          } else {
            this.scanOrphanOutboundMarkers()
            logDiagnostic('session: scheduled open failed')
          }
        } else if (openOwner.sawResult) {
          openOwner.sawResult = false
          await this.closeTurnCard(openOwner.terminalSuffix, {
            forcePush: openOwner.terminalForcePush,
            hasFreshResult: true,
          })
          this.status = 'idle'
        } else {
          this.status = 'working'
        }
      } finally {
        this.releaseTurnOpen(openOwner)
      }
    })().catch(error => {
      logError('session: scheduled turn-open handler failed', error)
    })
  }

  private wireProc(p: AgentProcess, wiredEpoch?: number): void {
    // Tests and a few package-internal probes historically call wireProc
    // directly. Treat that form as an explicit attach; production uses
    // attachProc() and passes the already-incremented generation.
    if (wiredEpoch === undefined) {
      this.invalidateTurnOpen()
    }
    const epoch = wiredEpoch ?? ++this.procEpoch
    if (wiredEpoch === undefined && this.proc !== p) this.proc = p
    const isCurrent = (): boolean => this.proc === p && this.procEpoch === epoch
    // Claude 的 tool_use 和 task_started 只差几毫秒。若整个 tool_use 等到开卡后再回放，
    // 临时工具 ID 会覆盖 SDK 已经回填的任务 ID，之后的 task_notification 永远结算不了它。
    const renderOnCard = (write: () => void): void => {
      const pending = this.openingTurnOwner?.claudeOpen
      if (pending?.bufferWrites) pending.events.push(write)
      else write()
    }
    const on = <K extends keyof AgentProcessEventMap>(
      event: K,
      handler: (payload: AgentProcessEventMap[K], snapshot: { result: CodexResultMeta; totalUsage: CodexUsage | null }) => void,
    ): void => {
      p.on(event, (payload: AgentProcessEventMap[K]) => {
        const generation = this.steeringGeneration
        const snapshot = { result: { ...p.lastResult }, totalUsage: p.lastTotalUsage ? { ...p.lastTotalUsage } : null }
        // 安全拦截提醒是独立卡、与正文顺序无关：不进追加换卡的缓冲，也不因 stop 换代而丢弃——
        // 原生此时已经换到降级模型，丢掉提醒就又回到“悄悄降级”。
        const unbuffered = event === 'error' || event === 'model_refusal'
        const dispatch = (): void => {
          if (!isCurrent()) {
            return
          }
          if (generation !== this.steeringGeneration && event !== 'exit' && !unbuffered) return
          const boundary = this.steeringBoundary
          if (boundary && boundary.proc === p && boundary.epoch === epoch
            && !unbuffered && !(event === 'exit' && (this.stoppingProc === p || this.blockedProc === p))) {
            // A native reconnect can take minutes between two consecutive
            // inputs. Update the visible card without ending their batch.
            if (boundary.collecting && (event === 'user_input_consumed' || event === 'codex_request_retry')) {
              handler(payload, snapshot)
              return
            }
            boundary.events.push(dispatch)
            if (event === 'result') boundary.resultReceived = true
            // Native user items can span multiple stdio frames. Finish the
            // input run on actual Agent activity, never an elapsed debounce
            // interval, an RPC receipt, or a quota/usage notification.
            const mainThread = !payload || typeof payload !== 'object'
              || !('parentToolUseId' in payload) || !payload.parentToolUseId
            if (mainThread && (event === 'input_batch_end' || event === 'assistant_text' || event === 'assistant_block_stop'
              || event === 'tool_use' || event === 'tool_result' || event === 'can_use_tool'
              || event === 'hook_callback' || event === 'turn_retry' || event === 'codex_account_changed'
              || event === 'thinking_progress' || event === 'plan_delta' || event === 'turn_plan_updated'
              || event === 'context_compacted' || event === 'turn_started' || event === 'result' || event === 'exit')) {
              boundary.start()
            }
            return
          }
          if (event !== 'exit' && (this.stoppingProc === p || this.blockedProc === p)) {
            return
          }
          const opening = this.openingTurnOwner
          if (opening && opening.proc === p && opening.procEpoch === epoch) {
            if (opening.bufferedEvents && !this.currentTurn && OPEN_WINDOW_BUFFERED_EVENTS.has(event)) {
              opening.bufferedEvents.push(dispatch)
              return
            }
            const pending = opening.backendTurnStarted ? opening.claudeOpen : undefined
            if (pending && !opening.userStopped && !unbuffered && event !== 'exit'
              && (pending.resultReceived || event === 'result')) {
              if (!pending.resultReceived) logDiagnostic('session: Claude result waiting for card open')
              pending.resultReceived = true
              pending.events.push(dispatch)
              return
            }
          }
          if (
            this.unclaimedClaudeInit
            && p.provider === 'claude'
            && !this.currentTurn
            && !this.openingTurn
            && !this.bgResumeCardless
            && !this.manualContextCompactionPending
            && (
              event === 'thinking_progress' && !this.backgroundPanel.reportBatch
              || event === 'can_use_tool'
              || ((event === 'assistant_text' || event === 'tool_use')
                && !(payload as { parentToolUseId?: string | null } | undefined)?.parentToolUseId)
            )
          ) {
            this.unclaimedClaudeInit = false
            // 后端这一轮已在跑（init 已到）：init 之后才结算的后台任务置上的 bgResumePending 属于之后的轮次，
            // 不能拦住本轮开卡，否则本轮整轮输出无卡可写。
            this.startScheduledTurnCard(p, epoch, '', null, 'bg_task_resume', true)
          }
          handler(payload, snapshot)
        }
        dispatch()
      })
    }

    on('error', err => {
      logError('session: process error', err)
    })
    on('init', () => {
      if (p.provider === 'codex' && p.quotaWaitPromise) {
        this.daemonRestoreRequired = false
        if (this.status === 'starting') this.status = this.currentTurn ? 'working' : 'idle'
        this.opts.onLifecycleChange?.()
      }
      if (p.provider === 'codex' && p.launchKind === 'fresh') {
        this.clearResumeBindingForFreshCodex(p)
      } else {
        this.persistResumableSessionId(true)
      }
      this.initCount++

      // Boot init (initCount === 1) is claimed by `onUserMessage`'s
      // eager-open path — if a user message landed before the init
      // arrived, it sits in `pendingUserMessageCount` and we drain it
      // below; otherwise the init opens nothing. Subsequent inits
      // (initCount >= 2) can mark the start of an SDK-initiated turn
      // when the SDK is draining the type-ahead queue we fed it via
      // `sendUserText` (isUserBatch).
      //
      // SDK-driven rotation puts the boundary HERE: the previous
      // turn's `result` already closed the in-flight card with
      // `📨 转交新卡` (because pendingUserMessageCount > 0). Now we
      // open a fresh card whose top panel shows the queued messages.
      // currentTurn should be null at this point (result null'd it);
      // the openingTurn guard catches the eager-open vs init race.
      // Eager/cold/drain paths open their card before sendUserText. Their init
      // therefore arrives with currentTurn/openingTurn already set; consume
      // the SDK-input claim here, but leave pending reactions alone because
      // those belong to later daemon-buffered messages, not this open turn.
      if (this.currentTurn || this.openingTurn) {
        if (this.pendingUserMessageCount > 0) {
          this.pendingUserMessageCount = 0
        }
        this.steerPendingInputs()
        return
      }
      const isUserBatch = this.pendingUserMessageCount > 0
      if (!isUserBatch && p.provider === 'claude' && !this.manualContextCompactionPending && !this.bgResumeCardless) {
        this.backgroundPanel.beginClaudeResume()
      }
      // SDK 自发恢复轮:后台任务结算通知唤醒 SDK 合并结果,init 没有伴随
      // 用户消息。必须照样开卡,否则这一轮的全部正文会被 appendAssistant
      // 静默丢弃(2026-07-04 etmmo 终报告事故)。bgResumePending 只在
      // bg_task_settled 落在无活跃 turn 时置位,保证 probe/模型切换等
      // 无关的空 init 不受影响。
      const bgResume = !isUserBatch && this.bgResumePending
      // Claude can dequeue several reports as separate init/result pairs
      // and answer all of them together. Reserve no card number until the
      // main thread actually speaks, calls a tool, or asks for permission.
      if (bgResume && p.provider === 'claude' && !this.manualContextCompactionPending && !this.bgResumeCardless
        && this.backgroundPanel.deferReportBatch(bgResume)) {
        this.bgResumePending = false
        this.unclaimedClaudeInit = true
        return
      }
      if (!isUserBatch && !bgResume) {
        if (p.provider === 'claude' && !this.manualContextCompactionPending && !this.bgResumeCardless) {
          this.unclaimedClaudeInit = true
        }
        return
      }
      const userOpenId = this.lastUserOpenId
      let openOwner: TurnOpenOwner
      try {
        openOwner = this.beginTurnOpen(p, epoch, true)
      } catch (error) {
        // Preserve pendingCount/bgResumePending/reactions so a later boundary
        // can still claim this turn. An invariant violation is visible in logs
        // but must not escape EventEmitter and tear down the whole SDK process.
        logError('session: init turn-open ownership conflict', error)
        return
      }
      this.bgResumePending = false
      if (isUserBatch) {
        this.pendingUserMessageCount = 0
        // Inherit the queued reaction_ids — this turn is collectively
        // responsible for releasing their OneSecond reactions when it
        // closes (via deleteReaction in closeTurnCard).
        this.currentBatchReactionIds = this.pendingReactionIds
        this.pendingReactionIds = new Map()
      }
      const claimedReactionMsgIds = isUserBatch ? [...this.currentBatchReactionIds.keys()] : []
      const releaseClaimedReactions = (): void => {
        for (const msgId of claimedReactionMsgIds) {
          const rid = this.currentBatchReactionIds.get(msgId)
          this.currentBatchReactionIds.delete(msgId)
          if (rid) void feishu.deleteReaction(msgId, rid)
        }
      }
      void (async () => {
        try {
          const opened = await this.openTurnCard(openOwner, userOpenId, isUserBatch ? 'user_message' : 'bg_task_resume',
            { backgroundResume: bgResume || undefined })
          if (!isCurrent()) {
            if (opened && this.currentTurn === opened) {
              await this.closeTurnCard(`⚠️ ${this.backendLabel(p.provider)} 已退出`, {
                forcePush: !p.isAlive() && this.stoppingProc !== p && this.blockedProc !== p && this.proc === null,
              })
            }
            releaseClaimedReactions()
            return
          }
          if (openOwner.userStopped) {
            // 卡片还没落地时用户已 stop：后端这一轮已中断（result 按打断丢弃），等待表情已由 stop
            // 撤掉，卡片落地就以「🛑 打断」收尾。
            if (opened && this.currentTurn === opened) await this.closeTurnCard('🛑 打断', { unsubmitted: true, filesInBackground: true })
            return
          }
          if (!opened || this.currentTurn !== opened) {
            // A newer open on the same process can supersede this owner while
            // Feishu is resolving message_id -> card_id. Never interrupt or
            // close the newer turn from the obsolete continuation.
            if (!this.ownsTurnOpen(openOwner)) {
              releaseClaimedReactions()
              return
            }
            // Claude 已经给出结果时不能再打断，释放开卡后按无卡结果处理。
            if (isUserBatch && !openOwner.claudeOpen?.resultReceived) {
              if (openOwner.sawResult && openOwner.terminalSuffix) {
                await this.notifyCardlessTurnClose(openOwner.terminalSuffix, openOwner.terminalForcePush, null, userOpenId)
              }
              // SDK already started this turn (its `init` is what got us
              // here) but we have no card to render into. Interrupt so
              // assistant/tool events aren't silently dropped while the
              // model burns tokens. Release the reactions this batch
              // inherited (init handler moved them above) — otherwise
              // they stay ⏳ forever on the user's chat messages.
              logDiagnostic('session: init-path openTurnCard failed')
              this.proc?.sendInterrupt()
              releaseClaimedReactions()
            } else {
              // 恢复轮开卡失败不打断 —— 打断会把正在合并的后台结果整轮
              // 作废。cardless 续窗:此后正文继续进孤儿缓冲。若 result 已在
              // 开卡窗口内到达(不会再有第二次),这里立即兜底,否则由
              // result 处理器 flush。
              this.bgResumeCardless = true
              if (openOwner.sawResult) {
                openOwner.sawResult = false
                logDiagnostic('session: bg-resume openTurnCard failed, result already arrived')
                const report = await this.flushOrphanAssistantToChat('bg-resume open failed, result already arrived')
                // 这一轮已经结束，没有续窗。
                this.bgResumeCardless = false
                await this.notifyCardlessTurnClose(openOwner.terminalSuffix, openOwner.terminalForcePush, report, userOpenId)
              } else {
                this.scanOrphanOutboundMarkers()
                logDiagnostic('session: bg-resume openTurnCard failed')
              }
            }
          } else if (openOwner.sawResult) {
            // 卡片开成了,但这一轮的 result 已在开卡 await 窗口内到达 ——
            // result 处理器当时 currentTurn 还是 null,closeTurnCard 空转了。
            // 这里补一次收尾,否则卡片 footer 永远计时、session 卡在 working。
            openOwner.sawResult = false
            await this.closeTurnCard(openOwner.terminalSuffix, {
              forcePush: openOwner.terminalForcePush,
              hasFreshResult: true,
            })
            this.status = 'idle'
          } else {
            this.status = 'working'
          }
        } finally {
          this.releaseTurnOpen(openOwner)
        }
      })().catch(e => {
        logError('session: init turn-open handler failed', e)
      })
    })
    on('scheduled_turn_input', ({ text, promptId, trigger }) => {
      if (p.provider !== 'claude' && p.provider !== 'dsh' && p.provider !== 'agy') return
      this.unclaimedClaudeInit = false
      this.startScheduledTurnCard(p, epoch, text, promptId, trigger ?? 'scheduled_wakeup')
    })
    on('conversation_materialized', ({ session_id: sessionId }) => {
      if (p.provider !== 'codex') return
      if (p.sessionId !== sessionId) {
        return
      }
      this.persistResumableSessionId()
    })
    on('conversation_materialization_failed', ({ session_id: sessionId, error }) => {
      if (p.provider !== 'codex' || p.sessionId !== sessionId) return
      const message = `Codex 会话落盘确认失败，未写恢复点: ${messageOf(error)}`
      const firstReport = this.resumePersistenceError !== message
      this.resumePersistenceError = message
      logError('session: checkpoint confirmation failed', error)
      if (firstReport) void feishu.sendTextRaw(this.chatId, `⚠️ ${message}`)
    })
    on('codex_request_retry', () => {
      if (p.provider === 'codex' && this.currentTurn) this.startThinkingFooter(this.currentTurn)
    })
    on('turn_retry', retry => {
      if (this.currentTurn) {
        this.startThinkingFooter(this.currentTurn)
        this.notifyQuotaWaitIfNeeded(this.currentTurn, retry)
      }
    })
    on('codex_account_changed', ({ previousAccountId }) => {
      this.pendingAsks.clear()
      this.pendingPermissions.clear()
      // The replacement process resumes the thread without replaying its token totals. An interrupted task keeps the
      // baseline it already has (its continuation is a `retry`); a new turn on that process must not count from zero.
      if (previousAccountId !== null) this.usageTotalsSeedUnknown = true
      // Unused-account diagnostics remain available in explicit account inspection.
      // A cold start that waited for quota opened its 🚀 header at 选号中 and already tried its own redraw;
      // name the account it finally got. Without a wait, startColdUserTurn redraws after sending the input.
      if (previousAccountId === null && p.turnRetry?.reason === 'quota' && this.currentTurn) {
        void this.refreshTurnInputAccount(this.currentTurn, p)
          .catch(error => logError('session: startup account header refresh failed', error))
      }
    })
    on('turn_started', ({ retry }, snapshot) => {
      // Codex app-server emits init only at process startup, not for every
      // turn. turn_started is its authoritative claim for an input that was
      // already given an eager-opened card. Claude normally consumed it in
      // init above; this is an idempotent second boundary.
      if ((this.currentTurn || this.openingTurn) && this.pendingUserMessageCount > 0) {
        this.pendingUserMessageCount = 0
      }
      this.persistResumableSessionId()
      this.steerPendingInputs()
      // A turn that really started ends the quota/retry wait its footer may still show (a cold start
      // that waited for quota); otherwise the wait label lingers until the first output.
      if (!retry && this.currentTurn?.footerStatusLabel?.startsWith('⏳')) this.startThinkingFooter(this.currentTurn)
      if (retry) {
        if (this.currentTurn) this.startThinkingFooter(this.currentTurn)
        // Retries belong to the same visible task. Keep its original usage
        // baseline so work preceding the transient error is still counted.
        return
      }
      const total = snapshot.totalUsage
      if (this.usageTotalsSeedUnknown && !total) {
        this.currentTurnUsageBaseline = null
        this.currentTurnUsageBaselineKnown = false
        return
      }
      this.currentTurnUsageBaseline = total ? { ...total } : null
      this.currentTurnUsageBaselineKnown = true
    })
    on('turn_input_error', ({ error, inputId }) => {
      logError('session: native input processing failed', error)
      // 后端明确拒绝的追加（带 inputId）：它没有送达，结清这条追加并撤掉等待表情，本轮结束时不再报「缺少确认」。
      const rejected = inputId ? this.submittedSteering.get(inputId) : undefined
      if (inputId && rejected && rejected.proc === p) {
        this.submittedSteering.delete(inputId)
        this.releaseSteeringReactions(rejected)
        void feishu.sendTextRaw(this.chatId, `⚠️ ${this.backendLabel(p.provider)} 追加消息未送达，未自动重发：${error}`)
        return
      }
      void feishu.sendTextRaw(this.chatId, `⚠️ ${this.backendLabel(p.provider)} 输入处理错误：${error}`)
    })
    // 原生退出前才报告，这时进程多半正在停止，`on` 会按停止中丢弃，所以直接监听。
    p.on('session_writes_lost', ({ errorCode }) => this.announceWritesLost(errorCode))
    on('model_refusal', notice => {
      void this.announceModelRefusal(notice).catch(error => {
        logError('session: model refusal notice failed', error)
      })
    })
    on('model_rerouted', notice => {
      void this.announceModelReroute(p, notice).catch(error => {
        logError('session: model reroute notice failed', error)
      })
    })
    on('user_input_consumed', ({ inputId }) => this.onSteeringInputConsumed(p, epoch, inputId))
    on('input_batch_end', () => {})
    on('thinking_progress', () => {
      if (this.currentTurn?.quotaWaitNotified) this.currentTurn.quotaWaitNotified = false
    })
    on('sleep_started', ({ id, durationMs }) => {
      if (!this.currentTurn) return
      this.currentTurn.sleeping = { id, status: cards.sleepStatus(durationMs) }
      this.startThinkingFooter(this.currentTurn)
    })
    on('sleep_ended', ({ id }) => {
      if (this.currentTurn?.sleeping?.id !== id) return
      this.currentTurn.sleeping = undefined
      this.startThinkingFooter(this.currentTurn)
    })
    on('token_usage', ({ totalUsage }: TokenUsageUpdated) => {
      this.persistResumableSessionId()
      if (totalUsage) {
        this.usageTotalsSeedUnknown = false
        if (this.currentTurn?.quotaWaitNotified) this.currentTurn.quotaWaitNotified = false
      }
    })
    on('turn_plan_updated', (plan: TurnPlanUpdated) => {
      this.handleTurnPlanUpdated(plan)
    })
    on('plan_delta', (delta: PlanDelta) => {
      this.handlePlanDelta(delta)
    })
    on('context_compacted', (notice: ContextCompactedNotification) => {
      this.handleContextCompacted(notice)
    })
    // Native Codex owners publish quota-change signals to the shared live
    // reader. Rolling payloads never directly update the account snapshot.
    on('thread_goal_updated', (goal: ThreadGoal) => {
      this.handleThreadGoalUpdated(goal)
    })
    on('thread_goal_cleared', () => {
      this.handleThreadGoalCleared()
    })
    on('assistant_text', ({ text, parentToolUseId }: { text: string; parentToolUseId: string | null }) => {
      // 只在详情里展示子代理的公开回复，不经过主对话的文件和通知标签处理。
      if (parentToolUseId) {
        const task = this.unboundAgentStarts.get(parentToolUseId)
          ?? this.backgroundTasks.find(t => t.type === 'subagent' && ownsBgTool(t, parentToolUseId))
        if (task && text.trim() && !cards.isBgTerminal(task)) {
          this.applyBgStore(cards.applyBgTaskUpdated(this.bgStore(), { task_id: task.id, patch: { reply: text } }))
          this.onBackgroundTaskChanged()
        }
        return
      }
      if (this.currentTurn?.quotaWaitNotified) this.currentTurn.quotaWaitNotified = false
      renderOnCard(() => this.appendAssistant(text))
    })
    on('assistant_block_stop', ({ parentToolUseId }: { parentToolUseId: string | null }) => {
      if (parentToolUseId) return
      // 一段 content block 收尾(SSE content_block_stop)→ 把当前 assistant 段
      // 静态化成完整 markdown,然后 reset 段游标让下一段开新元素。这条 emit 在该段最后一个
      // text_delta 之后同步到达(codex-process 按 stdout 行序 emit),所以
      // appendAssistant 已把全量累进 currentAssistantText,这里定稿拿到的是完整段。
      renderOnCard(() => this.finalizeCurrentAssistantSegment())
      // 主线程定稿一段 assistant = 主 agent 在继续说话、没在等 pending task → 提升后台入卡。
      this.onMainThreadAdvance()
    })
    on('tool_use', ({ id, name, input, parentToolUseId }) => {
      if (!parentToolUseId) {
        if (this.currentTurn?.quotaWaitNotified) this.currentTurn.quotaWaitNotified = false
        renderOnCard(() => this.currentTurn?.outboundSeenPaths.clear())
      }
      const shownInput = input
      if (name === 'Bash' || name === 'PowerShell' || name === 'Monitor') {
        const monitor = p.provider === 'claude' && name === 'Monitor'
        const command = typeof input?.command === 'string' && input.command.trim() ? input.command : undefined
        if (monitor || command) this.rememberBackgroundInput(id, {
          command, monitor,
          mainCommand: p.provider === 'claude' && !parentToolUseId ? {
            startedAt: Date.now(),
            description: typeof input?.description === 'string' ? input.description.trim() : undefined,
          } : undefined,
        })
      } else if (parentToolUseId && p.provider === 'claude' && (name === 'Task' || name === 'Agent')) {
        // Nested launches are steps on their parent. Keep the child's own
        // assignment for its separate task_started, without a main placeholder.
        this.rememberBackgroundInput(id, {
          prompt: typeof input?.prompt === 'string' ? input.prompt : undefined,
          requestedEffort: requestedChildEffort(input),
        })
      }
      // 子 agent 内的工具调用(parentToolUseId 非空)不上主卡 —— 只累积进对应后台
      // task 的 steps[](点击详情可见)。与 codex 侧 isSubagentThread 分流同构:
      // 主卡只承载主 agent,子 agent 过程不把主卡面板数刷爆。parentToolUseId 无
      // 归属 task(如 canUseTool 合成的 AskUserQuestion)不在此列,仍走主卡。
      if (parentToolUseId && this.bgTaskOwns(parentToolUseId)) {
        this.applyBgStore(cards.applyBgToolUse(
          this.bgStore(),
          parentToolUseId, id, name, shownInput,
        ))
        this.onBackgroundTaskChanged()
        // 子 Agent 写的任务也在会话共用的原生任务列表里。
        sessionTools.rememberTaskCallOutsideCard(this, id, name, input)
        return
      }
      if (!parentToolUseId && (name === 'Task' || name === 'Agent'
        || p.provider === 'dsh' && (name === 'subagent' || name === 'subagent_fork'))) {
        renderOnCard(() => {
          const turn = this.currentTurn
          if (!turn) return
          this.startWorkingFooter(turn)
          this.finalizeCurrentAssistantSegment()
          turn.openBatchI = null
          turn.taskCreateI = null
          turn.taskUpdateI = null
        })
        this.onMainThreadAdvance()
        // A native start can already have bound this tool. Never replace an
        // SDK task id (or resurrect a completed run) with a placeholder.
        const bound = p.provider === 'claude'
          ? this.backgroundTasks.find(task => task.toolUseId === id && task.id !== id) : undefined
        this.nativeAgentTools.set(id, { confirmed: !!bound, modelObserved: !!bound?.model, input })
        // Codex exposes each child separately through collab lifecycle events.
        // Claude's native tool is itself the initial task until task_started
        // supplies its SDK id. Both paths keep launch details off the main card.
        if (p.provider !== 'claude') return
        const requestedEffort = requestedChildEffort(input)
        const model = input?.model === 'inherit' || input?.subagent_type === 'fork'
          ? this.currentTurn?.model ?? p.lastModel ?? undefined
          : typeof input?.model === 'string' ? input.model : undefined
        if (bound) {
          const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : ''
          if ((!bound.prompt && prompt) || (!bound.model && model) || bound.requestedEffort !== requestedEffort) {
            this.applyBgStore(cards.applyBgTaskUpdated(this.bgStore(), {
              task_id: bound.id, patch: { prompt: bound.prompt || prompt, model: bound.model || model, requestedEffort },
            }))
            this.onBackgroundTaskChanged()
          }
        } else {
          this.applyBgStore(cards.applyBgTaskStarted(this.bgStore(), {
            task_id: id, tool_use_id: id, task_type: 'subagent',
            description: shownInput?.description || shownInput?.name || '子 Agent',
            prompt: shownInput?.prompt, subagent_type: input?.subagent_type,
            model, requestedEffort,
            ...(input?.run_in_background === true ? { is_backgrounded: true } : {}),
          }))
          this.onBackgroundTaskChanged()
        }
        return
      }
      renderOnCard(() => sessionTools.addTool(this, id, name, input))
      // 主线程发起新 tool_use = 主 agent 没在等 pending 里的 task → 它们是后台,提升入卡。
      // 前台 task 的 settled 先于主线程下一个 tool_use 到达,pending 已空,不会误提。
      if (!parentToolUseId) this.onMainThreadAdvance()
    })
    on('tool_result', ({ tool_use_id, content, is_error, parentToolUseId, input, structured }: any) => {
      const shownContent = content
      // Some SDK starts omit tool_use_id. Only an explicit receipt can bind a
      // parallel command in that case, never the most recently seen shell.
      if (p.provider === 'claude') {
        const shell = this.backgroundInputs.get(tool_use_id)
        if (shell && (!parentToolUseId || !shell.mainCommand)) {
          if (!is_error && typeof structured?.backgroundTaskId === 'string') {
            this.bindBackgroundCommand(tool_use_id, structured.backgroundTaskId, shell)
          }
          shell.mainCommand = undefined
        }
      }
      // 子 agent 内的工具结果同 tool_use:只回填后台 task steps,不上主卡面板。
      if (parentToolUseId && this.bgTaskOwns(parentToolUseId)) {
        this.applyBgStore(cards.applyBgToolResult(
          this.bgStore(),
          parentToolUseId, tool_use_id, shownContent, is_error,
        ))
        this.onBackgroundTaskChanged()
        sessionTools.applyTaskResultOutsideCard(this, tool_use_id, content, is_error, structured)
        return
      }
      const nativeTool = !parentToolUseId && this.nativeAgentTools.get(tool_use_id)
      if (nativeTool) {
        const asynchronous = p.provider === 'claude' && structured?.status === 'async_launched'
        const completed = p.provider === 'claude' && structured?.status === 'completed'
        const id = (asynchronous || completed) && typeof structured.agentId === 'string' && structured.agentId.trim()
          ? structured.agentId : undefined
        if (p.provider === 'claude' && !is_error && !nativeTool.confirmed) {
          // Both receipt forms can supply the first exact native id.
          if (id) {
            if (this.bindAgentSlot(tool_use_id, id, asynchronous)) this.onBackgroundTaskChanged()
          } else if (this.unboundAgentStarts.size === 1 && this.unboundAgentSlots().length === 1) {
            if (this.bindAgentSlot(tool_use_id, this.unboundAgentStarts.keys().next().value!, asynchronous)) this.onBackgroundTaskChanged()
          }
        }
        this.nativeAgentTools.delete(tool_use_id)
        let task = this.backgroundTasks.find(entry => entry.toolUseId === tool_use_id)
        const matches = !id || id === task?.id
        let completedReply: string | undefined
        // The completed synchronous Agent receipt contains the actual text
        // and usage. An async launch receipt only describes the assignment.
        if (!is_error && p.provider === 'claude' && structured && task && matches) {
          const patch: BgTaskUpdatedEvent['patch'] = {}
          if (asynchronous && !cards.isBgTerminal(task) && !task.isBackgrounded) patch.is_backgrounded = true
          if (!nativeTool.modelObserved && typeof structured.resolvedModel === 'string') patch.model = structured.resolvedModel
          if (!task.prompt && typeof structured.prompt === 'string') patch.prompt = structured.prompt
          if (completed) {
            if (Array.isArray(structured.content)) completedReply = structured.content
              .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
              .map((block: any) => block.text).join('\n').trim()
            if (completedReply) patch.reply = completedReply
            const { totalTokens, totalToolUseCount, totalDurationMs } = structured
            if ([totalTokens, totalToolUseCount, totalDurationMs].every(n => Number.isSafeInteger(n) && n >= 0)) {
              patch.usage = { total_tokens: totalTokens, tool_uses: totalToolUseCount, duration_ms: totalDurationMs }
            }
          }
          if (Object.keys(patch).length) {
            this.applyBgStore(cards.applyBgTaskUpdated(this.bgStore(), { task_id: task.id, patch }))
            this.onBackgroundTaskChanged()
          }
        }
        // An explicit synchronous result can supersede a request to launch
        // in the background. An async_launched receipt never settles a task.
        const synchronous = p.provider === 'claude' && !asynchronous && !nativeTool.confirmed && nativeTool.input?.run_in_background !== true
        if (is_error || matches && (completed || synchronous)) {
          const output = typeof shownContent === 'string' ? shownContent : Array.isArray(shownContent)
            ? shownContent.map((block: any) => typeof block?.text === 'string' ? block.text : JSON.stringify(block)).join('\n')
            : JSON.stringify(shownContent) ?? 'MISS'
          if (!task) {
            this.applyBgStore(cards.applyBgTaskStarted(this.bgStore(), {
              task_id: tool_use_id, tool_use_id, task_type: 'subagent',
              description: nativeTool.input?.description || '子 Agent', prompt: nativeTool.input?.prompt,
            }))
            task = this.backgroundTasks.find(entry => entry.toolUseId === tool_use_id)!
          }
          if (is_error || !task.waiting && !cards.isBgTerminal(task)) {
            this.applyBgStore(cards.applyBgTaskSettled(this.bgStore(), {
              task_id: task.id, status: is_error ? 'failed' : 'completed', summary: completedReply || output,
            }))
            this.onBackgroundTaskChanged()
          }
        }
        renderOnCard(() => sessionTools.startThinkingIfNoToolsRunning(this))
        return
      }
      renderOnCard(() => sessionTools.completeTool(this, tool_use_id, content, is_error, input, structured))
    })
    on('can_use_tool', (req: CanUseToolRequest) => {
      renderOnCard(() => sessionPermission.renderPermission(this, req))
    })
    on('hook_callback', (req: HookCallbackRequest) => {
      // No hooks registered → fail-safe ack.
      this.proc?.sendHookResponse(req.request_id, {})
    })
    on('result', (result: any, snapshot) => {
      // Standalone cm has a dedicated watcher and status card. Its terminal
      // event is not a user reply, checkpoint, or cardless error notification.
      if (p.provider === 'codex' && result?.codexManualCompaction) return
      if (p.provider === 'claude' && this.currentTurn?.trigger === 'bg_task_resume') {
        this.backgroundPanel.confirmReportOrigin(this.currentTurn.cardId, result?.notificationRunId)
        if (typeof result?.senderTaskId === 'string' && result.senderTaskId) {
          this.backgroundPanel.markMessageSource(this.currentTurn.cardId, result.senderTaskId)
        }
      }
      if (this.unclaimedClaudeInit && this.backgroundPanel.reportBatch && (result?.is_error || this.userInterrupted)) {
        this.backgroundPanel.takeReports()
      }
      this.unclaimedClaudeInit = false
      this.releaseUnconsumedSteering(p)
      const resumePersistenceError = this.persistResumableSessionId()
      const pendingPersistenceError = resumePersistenceError
        ? null
        : this.consumePendingConversationMaterialization()
      const persistenceError = [resumePersistenceError, pendingPersistenceError].filter(Boolean).join('；') || null
      this.accumulateResultStats(snapshot)
      // result 抢在 openTurnCard 的 await 窗口内到达:标记给开卡 IIFE,
      // 它落地后据此立即收尾(否则卡片悬挂、session 卡在 working)。
      if (this.openingTurnOwner) this.openingTurnOwner.sawResult = true
      // User just hit `stop` — this result is the SDK closing the in-flight
      // turn after sendInterrupt landed. The card already shows `🛑 打断`
      // from the stop path, so skip the rest unconditionally. 被取消轮次的
      // post-interrupt 尾巴随之作废,不兜底推送。
      if (this.userInterrupted) {
        this.userInterrupted = false
        this.discardOrphanAssistant()
        this.bgResumePending = false
        // 打断后立即发来的消息可能已经开了新的一轮，那一轮还在跑。
        this.status = this.currentTurn ? 'working' : 'idle'
        return
      }
      this.settleForegroundTurnSubagents(p.provider, snapshot.result.is_error === true)
      // 仅后端显式给出本轮 clean checkpoint 时记锚点；失败/中断/畸形
      // result 不得复用上一轮 checkpoint。
      const checkpointError = result?.is_error !== true
        ? this.recordTurnAnchor(result?.checkpoint as ConversationCheckpoint | null | undefined)
        : null
      if (result?.is_error === true) this.lastTurnUserPreview = ''
      // 整轮无卡且不在开卡中(恢复轮开卡失败 / 首轮未发 init 即报错):孤儿正文纯文本兜底。
      // 开卡窗口内(openingTurn)不 flush —— 让 openTurnCard 把缓冲并入卡片,避免又推一遍。
      const noCard = !this.currentTurn && !this.openingTurn
      const wasCardless = noCard && this.bgResumeCardless
      const orphanFlush = noCard ? this.flushOrphanAssistantToChat('result with no turn card') : null
      // 无卡续写的这一轮到此结束：复位续窗。
      if (wasCardless) {
        this.bgResumeCardless = false
        sessionTools.finishTurnTaskList(this, p.provider)
      }
      const hasMidTurn = this.pendingMidTurnMsgs.length > 0
      const isError = snapshot.result.is_error === true
      const subtype = snapshot.result.subtype ?? 'success'
      const failureText = result?.error
      const failureDetail = this.codexFailureText(p, typeof failureText === 'string' && failureText.trim() ? failureText.trim() : subtype)

      let suffix: string | undefined
      let forcePush = false

      const backend = this.proc ? this.backendLabel(this.proc.provider) : this.backendLabel()
      const stateError = [persistenceError, checkpointError].filter(Boolean).join('；') || null
      if (stateError) {
        suffix = `⚠️ ${stateError}`
        forcePush = true
      } else if (hasMidTurn) {
        suffix = isError ? `⚠️ ${backend} ${failureDetail},用户已介入` : MID_TURN_HANDOFF_SUFFIX
      } else if (isError) {
        suffix = `⚠️ ${backend} ${failureDetail}`
        forcePush = true
      }

      if (this.openingTurnOwner) {
        this.openingTurnOwner.terminalSuffix = suffix
        this.openingTurnOwner.terminalForcePush = forcePush
      }

      const closedErrorTurn = isError && hasMidTurn && this.currentTurn?.messageId
        ? { messageId: this.currentTurn.messageId, userOpenId: this.currentTurn.userOpenId || this.lastUserOpenId }
        : null
      let cardlessMidTurnError: Promise<{ messageId: string; userOpenId: string } | null> | null = null
      if (noCard) {
        const sender = this.lastUserOpenId
        if (suffix && hasMidTurn && isError) {
          cardlessMidTurnError = (async () => {
            await orphanFlush
            const msgId = await feishu.sendTextRaw(this.chatId, cards.urgentPreview(this.sessionName, suffix))
            return msgId ? { messageId: msgId, userOpenId: sender } : null
          })()
        } else if (suffix || wasCardless) {
          const close = (async () => {
            await this.notifyCardlessTurnClose(suffix, forcePush, await orphanFlush, sender)
          })().catch(e => logError('session: cardless terminal notice failed', e))
          if (!suffix) this.trackTurnClose(close)
        }
      }

      if (isError) logError('session: Agent turn failed', failureDetail)
      void this.closeTurnCard(suffix, { forcePush, hasFreshResult: true }).catch(e => {
        logError('session: result card close failed', e)
      })
      this.status = 'idle'

      if (hasMidTurn) {
        void (async () => {
          const fallbackNotice = cardlessMidTurnError ? await cardlessMidTurnError : closedErrorTurn
          await this.drainMidTurnAndOpen(fallbackNotice)
        })().catch(e => {
          logError('session: mid-turn drain failed', e)
        })
      }
    })
    on('bg_task_started', (e: BgTaskStartedEvent) => {
      const child = subagentSessionId(p.provider, e)
      if (child) this.opts.groupTpm?.remember(p.provider, child, this.procAttachedAt)
      const mayBindAgent = p.provider === 'claude' && !e.parent_task_id
        && (!e.task_type || bgTaskTypeOf(e.task_type, e.subagent_type) === 'subagent')
      let toolUseId = e.tool_use_id
      if (mayBindAgent && !toolUseId && !this.backgroundTasks.some(t => t.id === e.task_id)) {
        const candidates = this.unboundAgentSlots()
        if (candidates.length === 1 && !this.nativeAgentTools.has(candidates[0].toolUseId!)) {
          // Legacy result with no structured association, followed by one start.
          toolUseId = candidates[0].toolUseId
        } else if (this.unboundAgentStarts.size < candidates.length && !this.unboundAgentStarts.has(e.task_id)) {
          // The visible Agent tools already occupy rows. Keep orphaned native
          // data off the panel until we can join it without guessing.
          this.unboundAgentStarts.set(e.task_id, cards.applyBgTaskStarted(cards.emptyBgStore(), {
            ...e, task_type: 'subagent',
          }).active[0])
          return
        }
      }
      if (mayBindAgent && toolUseId && (this.unboundAgentStarts.has(e.task_id)
        || this.backgroundTasks.some(t => t.id === e.task_id && !t.toolUseId))) {
        this.bindAgentSlot(toolUseId, e.task_id, e.is_backgrounded)
      }
      const nativeTool = toolUseId ? this.nativeAgentTools.get(toolUseId) : undefined
      if (nativeTool) {
        nativeTool.confirmed = true
        if (e.model) nativeTool.modelObserved = true
      }
      const input = toolUseId ? this.backgroundInputs.get(toolUseId)
        : [...this.backgroundInputs.values()].find(item => item.taskId === e.task_id)
      this.applyBgStore(cards.applyBgTaskStarted(this.bgStore(), {
        ...e,
        tool_use_id: toolUseId,
        command: e.command ?? input?.command,
        prompt: e.prompt || input?.prompt,
        requestedEffort: e.requestedEffort ?? input?.requestedEffort,
        ...(input?.monitor ? { task_type: 'monitor', daemon: true } : {}),
      }))
      this.onBackgroundTaskChanged()
    })
    on('bg_task_progress', (e: BgTaskProgressEvent) => {
      this.applyBgStore(cards.applyBgTaskProgress(this.bgStore(), { ...e }))
      this.onBackgroundTaskChanged()
    })
    on('bg_task_updated', (e: BgTaskUpdatedEvent) => {
      if (p.provider === 'claude' && e.tool_use_id) this.bindAgentSlot(e.tool_use_id, e.task_id)
      if (p.provider === 'claude' && typeof e.patch.model === 'string' && e.patch.model.trim()) {
        const toolId = this.backgroundTasks.find(t => t.id === e.task_id)?.toolUseId
        const tool = toolId && this.nativeAgentTools.get(toolId)
        if (tool) tool.modelObserved = true
      }
      this.applyBgStore(cards.applyBgTaskUpdated(this.bgStore(), { ...e, patch: { ...e.patch } }))
      this.onBackgroundTaskChanged(p.provider === 'claude' && e.patch.status === 'completed'
        ? { id: e.task_id, interim: true } : undefined)
    })
    on('bg_task_settled', (e: BgTaskSettledEvent) => {
      if (p.provider === 'claude') {
        const candidates = !e.tool_use_id && this.unboundAgentStarts.has(e.task_id) &&
          this.unboundAgentStarts.size === 1 ? this.unboundAgentSlots() : []
        const toolId = e.tool_use_id ?? (candidates.length === 1 ? candidates[0].toolUseId : undefined)
        if (toolId) this.bindAgentSlot(toolId, e.task_id)
      }
      const pending = this.pendingBgTasks.find(t => t.id === e.task_id)
      const trackedActive = this.backgroundTasks.find(t => t.id === e.task_id)
      // A fast command can exit before its tool receipt proves it went
      // into the background. Keep the result with that exact launch only.
      if (p.provider === 'claude' && !trackedActive) {
        const toolId = e.tool_use_id ?? pending?.toolUseId
        const command = toolId ? this.backgroundInputs.get(toolId)?.mainCommand : undefined
        if (command) command.settled = { event: e, at: Date.now() }
      }
      const store = this.bgStore()
      renderOnCard(() => this.currentTurn?.outboundSeenPaths.clear())
      this.applyBgStore(cards.applyBgTaskSettled(store, e))
      // turn 已收尾后才结算的后台任务:Claude SDK 会自发开一轮恢复轮合并结果,
      // 标记给下一个无用户批次的 init 开卡。
      const canTriggerClaudeResume = !pending
        && e.no_resume_turn !== true
        && (!trackedActive || trackedActive.isBackgrounded === true || trackedActive.type === 'subagent')
      const wakes = p.provider === 'claude'
        && canTriggerClaudeResume
        && !this.currentTurn
        && !this.openingTurn
        && (this.initCount >= 1 || Boolean(p.sessionId || p.resumedSessionId))
      if (wakes) {
        // A notification can wake Claude even if it belongs to an untracked
        // task. Don't call that a success, or mask a failure in the same batch.
        this.bgResumePending = trackedActive && e.status === 'completed' && this.bgResumePending !== 'update'
          ? 'completed' : 'update'
      }
      const idleReport = wakes && !!trackedActive && !this.unclaimedClaudeInit
      this.onBackgroundTaskChanged({
        id: e.task_id, interim: false, wakes: idleReport,
        queuedRun: p.provider === 'claude' && canTriggerClaudeResume && !idleReport && trackedActive?.isBackgrounded
          ? e.run_id : undefined,
      })
    })
    on('bg_tasks_level', ({ activeTaskIds }) => {
      if (p.provider !== 'claude') return
      const liveIds = new Set(activeTaskIds)
      let store = this.bgStore()
      let changed = false
      for (const task of this.backgroundTasks) {
        if (cards.isBgTerminal(task) || task.isBackgrounded !== true) continue
        if (liveIds.has(task.id)) continue
        if (task.toolUseId && (task.id === task.toolUseId || this.nativeAgentTools.get(task.toolUseId)?.confirmed === false)) {
          continue
        }
        store = cards.applyBgTaskSettled(store, { task_id: task.id, status: 'completed' })
        if (task.toolUseId) this.nativeAgentTools.delete(task.toolUseId)
        changed = true
      }
      if (changed) {
        logDiagnostic('session: Claude background task reconciled from live list')
        this.applyBgStore(store)
        this.onBackgroundTaskChanged()
      }
    })
    on('subagent_step', (e: { thread_id: string; item_id: string; tool: string; phase: 'started' | 'completed'; brief: string }) => {
      // Codex 子 agent 的过程步骤 → 任务详情 steps(主卡不承载,见 codex-process
      // isSubagentThread 过滤)。未知 thread(先于 started 到达的极早期)丢弃。
      this.applyBgStore(cards.applySubagentStep(this.bgStore(), e.thread_id, e.item_id, e.tool, e.phase, e.brief))
      this.onBackgroundTaskChanged()
    })
    on('exit', ({ code, signal, expected, reason }: AgentProcessEventMap['exit']) => {
      if (this.stoppingProc === p || this.blockedProc === p) {
        if (this.blockedProc === p) {
          const materializationFailure = p.conversationMaterializationFailure?.()
          const persistenceFailure = this.persistResumableSessionId(false, p, false)
          const lateStateFailure = [
            materializationFailure && p.isConversationResumable?.() !== true
              ? `Codex 会话落盘确认失败: ${messageOf(materializationFailure)}`
              : null,
            persistenceFailure,
          ].filter(Boolean).join('；')
          if (lateStateFailure) {
            void feishu.sendTextRaw(this.chatId, `⚠️ 旧进程退出后的恢复状态收尾失败: ${lateStateFailure}`)
          }
          this.discardPendingCodexTurnAnchors(p, 'blocked process finally exited')
        }
        this.detachProc(p)
        this.status = 'stopped'
        this.opts.onLifecycleChange?.()
        return
      }
      this.discardPendingCodexTurnAnchors(p, 'unexpected process exit')
      void this.cancelAgentRuns(`${p.provider} process exited`).catch(error => {
        logError('session: cancel Agent runs after process exit failed', error)
      })
      const backend = this.backendLabel(p.provider)
      // 后端给出的用户可见原因（如 Antigravity CLI 的 stderr 摘要与登录提示）附在退出码之后。
      const exitReason = typeof reason === 'string' && reason.trim() ? `：${reason.trim()}` : ''
      const exitDetail = `code=${code ?? 'null'}, signal=${signal ?? 'null'}`
      const terminalSuffix = expected
        ? `🛑 ${backend} 已退出`
        : `⚠️ ${backend} 异常退出 (${exitDetail})${exitReason}`
      // closeTurnCard captures-and-nulls currentTurn synchronously before its
      // first await. Start it before detaching so the in-flight main card is
      // guaranteed to reach a terminal footer instead of being abandoned in
      // streaming mode.
      const hadOpenTurn = !!this.currentTurn
      const wasWaitingForWork = !hadOpenTurn && !expected
        && (this.openingTurn || this.bgResumeCardless || this.unclaimedClaudeInit || this.backgroundTasks.some(cards.isAwaitedBgTask))
      const exitRecipient = this.lastUserOpenId
      const undelivered = this.pendingMidTurnMsgs.length
      // 崩溃提示、之后的消息和 stop 都排在下面的清理后面，上传可能要半小时，所以谁都不等它：
      // 这一轮的卡片马上收尾，没传完的文件在后台传完；更早的回合还在等上传的卡各自收尾。
      const turnClose = this.currentTurn
        ? this.closeTurnCard(terminalSuffix, { forcePush: !expected, filesInBackground: true }).catch(e => {
            logError('session: process-exit main-card close failed', e)
          })
        : null
      if (!expected) this.rememberCrashedConversation(p)
      const continues = !!(this.crashedSessionId || this.pendingConversationMaterialization)
      this.detachProc(p)
      // 进程死了,残留的孤儿正文再不兜底就永远丢了(非用户主动停止的崩溃
      // 路径;stop/restart 已在 kill 前 null 掉 this.proc,走上面的 stale
      // 早退不到这里)。
      void this.flushOrphanAssistantToChat('process exit')
      this.bgResumePending = false
      this.unclaimedClaudeInit = false
      this.backgroundInputs.clear()
      this.bgResumeCardless = false
      this.clearMultiMsgBuffer('process exit')
      this.pendingUserMessageCount = 0
      this.pendingMidTurnMsgs = []
      this.pendingTurnInputs = []
      this.lastUserOpenId = ''
      this.releaseAllReactions()
      this.initCount = 0
      this.invalidateTurnOpen()
      // 进程没了 ⇒ 任何 pending ask 都不可能再收到 can_use_tool 或回传答案,
      // 定义上已死。不清的话 hasPendingAsk() 恒 true,后续每条消息都被
      // onAskMessageAnswer 当僵尸答案吞掉,session 焊死到下次 daemon 重启
      // (kill/restart 同样在上面补了这一清理)。
      this.pendingAsks.clear()
      this.pendingPermissions.clear()
      this.userInterrupted = false
      this.currentTurnUsageBaseline = null
      this.currentTurnUsageBaselineKnown = false
      this.usageTotalsSeedUnknown = false
      this.status = 'stopped'
      this.opts.onLifecycleChange?.()
      void this.runLifecycle('process-exit-cleanup', async () => {
        const settled = await Promise.allSettled([
          turnClose,
          this.resetBackgroundTasks(),
        ])
        for (const outcome of settled) {
          if (outcome.status === 'rejected') {
            logError('session: process-exit terminal cleanup failed', outcome.reason)
          }
        }
        // `expected` is the process wrapper's explicit contract. Every exit
        // it marks unexpected is user-visible, including code=0 or SIGTERM;
        // filtering those values hid real upstream shutdowns in the past.
        if (!expected) {
          const crashText = [
            `⚠️ ${backend} 异常退出 (${exitDetail})${exitReason}。`,
            undelivered ? `有 ${undelivered} 条消息还没送给 Agent，请重发。` : '',
            this.hasUnfinishedFiles() ? '还没传完的文件会继续传。' : '',
            continues ? '直接发消息会接着原来的对话继续，要重新开始请发 hi。' : '发消息会开始新对话。',
          ].join('')
          const crashMsgId = await feishu.sendText(this.chatId,
            wasWaitingForWork ? cards.urgentPreview(this.sessionName, crashText) : crashText)
          if (wasWaitingForWork && crashMsgId) {
            const recipient = await this.resolveNotificationRecipient(exitRecipient)
            if (recipient) await feishu.urgentApp(crashMsgId, [recipient], undefined, { notice: 'error', provider: p.provider })
          }
        }
      }).catch(e => {
        logError('session: process-exit cleanup rejected', e)
      })
    })
  }

  /** Claude 前台子 Agent 在 tool_use 时即提前加入 backgroundTasks；若回合因撞限额/报错中止，
   * 或未收到 task_notification 就到达回合 result，不能把已结束的前台子 Agent 留在活跃池里一直显示为运行中。 */
  private settleForegroundTurnSubagents(provider: AgentProvider, isError: boolean): void {
    if (provider !== 'claude') return
    if (this.unboundAgentStarts.size === 1) {
      const slots = this.unboundAgentSlots()
      if (slots.length === 1 && this.bindAgentSlot(slots[0].id, this.unboundAgentStarts.keys().next().value!)) {
        this.onBackgroundTaskChanged()
      }
    }
    let store = this.bgStore()
    let changed = false
    for (const task of this.backgroundTasks) {
      if (cards.isBgTerminal(task) || task.type !== 'subagent' || task.isBackgrounded === true) continue
      const nativeTool = task.toolUseId ? this.nativeAgentTools.get(task.toolUseId) : undefined
      if (nativeTool?.input?.run_in_background === true) continue
      store = cards.applyBgTaskSettled(store, {
        task_id: task.id,
        status: isError ? 'failed' : 'completed',
      })
      if (task.toolUseId) this.nativeAgentTools.delete(task.toolUseId)
      changed = true
    }
    if (changed) {
      this.applyBgStore(store)
      this.onBackgroundTaskChanged()
    }
    // Never allow an unresolved foreground launch in a finished turn to
    // become the sole candidate of a later turn. Background slots may
    // still get their exact association on a late task_notification.
    if (this.unboundAgentStarts.size && !this.unboundAgentSlots().length) {
      const ongoing = [...this.unboundAgentStarts.values()].filter(t => t.isBackgrounded && !cards.isBgTerminal(t))
      this.unboundAgentStarts.clear()
      if (ongoing.length) {
        this.backgroundTasks.push(...ongoing)
        this.onBackgroundTaskChanged()
      }
    }
  }

  /** Codex 订阅池全部无可用额度、进入「暂无可用账号 · 自动等待恢复」时，同一等待周期对当前对话卡推一次加急通知。 */
  private notifyQuotaWaitIfNeeded(turn: TurnState | null, retry = this.proc?.turnRetry ?? null): void {
    if (!turn || turn.provider !== 'codex' || !turn.messageId || turn.quotaWaitNotified) return
    if (retry?.reason !== 'quota' || retry.phase !== 'waiting') return
    turn.quotaWaitNotified = true
    const summary = cards.urgentPreview(this.sessionName, `⏳ ${this.backendLabel('codex')} ${retry.message}`)
    void (async () => {
      const recipient = await this.resolveNotificationRecipient(turn.userOpenId)
      if (this.currentTurn !== turn || !turn.quotaWaitNotified) return
      cardkit.cancelSummary(turn.cardId)
      await cardkit.patchSettings(turn.cardId, { config: { summary: { content: summary } } })
      if (!recipient || this.currentTurn !== turn || !turn.quotaWaitNotified) return
      const messageId = turn.messageId
      await feishu.urgentApp(messageId, [recipient], () =>
        this.currentTurn === turn && turn.messageId === messageId && !!turn.quotaWaitNotified,
        { notice: 'quota', provider: turn.provider, trigger: turn.trigger })
    })().catch(error => logError('session: quota wait notification failed', error))
  }

  /** 无卡回合（开卡失败的恢复轮/⏰ 轮，或尚未发 init 即返回错误的首轮）收尾时的纯文本与加急兜底：
   * 出错推送终态那条文字，正常结束只在模型写了通知标签时推送正文那条。 */
  private async notifyCardlessTurnClose(
    terminalSuffix: string | undefined,
    forcePush: boolean,
    report: CardlessReport | null,
    senderHint = this.lastUserOpenId,
  ): Promise<void> {
    const terminalId = terminalSuffix
      ? await feishu.sendTextRaw(this.chatId, forcePush ? cards.urgentPreview(this.sessionName, terminalSuffix) : terminalSuffix)
      : null
    const messageId = forcePush ? terminalId
      : report?.notice && endsNormally(terminalSuffix) ? report.messageId : null
    if (!messageId) return
    const recipient = await this.resolveNotificationRecipient('', senderHint)
    if (!recipient) {
      if (forcePush) log('session: urgent push has no recipient')
      return
    }
    await feishu.urgentApp(messageId, [recipient],
      forcePush ? undefined : () => !this.stoppingProc && !this.blockedProc,
      { notice: forcePush ? 'error' : 'agent', provider: this.proc?.provider })
  }

  /** Pull per-turn numbers off `proc.lastResult` (set by CodexProcess when
   * the `result` message landed) and roll them into cumStats + the
   * "上一轮" delta. Turn usage uses absolute thread totals from
   * `thread/tokenUsage/updated.total` minus the baseline captured at
   * `turn_started`, so a multi-request turn is aggregated correctly
   * instead of inheriting only the final request's `last` snapshot.
   * Called exactly once per result event, right before closeTurnCard. */
  private accumulateResultStats(snapshot?: { result: CodexResultMeta; totalUsage: CodexUsage | null }): void {
    const r = snapshot?.result ?? this.proc?.lastResult
    if (!r) return
    // Claude result.usage is scoped to the just-finished SDK query; after a
    // resumed session starts with no local total baseline, this is the only
    // accurate per-turn figure we have.
    // Antigravity's result.usage is always this turn's own figure (AgyProcess sums the per-request usage of the
    // ACP prompt responses that made up the turn) and null when any is unknown: use it directly, because a difference
    // of totals would turn a missing reading (crash, interrupt, usage-less result) into zeros, not MISS.
    const u = this.proc?.provider === 'agy'
      ? r.usage ? { ...r.usage } : null
      : this.currentTurnUsageBaselineKnown
        ? diffUsageTotals(snapshot ? snapshot.totalUsage : this.proc?.lastTotalUsage, this.currentTurnUsageBaseline)
        : this.proc?.provider === 'claude' && r.usage
          ? { ...r.usage }
          : null
    this.lastTurnUsage = u
    this.currentTurnUsageBaseline = null
    this.currentTurnUsageBaselineKnown = false
    // 有效 token = 真正喂进(input + 本轮新建缓存)+ 产出。故意不含
    // cache_read_input_tokens —— 那是把整段已缓存上下文又复读一遍的计费量,
    // 每轮几乎等于全窗口,计进来会让累计虚高一个量级。这里的 usage 是
    // 整个 turn 的绝对总量差值,不是最后一次模型请求的快照。
    const tokens = effectiveTurnTokens(u, this.proc?.provider ?? this.selectedProvider)
    // Claude subscription/router cost fields are not reliable enough to show
    // as billing. Keep Claude turns token-only even if the SDK sends dollars.
    const costUsd = this.proc?.provider === 'claude' ? 0 : r.cost_delta_usd ?? 0
    const durationMs = r.duration_ms ?? 0
    if (tokens != null) this.cumStats.tokens += tokens
    this.cumStats.costUsd += costUsd
    this.cumStats.turns += r.num_turns ?? 1
    this.lastTurnDelta = { tokens, costUsd, durationMs }
  }

  /** Current context-window occupancy. Claude 路径直接读 SDK modelUsage 算好
   * 的输入侧占用(proc.lastContextTokens = input+cache_read+cache_creation,
   * 不含 output);Codex 路径继续用 lastUsage.total_tokens。 */
  private currentContextTokens(proc: AgentProcess | null = this.proc): number | null {
    // Antigravity 的占用来自 ACP usage_update（最近一次模型调用的上下文大小）；还没有读数或刚压缩完时为 null
    // （MISS），不能像 Codex 那样拿本轮 total 冒充占用。
    if (proc?.provider === 'claude' || proc?.provider === 'dsh' || proc?.provider === 'agy') {
      return proc.lastContextTokens ?? null
    }
    const u = proc?.lastUsage as CodexUsage | null | undefined
    return contextTokensFromUsage(u)
  }

  /** Display denominator for context percentage. Codex: app-server's
   * effective modelContextWindow;Claude: SDK modelUsage.contextWindow。 */
  private contextLimitForDisplay(proc: AgentProcess | null = this.proc): number | null {
    return contextLimitFromAppServer(proc?.lastContextWindow)
  }

  /** Submit without holding the actor: stop and tool answers stay available
   * while the backend acknowledges the write. A rejected/uncertain write is
   * reported, never replayed as a new task. */
  private steerPendingInputs(): void {
    const proc = this.proc
    const turn = this.currentTurn
    // A boundary that passes mid-request is re-checked once the request settles; a declined batch
    // would otherwise wait for the next boundary although this one already opened the native turn.
    if (this.steeringSend) { this.steeringRetryWanted = true; return }
    if (!proc?.steerUserText || !turn || this.openingTurn
      || this.pendingMidTurnMsgs.length === 0 || this.modelSettingsBlockReason()) return
    this.steeringRetryWanted = false
    const epoch = this.procEpoch
    const generation = this.steeringGeneration
    const batch = this.pendingMidTurnMsgs.splice(0)
    const reactions = this.pendingReactionIds
    const inputId = randomUUID()
    const input: SubmittedSteering = { proc, epoch, generation, turn, batch, reactions, consumed: false, submitted: false, turnEnded: false }
    this.submittedSteering.set(inputId, input)
    let retained = false
    let accepted = false
    const ownsInput = () => this.proc === proc && this.procEpoch === epoch
      && this.steeringGeneration === generation && proc.isAlive()
    // The turn's result can arrive while this submission is still in flight (a backend may still be
    // reading an attached image). That result's unconsumed-input check leaves the entry to this
    // submission, which settles it once its outcome is known.
    const settleAfterTurnEnd = (report: boolean): void => {
      if (!input.turnEnded || input.consumed || this.submittedSteering.get(inputId) !== input) return
      this.submittedSteering.delete(inputId)
      this.releaseSteeringReactions(input)
      if (report) this.reportUnconsumedSteering(input.batch.length)
    }
    const operation = Promise.resolve().then(async () => {
      if (!ownsInput()) return
      const blocked = this.disabledClaudeSourceMessage(proc.tokenSourceId)
      if (blocked) throw new Error(blocked)
      const text = batch.map(msg => msg.wireText).join('\n\n')
      accepted = await proc.steerUserText!(withSteeringNote(text, proc.userMessageTool), [], inputId, turn.trigger)
      if (!ownsInput()) return
      if (!accepted) {
        // No request was sent (startup, quota recovery, or native turn ended
        // before dispatch). Preserve FIFO order for the next ready boundary.
        this.pendingMidTurnMsgs.unshift(...batch)
        this.submittedSteering.delete(inputId)
        retained = true
        return
      }
      input.submitted = true
      // Only user_input_consumed owns the rendering boundary. The backend
      // can acknowledge a queued message well before the model sees it.
      settleAfterTurnEnd(true)
    }).catch(async error => {
      input.submitted = true
      // The failure message below already tells the user; don't also report it as unconfirmed.
      settleAfterTurnEnd(false)
      logError('session: steering input failed', error)
      await feishu.sendTextRaw(this.chatId, `❌ 追加消息${input.consumed ? '已确认进入执行流，但提交回执异常' : '提交未获确认，未自动重发'}：${messageOf(error)}`)
    }).finally(() => {
      turn.steeringInflight?.delete(operation)
      if (this.steeringSend === operation) this.steeringSend = null
      if (!ownsInput()) this.submittedSteering.delete(inputId)
      // Consumption transfers reaction ownership to the supplemental card.
      // A late submit ACK must not clear its waiting marker before that card.
      if (!retained && !input.consumed && !this.submittedSteering.has(inputId)) {
        this.releaseSteeringReactions(input)
      }
      if (!ownsInput()) return
      if (!this.currentTurn && !this.openingTurn && this.pendingMidTurnMsgs.length) {
        void this.drainMidTurnAndOpen().catch(error => logError('session: input drain failed', error))
      } else if (accepted || this.steeringRetryWanted) this.steerPendingInputs()
    })
    this.steeringSend = operation
    ;(turn.steeringInflight ??= new Set()).add(operation)
  }

  private releaseSteeringReactions(input: { batch: Array<{ msgId: string }>; reactions: Map<string, string> }): void {
    for (const msg of input.batch) {
      const rid = input.reactions.get(msg.msgId)
      input.reactions.delete(msg.msgId)
      if (rid) void feishu.deleteReaction(msg.msgId, rid)
    }
  }

  private releaseUnconsumedSteering(proc: AgentProcess): void {
    let count = 0
    for (const [id, input] of this.submittedSteering) {
      if (input.proc !== proc) continue
      if (!input.submitted) {
        // Still being submitted: its own outcome settles it (a backend that declines returns false
        // and the batch runs as the next input, which must not be reported as unconfirmed).
        input.turnEnded = true
        continue
      }
      this.submittedSteering.delete(id)
      this.releaseSteeringReactions(input)
      count += input.batch.length
    }
    this.reportUnconsumedSteering(count)
  }

  private reportUnconsumedSteering(count: number): void {
    if (!count) return
    const message = `本轮已结束，但 ${count} 条追加消息缺少原生处理位置确认，未据此换卡或自动重发。`
    logDiagnostic('session: additional input consumption unconfirmed')
    void feishu.sendTextRaw(this.chatId, `⚠️ ${message}`)
  }

  /** Freeze the presentation at the native input item, not at request ACK.
   * Events after this point retain FIFO order while Feishu creates the card. */
  private onSteeringInputConsumed(proc: AgentProcess, epoch: number, inputId: string): void {
    const input = this.submittedSteering.get(inputId)
    if (!input || input.proc !== proc || input.epoch !== epoch) return
    this.submittedSteering.delete(inputId)
    input.consumed = true
    const { turn, generation } = input
    if (this.currentTurn !== turn || generation !== this.steeringGeneration) {
      this.releaseSteeringReactions(input)
      return
    }
    for (const { userOpenId } of input.batch) if (userOpenId) (turn.steeredBy ??= new Set()).add(userOpenId)
    const pending = this.steeringBoundary
    if (pending?.collecting && pending.turn === turn && pending.proc === proc && pending.epoch === epoch) {
      pending.inputs.push(...input.batch.map(msg => msg.text))
      pending.inputIds.push(inputId)
      pending.reactionOwners.push(input)
      return
    }
    let start!: () => void
    const batchEnd = new Promise<void>(resolve => { start = resolve })
    const boundary = { turn, proc, epoch, generation, events: [] as Array<() => void>,
      inputs: input.batch.map(msg => msg.text), inputIds: [inputId], collecting: true,
      reactionOwners: [input],
      start: () => { boundary.collecting = false; start() },
    }
    this.steeringBoundary = boundary
    const ownsBoundary = () => this.steeringBoundary === boundary && this.proc === proc
      && this.procEpoch === epoch && this.steeringGeneration === generation && this.currentTurn === turn
    // Finish the old segment before any following native delta can arrive.
    // An existing capacity rotation is allowed to finish first; its incoming
    // events are now fenced too, so this text still belongs before the input.
    // 新一批用户追加已进入原生执行流：旧回复段里的去重路径到此为止，后续再次输出同路径文件（例如后台任务占着 turn 时重发/重生成文件）必须立即发送。
    turn.outboundSeenPaths.clear()
    if (!turn.rotating) this.finalizeCurrentAssistantSegment()
    const operation = Promise.resolve().then(async () => {
      await batchEnd
      if (turn.rotating) await turn.rotating
      if (!ownsBoundary()) return
      this.finalizeCurrentAssistantSegment()
      // Finalizing a buffered paragraph can itself reserve a continuation.
      // Let that page land before opening the distinct steering input panel.
      if (turn.rotating) await turn.rotating
      if (!ownsBoundary()) return
      this.startMidTurnRotate(turn, {
        userInputs: boundary.inputs,
        onCardSent: () => {
          if (!ownsBoundary()) return
          for (const owner of boundary.reactionOwners) this.releaseSteeringReactions(owner)
        },
      })
      await turn.rotating
    }).catch(async error => {
      logError('session: input-boundary card handoff failed', error)
      await feishu.sendTextRaw(this.chatId, `⚠️ 追加消息已进入执行流，但换卡失败：${messageOf(error)}`)
    }).finally(() => {
      turn.steeringInflight?.delete(operation)
      if (this.steeringBoundary !== boundary) return
      this.steeringBoundary = null
      // Dispatch checks ownership again and will enqueue behind a later
      // boundary encountered in this same batch, preserving native order.
      for (const dispatch of boundary.events) dispatch()
    })
    ;(turn.steeringInflight ??= new Set()).add(operation)
  }

  /** Drain `pendingMidTurnMsgs` to the SDK and open a fresh card for the
   * resulting batch turn. Called from the `result` handler when buffered
   * mid-turn messages need to start their own turn. The `sendUserText`
   * calls wake the SDK polling loop (priority="now" semantics) and
   * comprise the input for the new turn. Opens the card here rather
   * than deferring to init because the init for this batch will arrive
   * with `currentTurn` already set and bail.
   *
   * N 条 wireText 用 `\n\n` join 成 **单条** sendUserText 发给 SDK,而不是
   * N 次独立写。背景:SDK polling loop 在 turn 边界一次只 dequeue 一条
   * user message 进 prompt,N 次独立写会让
   * SDK 把第 1 条单独开 turn、剩 N-1 条进下一 turn —— daemon 这边 panel
   * 在 openTurnCard 时已经 commit 了全部 N 条到 "前一个" turn,跟 SDK
   * 实际 turn 边界错位(03:19 现场 turn=5 panel 7 条 vs 模型只看到 1 条
   * "1 和 2 两条都收到了")。join 成单条后,SDK 看到 1 个 user message,
   * panel 跟模型实际 input 一致。
   *
   * pendingCount 一次 ++(对应一次 sendUserText)。因为 SDK 不再拆 turn,
   * commit 2258af4 当年用累加保护 spurious 第二 turn 的逻辑不再需要 —
   * SDK 不会自发开 user_batch 子 turn。 */
  private async drainMidTurnAndOpen(
    fallbackErrorNotice: { messageId: string; userOpenId: string } | null = null,
  ): Promise<void> {
    const pushFallbackError = async (): Promise<void> => {
      if (!fallbackErrorNotice?.messageId || this.stoppingProc || this.blockedProc) return
      const recipient = await this.resolveNotificationRecipient(fallbackErrorNotice.userOpenId)
      if (!recipient || this.stoppingProc || this.blockedProc) return
      await feishu.urgentApp(fallbackErrorNotice.messageId, [recipient], undefined, { notice: 'error', provider: this.proc?.provider })
    }
    if (this.steeringSend) await this.steeringSend
    if (this.pendingMidTurnMsgs.length === 0) {
      if (!this.currentTurn && !this.openingTurn && !this.userInterrupted) await pushFallbackError()
      return
    }
    if (this.modelSettingsBlockReason()) {
      await pushFallbackError()
      return
    }
    const proc = this.proc
    const epoch = this.procEpoch
    if (!proc?.isAlive()) {
      await pushFallbackError()
      return
    }
    // A result may arrive while a bg-resume card is still migrating/opening.
    // That result also asks us to drain a user message buffered mid-window.
    // Never replace the bg owner: wait until it has attached+closed its own
    // orphan output, then open the user batch as a distinct turn.
    if (!await this.waitForTurnOpenSlot(proc, epoch)) {
      await pushFallbackError()
      return
    }
    if (this.currentTurn || this.openingTurn || this.pendingMidTurnMsgs.length === 0 || this.modelSettingsBlockReason()) {
      if (!this.currentTurn && !this.openingTurn && !this.userInterrupted) await pushFallbackError()
      return
    }
    let openOwner: TurnOpenOwner
    try {
      openOwner = this.beginTurnOpen(proc, epoch)
    } catch (error) {
      // Keep the batch and reactions in their pending maps. This guard should
      // be unreachable after waitForTurnOpenSlot, but an invariant violation
      // must never silently delete user input.
      logError('session: mid-turn open ownership conflict', error)
      await pushFallbackError()
      return
    }
    const batch = this.pendingMidTurnMsgs
    this.pendingMidTurnMsgs = []
    try {
      // daemon-side state: panel inputs + reaction transfer。不走 sendUserText,
      // SDK 那边由 join 后的单条统一处理。
      for (const msg of batch) {
        this.pendingTurnInputs.push(msg.text)
        if (msg.msgId) {
          const rid = this.pendingReactionIds.get(msg.msgId) ?? ''
          this.currentBatchReactionIds.set(msg.msgId, rid)
          this.pendingReactionIds.delete(msg.msgId)
        }
      }
      // wireText 每条已经在 onUserMessage 内 inline 了自己的 file hint;
      // SDK side files 一律传空,避免 file ↔ message 归属丢失(P1-1)。
      const merged = batch.map(m => m.wireText).join('\n\n')
      const last = batch[batch.length - 1]
      const userOpenId = last?.userOpenId ?? this.lastUserOpenId
      // The card is the rendering transaction for this input. Do not feed the
      // agent until it exists: if sendCard/id_convert fails, the user can
      // safely resend and the model has not already changed files off-screen.
      const opened = await this.openTurnCard(openOwner, userOpenId, 'user_message')
      if (openOwner.userStopped) {
        // 卡片还没落地时用户已 stop：这批消息不再送入（等待表情已由 stop 撤掉），卡片以「🛑 打断」收尾。
        if (opened && this.currentTurn === opened) await this.closeTurnCard('🛑 打断', { unsubmitted: true, filesInBackground: true })
        this.status = 'idle'
        return
      }
      if (!opened || this.currentTurn !== opened) {
        for (const msg of batch) {
          if (!msg.msgId) continue
          const rid = this.currentBatchReactionIds.get(msg.msgId)
          this.currentBatchReactionIds.delete(msg.msgId)
          if (rid) void feishu.deleteReaction(msg.msgId, rid)
        }
        this.status = 'idle'
        await pushFallbackError()
        return
      }
      if (this.proc !== proc || this.procEpoch !== epoch || !proc.isAlive()) {
        await this.closeTurnCard(`⚠️ ${this.backendLabel(proc.provider)} 已退出`, {
          unsubmitted: true,
          forcePush: !this.stoppingProc && !this.blockedProc,
        })
        for (const msg of batch) {
          if (!msg.msgId) continue
          const rid = this.currentBatchReactionIds.get(msg.msgId)
          this.currentBatchReactionIds.delete(msg.msgId)
          if (rid) void feishu.deleteReaction(msg.msgId, rid)
        }
        this.status = 'stopped'
        return
      }
      try {
        if (!await this.sendClaimedUserText(proc, merged)) return
      } catch (e) {
        logError('session: mid-turn sendUserText failed after card open', e)
        await this.closeTurnCard(`❌ ${this.backendLabel(proc.provider)} 接收消息失败`, {
          unsubmitted: true,
          forcePush: !this.stoppingProc,
        })
        await feishu.sendTextRaw(
          this.chatId,
          `❌ ${this.backendLabel(proc.provider)} 接收消息失败: ${messageOf(e)}。这批消息未开始处理,请重发。`,
        )
        this.status = 'idle'
        return
      }
      // init/turn_started 消费 sendClaimedUserText 建立的 claim。merge 后 SDK
      // 只看到一条 user message，不再存在需要保留脏 count 等“第二轮”的理由。
      this.status = 'working'
    } finally {
      this.releaseTurnOpen(openOwner)
      // Messages that arrived while this card was opening belong to a later
      // batch. If this batch failed before creating a turn there will be no
      // SDK `result` event to trigger their drain, so hand them off now.
      if (
        !this.currentTurn &&
        this.pendingMidTurnMsgs.length > 0 &&
        this.proc === proc &&
        this.procEpoch === epoch &&
        proc.isAlive()
      ) {
        void this.drainMidTurnAndOpen()
      }
    }
  }

  private async terminalizeSupersededCard(
    cardId: string,
    status: string,
    hasFooter: boolean,
  ): Promise<void> {
    const result = await this.settleTerminalCard(cardId, hasFooter ? status : null,
      cards.streamingOffSettings({ suffix: status }), { footer: '已作废', summary: '已作废' })
    if (result.ok) return
    logError('session: superseded card terminal transaction incomplete', result.detail)
    await feishu.sendTextRaw(this.chatId, `⚠️ 已作废卡片未能正常关闭 (${result.detail})。\n${cardFailureDetails(result.failures)}`)
  }

  private async openTurnCard(
    owner: TurnOpenOwner,
    userOpenId: string,
    trigger: TurnState['trigger'],
    opts: { initialFooter?: string; startThinking?: boolean; directStart?: boolean; startupAccount?: boolean; backgroundResume?: 'completed' | 'update' } = {},
  ): Promise<TurnState | null> {
    if (!this.ownsTurnOpen(owner)) return null
    if (owner.proc?.provider === 'claude') {
      owner.claudeOpen = { events: [], resultReceived: false, bufferWrites: trigger !== 'scheduled_wakeup' }
    }
    // 任何 turn 开卡都消费掉 pending 的恢复轮标记 —— 若用户消息抢在恢复轮
    // init 前开了卡,SDK 会把结算通知并入该轮,标记留着只会误伤后续空 init。
    this.bgResumePending = false
    this.unclaimedClaudeInit = false
    const resume = trigger === 'bg_task_resume' ? opts.backgroundResume ?? this.backgroundPanel.reportBatch : undefined
    const reports = this.backgroundPanel.takeReports()
    const turn = ++this.turnCounter
    // Snapshot+clear pendingTurnInputs synchronously here so concurrent
    // pushes between snapshot and the await don't sneak into THIS turn's
    // panel (they'll be picked up by the next turn's open).
    const userInputs = this.pendingTurnInputs
    this.pendingTurnInputs = []
    this.lastTurnUserPreview = userInputs[0]?.slice(0, 80) ?? this.lastTurnUserPreview
    const turnSelection = this.runtimeModelSelection()
    // 冷启动的第 1 个 turn 从 Waiting 起就标注账号分配结果；后续 turn 的
    // footer 仍保持 `agent · 模型/effort`。
    const initialFooter = opts.startupAccount
      ? this.withModelAndAccount(opts.initialFooter ?? 'Waiting...(0s)', null, turnSelection)
      : this.withModel(opts.initialFooter ?? 'Waiting...(0s)', turnSelection)
    // 「📥 收到 (N) 🚀」标题同样标注这次启动用的账号：开卡时先写计划中的分配
    // （订阅池写「选号中」），进程就绪后再用实际结果重绘。
    const startupAccountLabel = opts.startupAccount ? this.accountAssignmentLabel(null) ?? undefined : undefined
    const deliveryHint = () => owner.backendTurnStarted
      ? `${this.backendLabel()} 已开始处理，请先核实执行结果，避免重复提交。`
      : `你这条消息尚未送给 ${this.backendLabel()}，请稍后重发。`
    const card = cards.mainConversationCard({
      sessionName: this.sessionName,
      turn,
      provider: turnSelection.provider,
      model: turnSelection.model ?? undefined,
      effort: turnSelection.effort ?? 'MISS',
      kind: trigger,
      backgroundCompleted: resume === 'completed',
      userInputs,
      initialFooter,
      directStart: opts.directStart,
      accountLabel: startupAccountLabel,
    })
    let sendFailure: unknown
    // 委派任务卡必须留在群尾：新主卡落地前，先把旧卡上的未完成项清走；
    // 主卡发送成功后，再在末尾重建。两步与发送共用同一个群消息事务，
    // 避免并发任务更新把行写回已经不在尾部的旧卡。
    const messageId = await withChatMessageOrder(this.chatId, async () => {
      try { await this.agentCards.prepareNewCard(this.chatId) }
      catch (error) { await this.reportBackgroundWriteFailure(error) }
      const id = await feishu.sendCard(this.chatId, card, error => { sendFailure = error })
      try { await this.agentCards.rebuildTailCard(this.chatId) }
      catch (error) { await this.reportBackgroundWriteFailure(error) }
      return id
    })
    if (!messageId) {
      if (!this.ownsTurnOpen(owner)) return null
      logDiagnostic('session: openTurnCard sendCard failed')
      // Eager opens happen before submission. SDK-initiated turns have
      // already started and must not receive an unconditional retry prompt.
      // Use raw fetch (not sendText) because if the SDK is the broken
      // thing we'd be doomed to silence otherwise.
      // bg-resume 轮没有"用户这条消息",提示重发只会误导;其输出会走
      // 孤儿缓冲纯文本兜底,这里不必告警。
      if (trigger === 'user_message') {
        await feishu.sendTextRaw(
          this.chatId,
          `❌ 创建对话卡片失败。${deliveryHint()}\n${formatChatFeishuError(sendFailure)}`,
        )
      }
      // currentTurn left null as the failure signal. Caller decides
      // whether to sendInterrupt: onUserMessage's eager-open path
      // hasn't fed SDK yet so doesn't need to; the init handler has
      // (SDK started the turn itself) and must.
      return null
    }
    let cardId: string
    try { cardId = await cardkit.convertMessageToCard(messageId) }
    catch (e) {
      logError('session: id_convert failed', e)
      await feishu.closeUninitializedCard(messageId, '❌ 对话卡片初始化失败，本卡已停用')
      if (trigger === 'user_message' && this.ownsTurnOpen(owner)) {
        await feishu.sendTextRaw(
          this.chatId,
          `❌ 对话卡片初始化失败。${deliveryHint()}\n${formatChatFeishuError(e)}`,
        )
      }
      return null
    }
    if (!this.ownsTurnOpen(owner)) {
      cardkit.recordCardCreated(cardId, card.body.elements.length)
      await this.terminalizeSupersededCard(cardId, '⚠️ 会话已切换，本卡已作废', true)
      return null
    }
    const turnState: TurnState = {
      cardId,
      ...turnSelection,
      messageId,
      userOpenId,
      trigger,
      turnNo: turn,
      ...(opts.startupAccount ? { userInputs, userInputAccountLabel: startupAccountLabel } : {}),
      toolCount: 0,
      toolByUseId: new Map(),
      planSteps: [],
      planExplanation: null,
      planUpdateCount: 0,
      goalUpdateCount: 0,
      contextCompactCount: 0,
      contextCompactionPending: new Map(),
      contextCompactionCompleted: new Set(),
      contextCompactionCompleting: new Set(),
      contextCompactionEndOnly: new Map(),
      lastContextCompactionCompletedAt: 0,
      lastContextCompactionWasAnonymous: false,
      toolBatches: new Map(),
      openBatchI: null,
      taskCreateI: null,
      taskUpdateI: null,
      taskLiveInserted: false,
      planLiveInserted: false,
      assistantSegmentCount: 0,
      currentAssistantSegmentId: null,
      currentAssistantText: '',
      currentAssistantOutboundOffset: 0,
      segmentTexts: new Map(),
      startedAt: Date.now(),
      footerStatusHandle: null,
      footerStatusStartedAt: 0,
      footerStatusLabel: null,
      rotating: null,
      rotateCount: 0,
      failureRotateCount: 0,
      cardCapacityFailures: new Map(),
      cardWriteFailureNotices: new Set(),
      cardRotationFailed: false,
      outboundSeenPaths: new Set(),
      outboundSentPaths: new Set(),
    }
    this.registerTurnPage(turnState, cardId, card, (code, failure) => {
      this.onCardWriteFailure(turnState, cardId, code, failure)
    })
    this.currentTurn = turnState
    this.backgroundPanel.observe(this.backgroundTasks, null)
    this.backgroundPanel.open(turnState, resume ? reports : undefined)
    if (this.backgroundTasks.length) this.paintBackground()
    // 同步当前会话的任务清单镜像；仅在开卡窗口内已收到 Task 工具更新时才建实时任务总览。
    sessionTools.carryTaskListIntoTurn(this, turnState)
    if (opts.startThinking !== false) this.startThinkingFooter(turnState)
    if (owner.pendingCompactions.length > 0) {
      const buffered = owner.pendingCompactions.splice(0)
      for (const notice of buffered) this.handleContextCompacted(notice)
    }
    // 开卡 await 窗口期(sendCard/id_convert)先到的 assistant 正文攒在
    // 孤儿缓冲里,现在有卡了,作为首段并入 —— 后续 delta 接着正常追加。
    const orphan = this.takeOrphanAssistantText()
    if (orphan) {
      this.appendAssistant(orphan)
      this.finalizeCurrentAssistantSegment()
    }
    this.replayOpenWindowEvents(owner)
    return turnState
  }

  /** 回放时 currentTurn 已在或开卡已失败，下一轮的输出仍会进入自己的缓冲。 */
  private replayOpenWindowEvents(owner: TurnOpenOwner): void {
    const buffered = owner.bufferedEvents
    owner.bufferedEvents = undefined
    if (!buffered?.length) return
    for (const run of buffered) run()
  }

  /** Only defer writes the migration code can recover. A burst can fill the
   * replacement during its own rebuild, even after close captured the turn.
   * Schedule another page only if something can stay behind on this one. */
  private registerTurnPage(
    turn: TurnState,
    cardId: string,
    card: ReturnType<typeof cards.mainConversationCard>,
    onFailure: (code?: number, failure?: cardkit.CardWriteFailure) => void,
    onRebuildOverflow?: () => void,
  ): void {
    const opening = turn.rotating
    cardkit.recordCardCreated(cardId, {
      card,
      deferOverflow: (id, reserved) => {
        if (turn.cardId !== cardId || turn.cardRotationFailed) return false
        const rebuilding = opening && turn.rotating === opening
        if (this.currentTurn !== turn && !(rebuilding && !this.currentTurn && turn.turnNo === this.turnCounter)) return false
        const tools = [...turn.toolByUseId.values()]
        if (id !== cards.ELEMENTS.backgroundTasks && !turn.segmentTexts.has(id) && !tools.some(meta => cards.ELEMENTS.tool(meta.i) === id)) return false
        if (rebuilding) {
          const others = new Set(reserved)
          others.delete(id)
          if (!onRebuildOverflow || !(others.has(cards.ELEMENTS.userInput)
            || [...turn.segmentTexts.keys()].some(key => others.has(key))
            || tools.some(meta => meta.output != null && others.has(cards.ELEMENTS.tool(meta.i))))) return false
          onRebuildOverflow()
          return true
        }
        this.startMidTurnRotate(turn)
        return true
      },
    }, onFailure)
  }

  /** Cheap synchronous check called from stream handlers right before
   * they `addElement` a new tool / assistant segment / file-tool batch /
   * etc. If the current card is close to Feishu's element ceiling and
   * we haven't already kicked off a rotation, fire-and-forget start a
   * `startMidTurnRotate` and let it run async on its own. The current
   * stream handler still uses `turn.cardId` (the old card) for this
   * iteration — that's fine because (a) cardkit's per-card queue keeps
   * its writes ordered against the soft-close that's about to happen,
   * and (b) the soft limit (CARD_ELEMENT_SOFT_LIMIT=50) sits well under
   * the observed ~75 ceiling, so an in-flight add either fits or — if it
   * doesn't — trips onCardWriteFailure, which rotates reactively anyway. */
  maybeMidTurnRotate(): void {
    const turn = this.currentTurn
    if (!turn) return
    if (turn.rotating) return
    if (!turn.cardRotationFailed && cardkit.getElementCount(turn.cardId) < CARD_ELEMENT_SOFT_LIMIT) return
    this.startMidTurnRotate(turn)
  }

  private reportCardWriteFailure(
    turn: TurnState,
    code: number | undefined,
    failure: cardkit.CardWriteFailure | undefined,
    handling: string,
  ): void {
    const noticeKey = cardFailureNoticeKey(code, failure)
    if (turn.cardWriteFailureNotices.has(noticeKey)) return
    turn.cardWriteFailureNotices.add(noticeKey)
    const operation = failure?.operation ?? 'unknown operation'
    const element = failure?.elementId ? ` element=${failure.elementId}` : ''
    void feishu.sendTextRaw(this.chatId,
      `⚠️ 对话卡片写入失败(${operation}${element})。${handling}同类错误本轮合并提示。\n${formatChatFeishuError({ ...failure, code })}`)
  }

  /** Reactive rotation is reserved for a confirmed card size or component ceiling.
   * `300315` is only a generic add wrapper and also carries duplicate-ID or
   * invalid-schema failures. Those require corrected content; temporary
   * transport failures can recover on the same card. The callback is bound to the
   * TurnState and card id that registered it so a late old-card failure cannot
   * rotate a newer healthy turn/card. */
  onCardWriteFailure(
    owner: TurnState,
    sourceCardId: string,
    code?: number,
    failure?: cardkit.CardWriteFailure,
  ): void {
    const turn = this.currentTurn
    if (turn !== owner) {
      return
    }
    if (turn.cardId !== sourceCardId) {
      return
    }
    if (turn.rotating) return
    if (turn.cardRotationFailed) return
    if (!cardkit.isCardCapacityFailure(code, failure)) {
      // The background panel reports its own checked write, even after turn close.
      if (failure?.elementId === cards.ELEMENTS.backgroundTasks) return
      logError('session: card write failed', failure)
      this.reportCardWriteFailure(turn, code, failure,
        '未识别为卡片容量超限，未自动换卡；其余输出继续处理。')
      return
    }
    const fingerprint = failure?.capacityFingerprint
    if (fingerprint) {
      const notified = turn.cardCapacityFailures.get(fingerprint)
      if (notified !== undefined) {
        logError('session: unchanged content exceeds card capacity', failure)
        if (!notified) {
          turn.cardCapacityFailures.set(fingerprint, true)
          void feishu.sendTextRaw(
            this.chatId,
            `⚠️ 有一项内容换卡后仍超出飞书容量，写入失败(${failure.operation}, element=${failure.elementId ?? 'MISS'})；其余输出继续处理。\n${formatChatFeishuError({ ...failure, code })}`,
          )
        }
        return
      }
      turn.cardCapacityFailures.set(fingerprint, false)
    }
    turn.failureRotateCount++
    this.startMidTurnRotate(turn)
  }

  /** Open a fresh card under the **same** SDK turn number for additional
   * user guidance or Feishu's per-card size/element limit. The old card stays in the chat —
   * we flip its footer to "📨 已续至下一张卡", turn streaming off, and
   * dispose its cardkit state — but it never becomes the writable one
   * again. Turn state is reset so subsequent stream handlers wire up
   * against the new card cleanly; the still-live content is carried over
   * rather than dropped: the in-flight assistant segment (rebuilt and
   * continued) and any unfinished / failed tools (rebuildToolsOnRotate
   * moves them, file-tool batches split out), while already-finished tools stay on
   * the old card. */
  private startMidTurnRotate(turn: TurnState, opts: { userInputs?: string[]; onCardSent?: () => void } = {}): void {
    if (turn.rotating) return
    turn.assistantHold ??= 'open'
    const forSteering = opts.userInputs !== undefined
    if (forSteering) turn.outboundSeenPaths.clear()
    turn.rotateCount++
    const oldCardId = turn.cardId
    // 同步快照 tool 簿子 —— swap 会把这俩 Map 换成新的空 Map,旧对象仍被这俩
    // 引用持有(切卡 async 窗口里到达的新 tool 也继续 append 进旧 Map),
    // rebuildToolsOnRotate 用它们把"未完成/建失败"的 tool 搬到新卡。
    // assistant 段不在这里快照:它要带的是 swap 那一刻的最新全文(含切卡窗口期
    // 的 delta),所以放到 swap 时再读 —— 配合 appendAssistant onFailure 在
    // rotating 期间不 reset,这段会一直累积到 swap,窗口期的字一个不丢。
    const oldToolByUseId = turn.toolByUseId
    const oldBatches = turn.toolBatches
    let morePages = false
    const deferredWriteFailure: {
      value: { code?: number; failure?: cardkit.CardWriteFailure } | null
    } = { value: null }
    const rememberDeferredWriteFailure = (
      code?: number,
      failure?: cardkit.CardWriteFailure,
    ): void => {
      const current = deferredWriteFailure.value
      // Card writes are serialized. Preserve the first rejection as the root
      // cause: later target/duplicate errors can be cascades from an anchor
      // element that the first write failed to create.
      if (!current) {
        deferredWriteFailure.value = { code, failure }
      }
    }
    turn.rotating = (async () => {
      try {
        const card = cards.mainConversationCard({
          sessionName: this.sessionName,
          turn: this.turnCounter,
          provider: turn.provider,
          model: turn.model ?? undefined,
          effort: turn.effort ?? 'MISS',
          kind: forSteering ? 'user_steering' : 'card_full',
          userInputs: opts.userInputs ?? [],
        })
        let sendFailure: unknown
        // 中途换卡也会在群尾新增一条消息，同样要把运行中的任务行搬到新卡之后。
        const newMessageId = await withChatMessageOrder(this.chatId, async () => {
          try { await this.agentCards.prepareNewCard(this.chatId) }
          catch (error) { await this.reportBackgroundWriteFailure(error) }
          const id = await feishu.sendCard(this.chatId, card, error => { sendFailure = error })
          try { await this.agentCards.rebuildTailCard(this.chatId) }
          catch (error) { await this.reportBackgroundWriteFailure(error) }
          return id
        })
        if (!newMessageId) {
          logDiagnostic('session: mid-turn rotate sendCard failed')
          if (!forSteering && this.currentTurn === turn) {
            turn.cardRotationFailed = true
            this.stopFooterStatus(turn)
          }
          await feishu.sendTextRaw(
            this.chatId,
            `${forSteering ? '⚠️ 追加消息已交给 Agent，但新卡片发送失败。' : '⚠️ 续卡发送失败，后续内容到达时会再次尝试。'}\n${formatChatFeishuError(sendFailure)}`,
          )
          return
        }
        // The new input panel is now visible in chat. Remove its waiting
        // reactions here, without waiting for conversion/migration/old close.
        opts.onCardSent?.()
        let newCardId: string
        try { newCardId = await cardkit.convertMessageToCard(newMessageId) }
        catch (e) {
          logError('session: mid-turn rotate id_convert failed', e)
          await feishu.closeUninitializedCard(newMessageId, '⚠️ 续卡初始化失败，本卡已停用')
          if (forSteering || this.currentTurn === turn) {
            if (!forSteering) {
              turn.cardRotationFailed = true
              this.stopFooterStatus(turn)
            }
            await feishu.sendTextRaw(
              this.chatId,
              `${forSteering ? '⚠️ 追加消息已交给 Agent，但新卡片初始化失败。' : '⚠️ 续卡已发送，但 Card Kit 初始化失败；后续内容到达时会再次尝试。'}\n${formatChatFeishuError(e)}`,
            )
          }
          return
        }
        this.registerTurnPage(turn, newCardId, card, (code, failure) => {
          if (turn.rotating) {
            rememberDeferredWriteFailure(code, failure)
            return
          }
          this.onCardWriteFailure(turn, newCardId, code, failure)
        }, () => { morePages = true })
        // 先让旧卡上已经登记的 assistant raw 写入定局，再读取 deadElements、
        // 迁移失败段和 drain mathRenderInflight。rotating 期间 finalize 会早退，
        // 不会再新增旧卡 completed write；这一轮 drain 足以封住 swap 竞态。
        const oldAssistantWrites = turn.assistantWriteInflight?.get(oldCardId)
        if (oldAssistantWrites?.size) {
          await Promise.allSettled([...oldAssistantWrites])
        }
        // 同步 swap：从这一行起,后续 stream handler 看到的 turn.cardId
        // 是新卡。reset 所有 element-id 引用 (toolCount / assistantSegmentCount
        // 等),旧卡上的 element_id 在新卡里查不到,继续 PUT 会 300313。
        this.stopFooterStatus(turn)
        turn.cardId = newCardId
        turn.cardRotationFailed = false
        turn.messageId = newMessageId
        turn.toolCount = 0
        turn.toolByUseId = new Map()
        turn.toolBatches = new Map()
        turn.openBatchI = null
        // Task 工具的合并面板同样留在旧卡：沿用旧编号会写到新卡上不存在（或另一个工具）的 tool_<i>。
        turn.taskCreateI = null
        turn.taskUpdateI = null
        turn.planUpdateCount = 0
        turn.goalUpdateCount = 0
        // swap 那一刻读当前正在写的段(含切卡 async 窗口里到达的全部 delta ——
        // onFailure 在 rotating 期间不 reset,所以这段一直累积到这里)。先读后清。
        const carrySegId = turn.currentAssistantSegmentId
        const carryText = turn.currentAssistantText ?? ''
        const carryOutboundOffset = turn.currentAssistantOutboundOffset ?? 0
        const oldSegmentTexts = turn.segmentTexts
        turn.assistantSegmentCount = 0
        turn.currentAssistantSegmentId = null
        turn.currentAssistantText = ''
        turn.currentAssistantOutboundOffset = 0
        turn.segmentTexts = new Map()
        // Restore the live buffer in the same synchronous swap. Migration
        // awaits below may receive more deltas; those must append to this
        // buffer rather than be overwritten by the pre-migration snapshot.
        if (carrySegId && carryText) {
          const reSegId = cards.ELEMENTS.assistant(turn.assistantSegmentCount++)
          turn.currentAssistantSegmentId = reSegId
          turn.currentAssistantText = carryText
          turn.currentAssistantOutboundOffset = carryOutboundOffset
          turn.segmentTexts.set(reSegId, carryText)
        }
        // 渲染状态按卡隔离(review #2):旧卡的 rendered/inflight 条目原样
        // 保留(下面旧卡收尾要 drain + 跳过),新卡从零开始 —— 段 id 重编号
        // 后同名段不会被旧卡标记误伤。
        if (carryText) this.startWritingFooter(turn)
        else this.startThinkingFooter(turn)
        // 后台面板始终在计时页脚之后，普通工具和正文仍插在页脚之前。
        if (this.currentTurn === turn || !this.currentTurn && turn.turnNo === this.turnCounter) {
          this.backgroundPanel.open(turn)
          if (this.backgroundTasks.length) this.paintBackground(turn)
        }
        // 先在新卡重建实时任务总览区(紧贴 footer)。必须在 assistant/tool 重建
        // 之前 —— 后者 insert_before taskLiveAnchor(turn),live 区没建就会指向
        // 不存在的 target 而写入失败。taskLiveInserted 是 turn 级 flag,swap 不重置,
        // 新卡照搬本 turn 是否建过实时区,保证换卡后任务总览不丢;列表已清空的不建
        // 空总览,flag 随之复位。
        sessionTools.rebuildTaskLiveOnNewCard(this, turn)
        // 实时计划区同样重建(任务总览正上、顺序与首建一致)。planLiveInserted
        // 同为 turn 级 flag,swap 不重置。
        if (turn.planLiveInserted) {
          void cardkit.addElement(turn.cardId, cards.planLiveElement(turn.planSteps, turn.planExplanation, cards.ELEMENTS.planLive), {
            type: 'insert_before', targetElementId: turn.taskLiveInserted ? cards.ELEMENTS.taskBoardLive : cards.ELEMENTS.footer,
          })
        }
        // A compaction can span the rotation window. Rebuild its in-progress
        // panel on the fresh card and move the pending receipt before the end
        // event arrives; otherwise completion would PUT the disposed old card
        // and leave the visible panel stuck at "压缩中".
        for (const pending of turn.contextCompactionPending.values()) {
          if (pending.cardId !== oldCardId) continue
          pending.cardId = newCardId
          pending.created = false
          pending.createFailure = undefined
          const elementId = cards.ELEMENTS.contextCompact(pending.i)
          pending.createPromise = cardkit.addElementResult(
            newCardId,
            cards.contextCompactionElement(pending.i, pending.notice, elementId),
            {
              type: 'insert_before',
              targetElementId: sessionTools.taskLiveAnchor(turn),
            },
          ).then(result => {
            if (pending.cardId === newCardId) {
              pending.created = result.landed
              pending.createFailure = result.failure
            }
            return result.landed
          })
        }
        // 已完成但在旧卡插入失败的 assistant 段也要搬到新卡。正文现在是
        // block 完成后一次性 addElement；如果这个 addElement 撞上元素上限,
        // cardkit 会把旧元素标 dead 并触发轮转,这里负责补显示。
        for (const [segId, fullText] of oldSegmentTexts) {
          if (carrySegId && carryText && segId === carrySegId) continue
          if (!cardkit.isDeadElement(oldCardId, segId)) continue
          const ri = turn.assistantSegmentCount++
          const reSegId = cards.ELEMENTS.assistant(ri)
          turn.segmentTexts.set(reSegId, fullText)
          // 与主路径共用 checked 原文写入 + 原子公式替换；保留 task board
          // 和其他双后端轮转状态，不在这里复制一套公式事务。
          // 只排队、不等写完：swap 到工具搬完必须同步，否则这期间回来的工具结果在新旧两份簿子里都找不到，面板停在 ⏳。
          void this.addCompletedAssistantSegment(turn, reSegId, fullText)
        }
        // 新卡接手:切卡期间已经写完的那一段先入卡,工具面板排在它后面;之后的段照常定稿。
        this.releaseAssistantHold(turn)
        // 把"还在跑 / 建失败"的 tool 搬到新卡(已完成的留旧卡),Read/Edit 批次切开重建。
        sessionTools.rebuildToolsOnRotate(this, oldCardId, newCardId, oldToolByUseId, oldBatches, turn)
        // A completed tool's old-card add may still be queued at swap time.
        // Once the card id/map have switched, no new handler can enqueue to
        // the old card; drain it, then run the idempotent rebuild pass again
        // so a late rejected add is not lost from both cards.
        await cardkit.flush(oldCardId)
        sessionTools.rebuildToolsOnRotate(this, oldCardId, newCardId, oldToolByUseId, oldBatches, turn)
        // Finished output left on the old page is real pagination progress,
        // even when later tools/paragraphs happen to contain identical text.
        const carriedIds = new Set<string>([
          cards.ELEMENTS.taskBoardLive,
          cards.ELEMENTS.planLive,
          cards.ELEMENTS.backgroundTasks,
          ...[...turn.contextCompactionPending.values()].map(pending => cards.ELEMENTS.contextCompact(pending.i)),
        ])
        if (carrySegId) carriedIds.add(carrySegId)
        for (const meta of oldToolByUseId.values()) {
          if (meta.output == null) carriedIds.add(cards.ELEMENTS.tool(meta.i))
        }
        const retiredContent = cardkit.getWrittenContentElementIds(oldCardId)
          .some(id => !carriedIds.has(id))
        if (retiredContent) turn.cardCapacityFailures.clear()
        // Include queued tool/live-panel migration failures before releasing
        // the rotation lock. Keep unresolved failures until content is left
        // on an old page: a pending compaction completion may retry only after
        // this lock is released, even if its start panel migrated successfully.
        await cardkit.flush(newCardId)
        // 旧卡收尾:footer 红字 + streaming_off + dispose。放到 swap 后
        // 是因为这条链是 async,期间 cardkit 队列上还可能有 add/replace 等;
        // 让它们排在 footer 之前,视觉更连贯。
        try {
          // 旧卡 inflight 公式渲染先 drain(渲染 promise 只写捕获的
          // oldCardId,不会碰新卡)—— 不等的话下面原文 replace 会覆盖
          // 还没落地的渲染版,渲染晚到再写已被 dispose 拒绝(review #2)。
          if (!turn.filesInBackground) {
            await Promise.race([
              sessionTools.waitForImageDeliveries(turn, oldCardId),
              new Promise<void>(resolve => { turn.releaseImageWait = resolve }),
            ])
          }
          const oldInflight = turn.mathRenderInflight?.get(oldCardId)
          if (oldInflight?.size) {
            await Promise.allSettled([...oldInflight])
          }
          await cardkit.flush(oldCardId)
          // 旧卡上已完成的 assistant 段做最终替换。当前迁移中的半段尚未
          // 插入旧卡,直接跳过,避免同一段同时出现在两张卡上。已渲染段
          // 跳过 —— 原文重渲会把渲染版覆盖回 $$…$$ 降级(review #2)。
          const oldRendered = turn.mathRendered?.get(oldCardId)
          for (const [segId, fullText] of oldSegmentTexts) {
            if (carrySegId && carryText && segId === carrySegId) continue
            if (!fullText.trim()) continue
            if (cardkit.isDeadElement(oldCardId, segId)) continue
            if (oldRendered?.has(segId)) continue
            const element = this.completedAssistantElement(segId, fullText)
            if (cardkit.hasLandedContent(oldCardId, segId, element)) continue
            await cardkit.replaceElement(oldCardId, segId, element)
          }
          const compactNote = turn.contextCompactCount > 0
            ? ` · 🚨 压缩×${turn.contextCompactCount}`
            : ''
          const result = await this.settleTerminalCard(oldCardId,
            this.withModel(`📨 已续至下一张卡 ↓${compactNote}`),
            cards.streamingOffSettings({ suffix: '📨 转下一张' }),
            { footer: '下张继续 ↓', summary: '↓' })
          if (!result.ok) {
            logDiagnostic('session: rotate old-card terminal MISS')
            await feishu.sendTextRaw(
              this.chatId,
              `⚠️ 上一张对话卡未能正常关闭 (${result.detail})，本轮输出已续到新卡。\n${cardFailureDetails(result.failures)}`,
            )
          }
        } catch (e) {
          cardkit.disposeLater(oldCardId)
          logError('session: mid-turn rotate close-old failed', e)
        }
      } finally {
        turn.rotating = null
        // 没换成时旧卡接着用;续卡失败的继续攒着,等下一次换卡或收尾。
        if (!turn.cardRotationFailed) this.releaseAssistantHold(turn)
        // 新卡在 swap/rebuild 窗口里的写失败不能递归换卡；释放本轮锁后
        // 合并触发一次。若 close 已捕获 turn，则由 close 的正文保全处理。
        const deferred = deferredWriteFailure.value
        if (deferred && this.currentTurn === turn) {
          this.onCardWriteFailure(
            turn,
            turn.cardId,
            deferred.code,
            deferred.failure,
          )
        }
        // A queued burst may already have ended. Keep the full chain inside
        // the promise that close/steering is awaiting. A real failure belongs
        // to the normal recovery path above, including its no-progress guard.
        if (morePages && !deferred && !turn.rotating) {
          this.startMidTurnRotate(turn)
          await turn.rotating
        }
      }
    })()
  }

  // Stream-event handlers are intentionally SYNCHRONOUS. Every cardkit op
  // is queued (per-card Promise chain in cardkit.ts), so we fire-and-
  // forget here and rely on enqueue source order — that way no `await`
  // can yield mid-handler and let `closeTurnCard` (or another event) race
  // and mutate `this.currentTurn` underfoot.

  private addPlanSnapshotOnCurrentTurn(): void {
    const turn = this.currentTurn
    if (!turn || turn.planSteps.length === 0) return
    this.maybeMidTurnRotate()
    const cardId = turn.cardId
    const elementId = cards.ELEMENTS.planUpdate(turn.planUpdateCount++)
    void cardkit.addElement(cardId, cards.planElement(turn.planSteps, turn.planExplanation, '', elementId), {
      type: 'insert_before',
      targetElementId: sessionTools.taskLiveAnchor(turn),
    })
  }

  private addGoalUpdateOnCurrentTurn(goal: cards.ThreadGoal): void {
    const turn = this.currentTurn
    if (!turn) return
    this.maybeMidTurnRotate()
    const elementId = cards.ELEMENTS.goalUpdate(turn.goalUpdateCount++)
    void cardkit.addElement(turn.cardId, cards.goalElement(goal, elementId), {
      type: 'insert_before',
      targetElementId: sessionTools.taskLiveAnchor(turn),
    })
  }

  private addGoalClearedOnCurrentTurn(): void {
    const turn = this.currentTurn
    if (!turn) return
    this.maybeMidTurnRotate()
    const elementId = cards.ELEMENTS.goalUpdate(turn.goalUpdateCount++)
    void cardkit.addElement(turn.cardId, {
      tag: 'markdown',
      element_id: elementId,
      content: '**🎯 当前目标**\n\n已清除',
    }, {
      type: 'insert_before',
      targetElementId: sessionTools.taskLiveAnchor(turn),
    })
  }

  private handleContextCompacted(notice: ContextCompactedNotification): void {
    const receiptKeys = compactionReceiptKeys(notice)
    // Standalone `cm` owns its own status card and watcher. Even if a user
    // starts a new turn before that command finishes, its completion must not
    // leak into the new conversation card.
    if (this.manualContextCompactionPending) {
      if (receiptKeys.length > 0) {
        this.rememberContextCompactionReceipt(
          receiptKeys,
          null,
          notice.phase !== 'start',
        )
      }
      if (notice.phase !== 'start') {
        this.lastManualContextCompactionCompletedAt = Date.now()
        this.lastManualContextCompactionWasAnonymous = receiptKeys.length === 0
      }
      return
    }
    if (notice.phase === 'start') {
      this.lastManualContextCompactionWasAnonymous = false
    } else if (
      (receiptKeys.length === 0 || this.lastManualContextCompactionWasAnonymous) &&
      Date.now() - this.lastManualContextCompactionCompletedAt < ANONYMOUS_COMPACTION_DEDUPE_MS
    ) {
      return
    }

    const turn = this.currentTurn
    const itemReceiptKey = notice.itemId ? `item:${notice.itemId}` : undefined
    const turnReceiptKey = receiptKeys.find(candidate => candidate.startsWith('turn:'))
    let receiptLookupKey = itemReceiptKey ?? turnReceiptKey
    let receipt = receiptLookupKey
      ? this.contextCompactionReceipts.get(receiptLookupKey)
      : undefined
    // The generic turn notification and item notification may arrive in
    // either order. A near-simultaneous completed turn alias closes the same
    // physical event; a later explicit item remains eligible as a new one.
    if (itemReceiptKey && !receipt && notice.phase !== 'start' && turnReceiptKey) {
      const turnReceipt = this.contextCompactionReceipts.get(turnReceiptKey)
      if (
        (!turnReceipt?.hasItemAlias && turnReceipt?.completed &&
          Date.now() - turnReceipt.completedAt < ANONYMOUS_COMPACTION_DEDUPE_MS) ||
        (!turnReceipt?.hasItemAlias && turnReceipt?.completionKey &&
          turn?.contextCompactionCompleting.has(turnReceipt.completionKey))
      ) {
        receiptLookupKey = turnReceiptKey
        receipt = turnReceipt
        // Claim this explicit item as the item-side alias of the generic
        // receipt. Later distinct items in the same turn must remain new.
        turnReceipt.hasItemAlias = true
        this.contextCompactionReceipts.delete(itemReceiptKey)
        this.contextCompactionReceipts.set(itemReceiptKey, turnReceipt)
      }
    }

    if (!turn) {
      if (this.openingTurnOwner?.backendTurnStarted) {
        this.openingTurnOwner.pendingCompactions.push(notice)
        return
      }
      if (receiptKeys.length > 0) {
        this.rememberContextCompactionReceipt(receiptKeys, null, notice.phase !== 'start')
      }
      // A terminal compaction notification may legally arrive after result.
      // It carries no assistant content and needs no user action.
      return
    }

    if (receiptLookupKey && receipt?.completed) {
      return
    }
    const ownerId = this.contextCompactionOwnerId(turn)
    if (receiptLookupKey && receipt && receipt.ownerId !== ownerId) {
      this.rememberContextCompactionReceipt(receiptKeys, null, true)
      return
    }
    if (
      receiptLookupKey &&
      receipt?.completionKey &&
      turn.contextCompactionCompleting.has(receipt.completionKey)
    ) {
      return
    }
    if (
      notice.phase !== 'start' &&
      receiptKeys.length > 0 &&
      turn.contextCompactionPending.size === 0 &&
      turn.contextCompactionCompleting.has('__anonymous__')
    ) {
      return
    }
    if (
      notice.phase !== 'start' &&
      receiptKeys.length > 0 &&
      turn.contextCompactionPending.size === 0 &&
      turn.lastContextCompactionWasAnonymous &&
      Date.now() - turn.lastContextCompactionCompletedAt < ANONYMOUS_COMPACTION_DEDUPE_MS
    ) {
      return
    }

    if (notice.phase === 'start') {
      const key = compactionKey(notice)
      if (turn.contextCompactionPending.has(key) || turn.contextCompactionCompleted.has(key)) {
        return
      }
      this.startWorkingFooter(turn)
      if (turn.currentAssistantSegmentId) this.finalizeCurrentAssistantSegment()
      turn.openBatchI = null
      this.maybeMidTurnRotate()
      turn.lastContextCompactionWasAnonymous = false
      if (receiptKeys.length > 0) {
        this.rememberContextCompactionReceipt(receiptKeys, ownerId, false)
      }
      const i = turn.contextCompactCount++
      const cardId = turn.cardId
      const elementId = cards.ELEMENTS.contextCompact(i)
      const pending = {
        i,
        cardId,
        notice,
        created: false,
        createFailure: undefined as cardkit.CardWriteFailure | undefined,
        createPromise: Promise.resolve(false),
      }
      pending.createPromise = cardkit.addElementResult(
        cardId,
        cards.contextCompactionElement(i, notice, elementId),
        {
          type: 'insert_before',
          targetElementId: sessionTools.taskLiveAnchor(turn),
        },
      ).then(result => {
        if (pending.cardId === cardId) {
          pending.created = result.landed
          pending.createFailure = result.failure
        }
        return result.landed
      })
      turn.contextCompactionPending.set(key, pending)
      cardkit.patchSummaryThrottled(turn.cardId, `🚨 压缩×${turn.contextCompactCount}`)
      return
    }

    if (
      !notice.itemId &&
      !notice.turnId &&
      turn.contextCompactionCompleting.size > 0
    ) {
      return
    }
    if (
      !notice.itemId &&
      !notice.turnId &&
      turn.contextCompactionPending.size === 0 &&
      Date.now() - turn.lastContextCompactionCompletedAt < ANONYMOUS_COMPACTION_DEDUPE_MS
    ) {
      return
    }
    const explicitKey = notice.itemId || notice.turnId
    if (explicitKey && turn.contextCompactionCompleted.has(explicitKey)) {
      return
    }
    const key = notice.itemId
      ? (turn.contextCompactionPending.has(notice.itemId) ? notice.itemId : null)
      : latestPendingCompactionKey(turn)
    const pending = key ? turn.contextCompactionPending.get(key) : undefined
    const completionKey = key ?? explicitKey ?? '__anonymous__'
    if (turn.contextCompactionCompleting.has(completionKey)) {
      return
    }

    this.startWorkingFooter(turn)
    if (turn.currentAssistantSegmentId) this.finalizeCurrentAssistantSegment()
    turn.openBatchI = null
    this.maybeMidTurnRotate()
    const merged = mergeCompactionNotices(pending?.notice, notice)
    const priorEndOnlyI = turn.contextCompactionEndOnly.get(completionKey)
    const i = pending?.i ?? priorEndOnlyI ?? turn.contextCompactCount++
    if (!pending && priorEndOnlyI === undefined) {
      turn.contextCompactionEndOnly.set(completionKey, i)
    }
    turn.contextCompactionCompleting.add(completionKey)
    const completionReceiptKeys = [...new Set([
      ...compactionReceiptKeys(pending?.notice ?? {}),
      ...receiptKeys,
    ])]
    if (completionReceiptKeys.length > 0) {
      this.rememberContextCompactionReceipt(
        completionReceiptKeys,
        ownerId,
        false,
        completionKey,
      )
    }
    const elementId = cards.ELEMENTS.contextCompact(i)
    const element = cards.contextCompactionElement(i, merged, elementId)
    void (async () => {
      let landed = false
      if (!pending) {
        while (true) {
          const targetCardId = turn.cardId
          landed = await cardkit.addElementChecked(targetCardId, element, {
            type: 'insert_before',
            targetElementId: sessionTools.taskLiveAnchor(turn),
          })
          if (landed) break
          const rotation = turn.rotating
          if (rotation) {
            await rotation
            continue
          }
          if (turn.cardId !== targetCardId) continue
          break
        }
      } else {
        // A start add and rotation copy may still be in flight. Always finish
        // the latest authoritative card; a failed start is retried as an add
        // of the terminal element, not a PUT to a phantom id.
        while (true) {
          const targetCardId = pending.cardId
          await pending.createPromise
          if (pending.cardId !== targetCardId) continue
          if (pending.created) {
            landed = await cardkit.replaceElementChecked(targetCardId, elementId, element)
          } else {
            if (cardkit.isDuplicateElementFailure(
              pending.createFailure?.code,
              pending.createFailure,
            )) {
              cardkit.clearDeadElementForReconcile(targetCardId, elementId)
              landed = await cardkit.replaceElementChecked(
                targetCardId,
                elementId,
                element,
                { notifyCardFailure: false },
              )
            }
            if (!landed) {
              landed = await cardkit.addElementChecked(targetCardId, element, {
                type: 'insert_before',
                targetElementId: sessionTools.taskLiveAnchor(turn),
              })
            }
          }
          if (pending.cardId !== targetCardId) continue
          if (landed) {
            pending.created = true
            break
          }
          const rotation = turn.rotating
          if (rotation) {
            await rotation
            continue
          }
          if (pending.cardId !== targetCardId) continue
          break
        }
      }
      turn.contextCompactionCompleting.delete(completionKey)
      if (!landed) {
        logDiagnostic('session: context compaction completion write failed')
        return
      }
      if (key && turn.contextCompactionPending.get(key) === pending) {
        turn.contextCompactionPending.delete(key)
      }
      turn.contextCompactionEndOnly.delete(completionKey)
      if (completionKey !== '__anonymous__') {
        turn.contextCompactionCompleted.add(completionKey)
      }
      turn.lastContextCompactionCompletedAt = Date.now()
      turn.lastContextCompactionWasAnonymous = completionKey === '__anonymous__'
      if (completionReceiptKeys.length > 0) {
        const claimedAliases = [...this.contextCompactionReceipts.entries()]
          .filter(([, candidate]) => candidate.completionKey === completionKey)
          .map(([alias]) => alias)
        this.rememberContextCompactionReceipt(
          [...new Set([...completionReceiptKeys, ...claimedAliases])],
          null,
          true,
        )
      }
    })().catch(error => {
      turn.contextCompactionCompleting.delete(completionKey)
      logError('session: context compaction completion transaction failed', error)
    })
    cardkit.patchSummaryThrottled(turn.cardId, `🚨 压缩×${turn.contextCompactCount}`)
  }

  private contextCompactionOwnerId(turn: TurnState): number {
    const current = this.contextCompactionOwnerIds.get(turn)
    if (current !== undefined) return current
    const id = ++this.contextCompactionOwnerSequence
    this.contextCompactionOwnerIds.set(turn, id)
    return id
  }

  private rememberContextCompactionReceipt(
    keys: string[],
    ownerId: number | null,
    completed: boolean,
    completionKey?: string,
  ): void {
    const receipt = {
      ownerId: completed ? null : ownerId,
      completed,
      completedAt: completed ? Date.now() : 0,
      ...(completed || !completionKey ? {} : { completionKey }),
      hasItemAlias: keys.some(key => key.startsWith('item:')),
    }
    for (const key of keys) {
      this.contextCompactionReceipts.delete(key)
      this.contextCompactionReceipts.set(key, receipt)
    }
    while (this.contextCompactionReceipts.size > MAX_CONTEXT_COMPACTION_RECEIPTS) {
      let victim: {
        ownerId: number | null
        completed: boolean
        completedAt: number
        completionKey?: string
        hasItemAlias: boolean
      } | undefined
      for (const candidate of this.contextCompactionReceipts.values()) {
        if (candidate.completed) { victim = candidate; break }
        victim ??= candidate
      }
      if (!victim) break
      // Aliases for one receipt are an atomic tombstone. Remove all together
      // so eviction never leaves item-only or turn-only half-state behind.
      for (const [key, candidate] of this.contextCompactionReceipts) {
        if (candidate === victim) this.contextCompactionReceipts.delete(key)
      }
    }
  }

  private handleTurnPlanUpdated(update: TurnPlanUpdated): void {
    const turn = this.currentTurn
    if (!turn) {
      return
    }
    this.startWorkingFooter(turn)
    if (turn.currentAssistantSegmentId) this.finalizeCurrentAssistantSegment()
    turn.openBatchI = null
    if (!Array.isArray(update.plan)) {
      logDiagnostic('session: turn/plan/updated missing plan array')
      turn.planSteps = []
    } else {
      turn.planSteps = update.plan.map(step => ({
        step: typeof step.step === 'string' && step.step ? step.step : 'MISS',
        status: typeof step.status === 'string' && step.status ? step.status : 'MISS',
      }))
    }
    turn.planExplanation = typeof update.explanation === 'string' ? update.explanation : null
    // 实时计划区:首次 plan 更新建立(任务总览正上),之后 replace 成最新快照 ——
    // codex 的 turn/plan/updated 每次都带完整计划,这里让卡片末尾永远是最新的,
    // 与 claude 侧任务总览(taskBoardLive)常驻语义一致。timeline 快照仍照旧插入
    // (过程变更记录)。空 plan(steps 为空/畸形数组)与 timeline 快照的守卫
    // (addPlanSnapshotOnCurrentTurn 跳过空 steps)对齐:不建立也不刷掉已建立的
    // —— 否则一次空更新会把 live 面板 replace 成 '--' 占位,刷掉上一次有效计划。
    if (turn.planSteps.length > 0) {
      if (!turn.planLiveInserted) {
        // 目标锚点先于置位计算:置位后 taskLiveAnchor 会返回 plan_live 自身。
        const target = turn.taskLiveInserted ? cards.ELEMENTS.taskBoardLive : cards.ELEMENTS.footer
        turn.planLiveInserted = true
        void cardkit.addElement(turn.cardId, cards.planLiveElement(turn.planSteps, turn.planExplanation, cards.ELEMENTS.planLive), {
          type: 'insert_before', targetElementId: target,
        })
      } else {
        // The following timeline snapshot carries the plan; this is its live mirror.
        void cardkit.replaceElementChecked(turn.cardId, cards.ELEMENTS.planLive,
          cards.planLiveElement(turn.planSteps, turn.planExplanation, cards.ELEMENTS.planLive),
          { notifyCardFailure: false })
      }
    }
    this.addPlanSnapshotOnCurrentTurn()
  }

  private handlePlanDelta(delta: PlanDelta): void {
    if (typeof delta.delta !== 'string' || !delta.delta) {
      logDiagnostic('session: item/plan/delta missing delta text')
      return
    }
    if (typeof delta.itemId !== 'string' || !delta.itemId) {
      logDiagnostic('session: item/plan/delta missing itemId')
    }
  }

  private handleThreadGoalUpdated(goal: ThreadGoal): void {
    if (!goal || typeof goal.objective !== 'string') {
      logDiagnostic('session: thread/goal/updated missing objective')
      return
    }
    if (goal.tokenBudget != null && typeof goal.tokenBudget !== 'number') {
      logDiagnostic('session: thread/goal/updated invalid tokenBudget')
    }
    const previousGoal = this.currentGoal
    const currentGoal: cards.ThreadGoal = {
      objective: goal.objective,
      status: typeof goal.status === 'string' && goal.status ? goal.status : 'MISS',
      tokenBudget: typeof goal.tokenBudget === 'number'
        ? goal.tokenBudget
        : goal.tokenBudget === null
          ? null
          : Number.NaN,
      tokensUsed: typeof goal.tokensUsed === 'number' ? goal.tokensUsed : Number.NaN,
      timeUsedSeconds: typeof goal.timeUsedSeconds === 'number' ? goal.timeUsedSeconds : Number.NaN,
    }
    this.currentGoal = currentGoal
    if (
      previousGoal &&
      cards.goalDisplaySignature(previousGoal) === cards.goalDisplaySignature(currentGoal)
    ) {
      return
    }
    const turn = this.currentTurn
    if (turn) {
      this.startWorkingFooter(turn)
      if (turn.currentAssistantSegmentId) this.finalizeCurrentAssistantSegment()
      turn.openBatchI = null
    }
    this.addGoalUpdateOnCurrentTurn(currentGoal)
  }

  private handleThreadGoalCleared(): void {
    if (!this.currentGoal) return
    this.currentGoal = null
    const turn = this.currentTurn
    if (!turn) return
    this.startWorkingFooter(turn)
    if (turn.currentAssistantSegmentId) this.finalizeCurrentAssistantSegment()
    turn.openBatchI = null
    this.addGoalClearedOnCurrentTurn()
  }

  private appendAssistant(delta: string): void {
    if (!this.currentTurn) {
      // 只在合法无卡窗口缓冲:正在开卡(openingTurn),或恢复轮开卡失败后
      // 的续窗(bgResumeCardless)。其余无卡场景(被打断的轮尾、进程 kill
      // 窗口的残字、轮间游离 delta)一律丢弃 —— 缓冲下来只会被错误推送或
      // 并入下一张不相干的卡(旧代码此处直接 return 丢弃,行为一致)。
      if (this.openingTurn || this.bgResumeCardless) {
        this.orphanAssistantCurrent += delta
        if (this.bgResumeCardless) this.scanOrphanOutboundMarkers()
      }
      return
    }
    const turn = this.currentTurn
    // 第一条 assistant text_delta 到达 → footer 切到 Writing 计时。
    // 正文自身只进入内存缓冲,等 agentMessage completed 后一次性插入卡片。
    this.startWritingFooter(turn)
    if (!turn.currentAssistantSegmentId) {
      // New assistant segment opens a visual break — any prior file-tool run
      // is now visually separated from future calls, so close the batch
      // window. Future file-tool calls will start a fresh batch at a new i.
      turn.openBatchI = null
      // Pre-empt the 300305 component-count cliff (which Card Kit may wrap
      // inside a generic 300315 add failure) —
      // if the card's element count is approaching Feishu's cap, fire-and-
      // forget kick off a mid-turn rotation onto a fresh card before this
      // buffered segment is eventually inserted. The rotation handler resets
      // turn state once the new card is up so subsequent stream handlers see
      // the new cardId.
      this.maybeMidTurnRotate()
      const i = turn.assistantSegmentCount++
      const segId = cards.ELEMENTS.assistant(i)
      turn.currentAssistantSegmentId = segId
      turn.currentAssistantText = ''
      turn.currentAssistantOutboundOffset = 0
    }
    if (turn.assistantHold === 'ended') {
      // 换卡期间上一段已写完、又来了新的一段:空一行接着攒。上一段里的文件标记都已发出。
      turn.assistantHold = 'open'
      turn.currentAssistantText = `${turn.currentAssistantText.trimEnd()}\n\n`
      turn.currentAssistantOutboundOffset = turn.currentAssistantText.length
    }
    turn.currentAssistantText += delta
    const segId = turn.currentAssistantSegmentId
    if (!segId) return
    turn.segmentTexts.set(segId, turn.currentAssistantText)
    this.processIncrementalOutboundMarkers(turn)
    // Chat-list preview: head of the latest assistant text (~40 chars —
    // 开头即主题,流式期间稳定不闪;尾部截断会把 markdown 语法尾巴糊进列表行)。
    // Feishu truncates anyway. patchSummaryThrottled is rate-limited on its own.
    // Only the head is shown, so only a bounded head is sanitized: cleaning the whole
    // segment for every delta is quadratic and blocks the loop on long replies.
    const head = this.cleanAssistantTextForDisplay(turn.currentAssistantText.slice(0, SUMMARY_SOURCE_CHARS)).slice(0, 40)
    if (!turn.agentNoticePush) cardkit.patchSummaryThrottled(turn.cardId, head)
  }

  /** 取走并清空孤儿 assistant 缓冲(定稿段 + 未定稿尾段,空行分隔)。 */
  private takeOrphanAssistantText(): string {
    const parts = [...this.orphanAssistantSegments]
    if (this.orphanAssistantCurrent.trim()) parts.push(this.orphanAssistantCurrent)
    this.orphanAssistantSegments = []
    this.orphanOutboundScannedCount = 0
    this.orphanAssistantCurrent = ''
    this.orphanAssistantOutboundOffset = 0
    this.orphanOutboundSeenPaths.clear()
    return parts.join('\n\n').trim()
  }

  /** 丢弃孤儿缓冲并复位 cardless 续窗标记 —— 用户主动作废(打断/停止/重启)
   *  或进程被替换时调用,内容随轮作废不兜底。 */
  private discardOrphanAssistant(): void {
    this.orphanAssistantSegments = []
    this.orphanOutboundScannedCount = 0
    this.orphanAssistantCurrent = ''
    this.orphanAssistantOutboundOffset = 0
    this.orphanOutboundSeenPaths.clear()
    this.bgResumeCardless = false
  }

  /** 无卡续窗或纯文本兜底收尾时，按增量游标立即触发孤儿缓冲里新闭合的 [[send: ...]]。 */
  private scanOrphanOutboundMarkers(): void {
    while (this.orphanOutboundScannedCount < this.orphanAssistantSegments.length) {
      const seg = this.orphanAssistantSegments[this.orphanOutboundScannedCount++]!
      for (const path of new Set(extractSendMarkerPaths(seg))) {
        this.sendOutboundPath(path, 'send marker')
      }
      this.orphanOutboundSeenPaths.clear()
    }
    if (!this.orphanAssistantCurrent) return
    const { paths, nextOffset } = scanSendMarkerPaths(this.orphanAssistantCurrent, this.orphanAssistantOutboundOffset)
    this.orphanAssistantOutboundOffset = nextOffset
    for (const path of paths) {
      const normalized = normalizeOutboundPath(path.trim())
      if (!normalized || this.orphanOutboundSeenPaths.has(normalized)) continue
      this.orphanOutboundSeenPaths.add(normalized)
      this.sendOutboundPath(path, 'send marker')
    }
  }

  /** 无卡兜底:孤儿正文以纯文本消息推进聊天 —— 宁可丢排版,不可丢内容。
   *  带通知标签时文字放在首行:手机通知显示的是消息开头。 */
  private async flushOrphanAssistantToChat(_reason: string): Promise<CardlessReport | null> {
    this.scanOrphanOutboundMarkers()
    const text = this.takeOrphanAssistantText()
    if (!text) return null
    const display = this.cleanAssistantTextForDisplay(text).trim()
    const notice = agentNoticeText(text)
    if (!display && !notice) return null
    const messageId = await feishu.sendText(this.chatId, [
      ...(notice ? [cards.urgentPreview(this.sessionName, clipNotice(notice))] : []),
      ...(display ? [`📄 后台轮输出(未能建卡,纯文本兜底):\n\n${display}`] : []),
    ].join('\n'))
    return messageId ? { messageId, notice: notice !== undefined } : null
  }

  private completedAssistantElement(segId: string, text: string): object {
    const notice = noticeLineText(text)
    if (notice) return cards.agentNoticeElement(notice, segId)
    if (mathRender.hasMathSpans(text)) {
      return this.mathAssistantContainer(segId, [{ type: 'markdown', text }])
    }
    return {
      tag: 'markdown',
      element_id: segId,
      content: this.cleanAssistantTextForDisplay(text).trim() || ' ',
    }
  }

  /** 公式段从 raw 到 rendered 始终保持同一个顶层 column_set tag；内部
   *  children 严格按源码顺序交错 markdown/img。这样一次 checked PUT 就能
   *  原子完成 A→公式→B→公式→C，不再把所有图片堆到整段末尾。 */
  private mathAssistantContainer(segId: string, blocks: mathRender.RenderedMathBlock[]): object {
    const elements = blocks.map(block => block.type === 'markdown'
      ? {
          tag: 'markdown',
          content: this.cleanAssistantTextForDisplay(block.text).trim() || ' ',
        }
      : { ...block.element })
    return {
      tag: 'column_set',
      element_id: segId,
      flex_mode: 'none',
      columns: [{
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: elements.length ? elements : [{ tag: 'markdown', content: ' ' }],
      }],
    }
  }

  /** 把 raw column_set 原子替换成严格原位交错的 markdown/image 子元素链。
   *  cardId 是调度时捕获的快照，不能在异步渲染后读取 turn.cardId。公式增强
   *  失败不触发整卡轮转：raw LaTeX 已经可见，保留它并暴露日志即可。 */
  private async replaceSegmentWithMathImgs(turn: TurnState, cardId: string, segId: string, text: string): Promise<void> {
    const rendered = await mathRender.renderMathInText(text)
    const okReplace = await cardkit.replaceElementChecked(
      cardId,
      segId,
      this.mathAssistantContainer(segId, rendered.blocks),
      { notifyCardFailure: false },
    )
    if (!okReplace) {
      return
    }

    turn.mathRendered ??= new Map()
    turn.mathRendered.get(cardId) ?? (turn.mathRendered.set(cardId, new Set()), undefined)
    turn.mathRendered.get(cardId)!.add(segId)
  }

  private addCompletedAssistantSegment(turn: TurnState, segId: string, text: string): Promise<boolean> {
    // 先确认原文容器真实落地，再启动公式渲染。checked 写入与公式 promise
    // 都按 cardId 分组登记，close 会依次 drain，避免幽灵元素和 dispose 竞态。
    const cardId = turn.cardId
    const targetElementId = sessionTools.taskLiveAnchor(turn)
    const write = (async (): Promise<boolean> => {
      const added = await cardkit.addElementResult(
        cardId,
        this.completedAssistantElement(segId, text),
        { type: 'insert_before', targetElementId },
      )
      if (!added.landed) {
        if (added.failure) logDiagnostic('session: assistant text write failed')
        return false
      }

      if (!noticeLineText(text) && mathRender.hasMathSpans(text)) {
        const rp = this.replaceSegmentWithMathImgs(turn, cardId, segId, text)
          .catch(e => logError('session: math render failed', e))
        turn.mathRenderInflight ??= new Map()
        turn.mathRenderInflight.get(cardId) ?? (turn.mathRenderInflight.set(cardId, new Set()), undefined)
        turn.mathRenderInflight.get(cardId)!.add(rp)
        void rp.finally(() => turn.mathRenderInflight?.get(cardId)?.delete(rp))
      }
      return true
    })()
    turn.assistantWriteInflight ??= new Map()
    turn.assistantWriteInflight.get(cardId) ?? (turn.assistantWriteInflight.set(cardId, new Set()), undefined)
    turn.assistantWriteInflight.get(cardId)!.add(write)
    void write.finally(() => turn.assistantWriteInflight?.get(cardId)?.delete(write))
    return write
  }

  /** CardKit 正文写入失败时显式保全完整回复；不伪装卡片成功。 */
  private async sendAssistantTextFallback(text: string, reason: string): Promise<void> {
    const notice = noticeLineText(text)
    const raw = notice ? `🔔 ${notice}` : text.trim()
    if (!raw) return
    const message = `⚠️ 对话卡片正文写入失败(${reason}),以下为 agent 原始回复:\n\n${raw}`
    const sent = await feishu.sendText(this.chatId, message)
    if (!sent) {
      logDiagnostic('session: assistant text preservation failed')
    }
  }

  /** 收尾当前 assistant 段:正文不再逐字流式输出,只在完整段收到后
   * 一次性插入静态 markdown,然后清空段游标。 */
  finalizeCurrentAssistantSegment(): void {
    const turn = this.currentTurn
    if (!turn) {
      // 无卡窗口的段边界:当前孤儿段定稿进列表,flush 时段间以空行分隔。
      if (this.bgResumeCardless) this.scanOrphanOutboundMarkers()
      if (this.orphanAssistantCurrent.trim()) {
        this.orphanAssistantSegments.push(this.orphanAssistantCurrent)
        if (this.bgResumeCardless) this.orphanOutboundScannedCount++
      }
      this.orphanAssistantCurrent = ''
      this.orphanAssistantOutboundOffset = 0
      this.orphanOutboundSeenPaths.clear()
      return
    }
    // 本段已由增量游标扫完：即便下方因 rotating 暂缓落卡，也要在段边界清掉同段去重集，
    // 让后续段落（如后台任务继续占着回合、工具重生成或追加问答后再次输出同一路径）的新标记立即发送。
    turn.outboundSeenPaths.clear()
    if (turn.cardRotationFailed) this.maybeMidTurnRotate()
    if (turn.assistantHold) {
      // 正在切卡、新卡还没接手:正文留在缓冲里,swap 时带到新卡;这里只记下这一段已经写完。
      // 通知不等新卡:标签现在就取走,免得和后面的段混在一起。
      if (!turn.currentAssistantSegmentId) return
      turn.assistantHold = 'ended'
      this.takeAgentNotice(turn)
      return
    }
    this.completeAssistantSegment(turn)
  }

  /** 当前段已写完:入卡;写了内容才把页脚切回 Working。 */
  private completeAssistantSegment(turn: TurnState): void {
    if (this.writeAssistantSegment(turn).length) this.startWorkingFooter(turn)
  }

  /** 写完的一段入卡,清空段游标。正文一块，通知标签换成的通知框各占一块，紧跟在它那段正文后面；
   * 空白的不建元素，收尾重绘也跳过。 */
  private writeAssistantSegment(turn: TurnState): Array<{ segId: string; text: string; landed: Promise<boolean> }> {
    const text = this.takeAgentNotice(turn)
    const notices = turn.pendingNotices ?? []
    turn.pendingNotices = undefined
    const parts: string[] = []
    let from = 0
    for (const notice of notices) {
      parts.push(text.slice(from, notice.at), agentNoticeTag(notice.text))
      from = notice.at
    }
    parts.push(text.slice(from))
    let ownId = turn.currentAssistantSegmentId
    const writes = parts.filter(part => part.trim()).map(part => {
      const segId = ownId ?? cards.ELEMENTS.assistant(turn.assistantSegmentCount++)
      ownId = null
      turn.segmentTexts.set(segId, part)
      return { segId, text: part, landed: this.addCompletedAssistantSegment(turn, segId, part) }
    })
    turn.currentAssistantSegmentId = null
    turn.currentAssistantText = ''
    turn.currentAssistantOutboundOffset = 0
    return writes
  }

  /** 换卡结束后恢复正常入卡;期间已经写完的那一段现在补上。 */
  private releaseAssistantHold(turn: TurnState): void {
    const ended = turn.assistantHold === 'ended'
    turn.assistantHold = undefined
    if (ended) this.completeAssistantSegment(turn)
  }

  /** 当前段写完时取走其中的通知标签：文字去推送，同时留一个通知框等着入卡。返回不含标签的正文。 */
  private takeAgentNotice(turn: TurnState): string {
    const text = turn.currentAssistantText
    const notice = agentNoticeText(text)
    const shown = stripAgentNotices(text)
    if (notice) {
      this.queueAgentNotice(turn, clipNotice(notice))
      // 换卡期间后面的段接在这一段后面，接之前会裁掉段尾空白，位置按裁过的算。
      ;(turn.pendingNotices ??= []).push({ at: shown.trimEnd().length, text: notice })
    }
    turn.currentAssistantText = shown
    if (turn.currentAssistantSegmentId) turn.segmentTexts.set(turn.currentAssistantSegmentId, shown)
    return shown
  }

  /** 按段内增量游标扫描新闭合的 [[send: /abs/path]] 标记，一旦输出完整的闭合标记即刻触发发送，
   * 不必等待当前回合或后台等待任务结束。正文保留原标记不改，让用户知道触发了哪个文件路径。 */
  private processIncrementalOutboundMarkers(turn: TurnState): void {
    const { paths, nextOffset } = scanSendMarkerPaths(
      turn.currentAssistantText,
      turn.currentAssistantOutboundOffset ?? 0,
    )
    turn.currentAssistantOutboundOffset = nextOffset
    for (const path of paths) {
      this.sendOutboundPath(path, 'send marker')
    }
  }

  private cleanAssistantTextForDisplay(text: string): string {
    // sanitize 把外链图片降级、HTML 实体转义 —— LLM 正文里出现 ![alt](url)
    // 会让该 assistant 段 CardKit 更新失败(ErrCode 200570),必须先清掉。
    return cards.sanitizeMarkdownForCardKit(stripAgentNotices(text))
  }

  sendOutboundPath(rawPath: string, _source: string): void {
    // 归一化 MSYS/Git Bash 风格路径(/c/Users/... → C:\Users\...);否则
    // Windows 上 statSync 把 /c 当成当前盘根下的相对路径,stat 成
    // C:\c\Users\... 而 ENOENT。
    const p = normalizeOutboundPath(rawPath.trim())
    if (!p) return
    const turn = this.currentTurn
    if (turn?.outboundSeenPaths.has(p)) return
    turn?.outboundSeenPaths.add(p)
    if (!isAbsolute(p)) {
      return
    }
    try {
      const stats = statSync(p)
      if (!stats.isFile()) throw new Error(`路径不是普通文件：${p}`)
      // 只防误发、不是安全边界：Agent 有 shell，本就能读取并打印配置。软链接按指向的文件比较。
      if (isLodestarConfigFile(p)) {
        logDiagnostic('session: config file delivery refused')
        void feishu.sendText(this.chatId, '❌ 不交付 Lodestar 配置文件（含飞书与中转站密钥）')
        return
      }
      // The boundary is inclusive: exactly 30 MiB still uses chat attachments.
      if (stats.size <= feishu.MAX_UPLOAD_BYTES) {
        // 📎 counts delivered files, as for Drive files and generated images: only an
        // attachment that reached the chat; uploadAndSend reports its own failures.
        // The turn close waits for these uploads; stop lets them finish, kill/restart/disband cancel them.
        if (!turn) {
          void feishu.uploadAndSend(this.chatId, p)
          return
        }
        if (!turn.chatAttachments) {
          turn.chatAttachments = this.createChatAttachmentsForTurn()
          this.fileDeliveries.add(turn.chatAttachments)
        }
        turn.chatAttachments.add(p)
        return
      }
      if (!turn) throw new Error('当前没有可关联的交付轮次')
      let delivery = turn.driveDeliveries?.at(-1)
      if (!delivery || delivery.closed) {
        delivery = this.createFileDeliveryForTurn(turn)
        ;(turn.driveDeliveries ??= []).push(delivery)
        this.fileDeliveries.add(delivery)
      }
      delivery.add(p)
    } catch (error) {
      logError('session: file delivery rejected', error)
      void feishu.sendText(this.chatId, `❌ 文件交付失败：${messageOf(error)}`)
    }
  }

  createFileDeliveryForTurn(turn: TurnState) {
    return createFileDelivery({
      chatId: this.chatId,
      // A backend-started turn (⏰ wake-up, background resume, after a daemon restart)
      // has no sender of its own: like the phone push, fall back to the latest
      // sender, then to the chat's last real user message (read live, never persisted).
      managerOpenId: turn.userOpenId || this.lastUserOpenId,
      lookupManagerOpenId: () => this.lastMessageSender(),
      projectName: this.sessionName,
      createdAt: Date.now(),
    })
  }

  createChatAttachmentsForTurn(): ChatAttachmentHandle {
    return createChatAttachmentDelivery(this.chatId, unsent => {
      void this.announceFileCancellation(unsent).catch(error => logError('session: file cancellation notice failed', error))
    })
  }

  /** Start or switch the turn footer phase. It lives in the stable footer
   * element and uses replaceElement so status updates appear immediately
   * instead of invoking Feishu's typewriter. */
  private startFooterStatus(turn: TurnState, status: string): void {
    // 续卡失败时暂停定时刷新；后续真实内容触发重试，成功后恢复。
    if (turn.cardRotationFailed) return
    // 补写正文、换卡都会重设页脚，保留原生重试和休眠状态。
    const request = turn.provider === 'codex' ? this.proc?.codexRequestRetry : null
    if (request) status = codexRequestRetryLabel(request)
    if (turn.sleeping) status = turn.sleeping.status
    const retry = turn.provider === 'codex' ? this.proc?.turnRetry : null
    if (retry) {
      const reason = retry.reason === 'stream_disconnected' ? '连接中断'
        : retry.reason === 'compact_connection_failed' ? '压缩连接中断'
        : retry.reason === 'transient_error' ? '服务暂时异常' : '模型满载'
      status = retry.reason === 'quota' ? `⏳ ${retry.message}` : retry.phase === 'waiting'
        ? `⏳ ${reason} · ${retry.delayMs / 1000}s 后重试 #${retry.attempt}`
        : `⏳ ${reason} · 正在重试 #${retry.attempt}`
    }
    if (turn.footerStatusLabel === status) return
    this.stopFooterStatus(turn)
    turn.footerStatusLabel = status
    turn.footerStatusStartedAt = Date.now()
    // footer 显示「状态词 + 耗时」(见 cards/background.ts liveElapsed)。
    // bucket 只在档位边界 push;second 固定 1s。
    const render = (): void => {
      if (turn.footerStatusLabel !== status) return
      const cardId = turn.cardId
      // Slow requests/retries must not build a queue of obsolete clock ticks.
      // Phase changes share this gate; terminal writes bypass it and stay checked.
      if (turn.footerStatusWriteCardId === cardId) {
        turn.footerStatusPendingRender = render
        return
      }
      turn.footerStatusPendingRender = undefined
      const { label } = liveElapsed(Date.now() - turn.footerStatusStartedAt, liveElapsedMode())
      const thinking = status === FOOTER_THINKING_PREFIX ? this.proc?.lastThinkingTokens : null
      const progress = typeof thinking === 'number' ? ` · 约 ${thinking} tokens` : ''
      turn.footerStatusWriteCardId = cardId
      void this.replaceFooterContent(cardId, this.withModel(`${status}${progress} (${label})`)).then(result => {
        if (turn.footerStatusWriteCardId === cardId) turn.footerStatusWriteCardId = undefined
        if (turn.cardId !== cardId || turn.footerStatusLabel === null) return
        if (result.landed) {
          const latest = turn.footerStatusPendingRender
          turn.footerStatusPendingRender = undefined
          latest?.()
          return
        }
        turn.footerStatusFailedCardId = cardId
        if (turn.footerStatusHandle) clearTimeout(turn.footerStatusHandle)
        turn.footerStatusHandle = null
        const latest = turn.footerStatusPendingRender
        turn.footerStatusPendingRender = undefined
        if (turn.footerStatusLabel !== status) latest?.()
      })
    }
    const scheduleNext = (): void => {
      if (turn.footerStatusLabel !== status || turn.footerStatusFailedCardId === turn.cardId) return
      const { nextDelayMs } = liveElapsed(Date.now() - turn.footerStatusStartedAt, liveElapsedMode())
      turn.footerStatusHandle = setTimeout(() => { render(); scheduleNext() }, Math.max(1, Math.ceil(nextDelayMs)))
    }
    render()
    scheduleNext()
  }

  startThinkingFooter(turn: TurnState): void {
    this.startFooterStatus(turn, FOOTER_THINKING_PREFIX)
  }

  startWritingFooter(turn: TurnState): void {
    this.startFooterStatus(turn, FOOTER_WRITING)
  }

  startWorkingFooter(turn: TurnState): void {
    this.startFooterStatus(turn, FOOTER_WORKING)
  }

  stopFooterStatus(turn: TurnState | null): void {
    if (!turn) return
    if (turn.footerStatusHandle) clearTimeout(turn.footerStatusHandle)
    turn.footerStatusHandle = null
    turn.footerStatusStartedAt = 0
    turn.footerStatusLabel = null
    turn.footerStatusPendingRender = undefined
  }

  /** 页脚只显示当前来源额度；Codex 刷新失败时按原格式展示同账号缓存。 */
  private async footerUsageSuffix(
    provider: AgentProvider,
    proc: AgentProcess | null,
    selectedTokenSourceId: string | null,
    ts: TokenSource | undefined,
    cachedCodexUsage: ReturnType<typeof captureCodexUsageCache> | null,
    model: string | null,
  ): Promise<string> {
    if (selectedTokenSourceId && (!ts || !ts.enabled || ts.agent !== provider)) return '  |  额度 MISS'
    if (ts?.agent === provider && ts.enabled && (provider === 'claude' || provider === 'dsh' || provider === 'agy' || ts.codexApiProvider)) {
      // Antigravity 的后台额度每 5 分钟才读一次（每次要起一个 agy 进程）：一轮结束后补读一次（60 秒内至多一次），
      // 供 hi、单聊面板与下一轮 footer 使用；这一次 footer 只读缓存，不等它。
      if (ts.kind === 'agy') refreshTokenSourceUsageSoon(ts)
      const snap = await ts.readUsage()
      if (snap.state === 'ok' && snap.kind !== 'balance' && ts.kind === 'agy') {
        // 同组模型共用 5h 与周额度：只显示当前模型所在组的窗口；认不出所在组时为 MISS，不拿别组的额度充数。
        const windows = agyModelUsageWindows(snap, { id: model ?? '', display: model ? tokenSourceRuntimeModel(ts, model)?.display : null })
        const credits = snap.credits !== undefined ? codexCreditsSummary(snap.credits) : null
        return (windows ? this.fmtDualWindowSuffix(windows.fiveHour, windows.weekly) : '  |  额度 MISS')
          + (credits ? ` · ${credits}` : '')
      }
      if (snap.state === 'ok' && snap.kind !== 'balance') {
        const fiveHour = snap.windows.find(w => w.kind === 'fiveHour')
        if (ts.kind === 'claude-subscription' || ts.kind === 'reclaude') {
          const weekly = claudeWeeklyUsageWindow(snap, model)
          const missing = { percent: null, resetsAt: null }
          // 没有 5h 窗口表示该账号已取消 5 小时限额：不补 MISS，只显示周额度。
          return this.fmtDualWindowSuffix(fiveHour ?? null, weekly ?? missing)
        }
        const weekly = snap.windows.find(w => w.kind === 'weekly')
        if (fiveHour || weekly) return this.fmtDualWindowSuffix(fiveHour ?? null, weekly ?? null)
      }
      return `  |  ${cards.unifiedUsageSummary(snap)}`
    }
    if (provider === 'codex') {
      const cache = cachedCodexUsage ?? (proc?.provider === 'codex' ? captureCodexUsageCache(processCodexAccount(proc)) : null)
      if (!cache) return '  |  额度 MISS'
      // The result may arrive before the native quota signal has been read.
      // Await a bounded same-account live read before formatting the final
      // footer; stopped/replaced processes keep the captured account cache.
      if (proc?.isAlive() && boundCodexAccount(proc) === cache.accountId) {
        await waitForLiveCodexUsage(cache.accountId)
      }
      const u = cache.read()
      if (!u) return '  |  额度 MISS'
      const credits = codexCreditsSummary(u.credits)
      return this.fmtDualWindowSuffix(u.fiveHour, u.weekly) + (credits ? ` · ${credits}` : '')
    }
    return '  |  额度 MISS'
  }

  /** 沿用原紧凑窗口格式：4.1h·7%·[6.9d·17%]；不添加周期标签或“已用”等文字。 */
  private fmtDualWindowSuffix(
    fiveHour: { percent: number | null; resetsAt: Date | null } | null,
    weekly: { percent: number | null; resetsAt: Date | null } | null,
  ): string {
    const segment = (window: { percent: number | null; resetsAt: Date | null } | null): string | null => {
      if (!window) return null
      if (window.percent == null) return 'MISS'
      const reset = window.resetsAt && window.resetsAt.getTime() > Date.now() ? cards.fmtResetIn(window.resetsAt) : ''
      const percent = `${Math.round(window.percent)}%`
      return reset ? `${reset}·${percent}` : percent
    }
    const five = segment(fiveHour)
    const week = segment(weekly)
    if (five && week) return `  |  ${five}·[${week}]`
    if (five) return `  |  ${five}`
    if (week) return `  |  [${week}]`
    return '  |  额度 MISS'
  }

  private waitForTurnCloses(): Promise<void> {
    const closes = [...this.turnCloseInflight]
    if (closes.length === 0) return Promise.resolve()
    return Promise.allSettled(closes).then(results => {
      const errors = results
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map(result => result.reason)
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1) {
        throw new AggregateError(errors, `turn close failed: ${errors.map(messageOf).join('; ')}`)
      }
    })
  }

  private releaseTurnCloseReactions(snapshot: TurnCloseSnapshot): void {
    for (const [msgId, rid] of [
      ...snapshot.currentBatchReactionIds.entries(),
      ...snapshot.pendingReactionIds.entries(),
    ]) {
      if (rid) void feishu.deleteReaction(msgId, rid)
    }
  }

  /** 群已不存在（stop 的 `chatGone`）：本轮卡片写不进去，不收尾，只停 footer 计时并丢掉卡片记账；在途的写入自行结束。 */
  private dropTurnCardLocally(): void {
    const turn = this.currentTurn
    if (!turn) return
    this.currentTurn = null
    sessionTools.finishTurnTaskList(this, turn.provider)
    this.stopFooterStatus(turn)
    if (turn.agentNoticeTimer) clearTimeout(turn.agentNoticeTimer)
    for (const delivery of turn.driveDeliveries ?? []) this.fileDeliveries.delete(delivery)
    void cardkit.dispose(turn.cardId).catch(error => logError('session: gone chat card dispose failed', error))
  }

  closeTurnCard(
    suffix?: string,
    opts: { forcePush?: boolean; hasFreshResult?: boolean; unsubmitted?: boolean; filesInBackground?: boolean } = {},
  ): Promise<void> {
    // CRITICAL: capture-and-null in a single synchronous block at entry
    // so a parallel `closeTurnCard` (e.g. result event firing while
    // onUserMessage is awaiting an interrupt) can't double-process the
    // same turn — second caller observes null and bails. The promised
    // sync-handler invariant only protects callers that take the turn
    // off the table BEFORE their first await.
    const turn = this.currentTurn
    if (!turn) return this.waitForTurnCloses()
    if (this.steeringBoundary?.turn === turn) this.steeringBoundary.start()
    // A terminal label (including a queued-input handoff or Agent error) only
    // describes the conversation card. Admitted uploads keep their turn owner
    // and finish below; kill/restart cancel them through the session registry.
    if (!suffix && turn.cardRotationFailed) this.maybeMidTurnRotate()
    sessionAsk.dropOpenRequests(this)
    this.stopBackgroundRefresh()
    if (this.backgroundTasks.length) {
      this.backgroundPanel.observe(this.backgroundTasks, turn)
      void this.refreshBackgroundCardFull(turn).catch(error => this.reportBackgroundWriteFailure(error))
    }
    this.currentTurn = null
    if (!opts.unsubmitted) sessionTools.finishTurnTaskList(this, turn.provider)
    else this.taskTouchedBeforeCard = false
    this.stopFooterStatus(turn)
    // 还没推送的通知标签由收尾推送，打断、出错、退出的作废。
    if (turn.agentNoticeTimer) clearTimeout(turn.agentNoticeTimer)
    if (!endsNormally(suffix)) turn.agentNotice = undefined
    const proc = this.proc
    const snapshot: TurnCloseSnapshot = {
      previousNotice: turn.trigger === 'bg_task_resume' ? this.closingNotice : undefined,
      // Start on this turn's process, before an upload, rotation or account
      // refresh can let a later turn launch more work. Urgent previews stay literal.
      workload: !suffix && !turn.agentNotice ? this.workload() : undefined,
      trackedBackground: this.activeBackgroundProcesses(),
      turn,
      lastUserOpenId: this.lastUserOpenId,
      proc,
      contextTokens: this.currentContextTokens(proc),
      contextLimit: this.contextLimitForDisplay(proc),
      lastTurnDelta: this.lastTurnDelta ? { ...this.lastTurnDelta } : null,
      lastTurnUsage: this.lastTurnUsage ? { ...this.lastTurnUsage } : null,
      tokenSourceId: this.selectedTokenSourceId,
      tokenSource: proc?.provider === 'codex'
        ? getTokenSourceForAccount(proc.tokenSourceId ?? this.selectedTokenSourceId, processCodexAccount(proc))
        : proc?.provider === 'claude' && proc.tokenSourceId === 'claude-sub' && processClaudeAccount(proc)
          ? getTokenSourceForAccount('claude-sub', processClaudeAccount(proc)!)
        : this.currentTokenSource(),
      codexUsage: proc?.provider === 'codex' && !getTokenSource(proc.tokenSourceId)?.codexApiProvider
        ? captureCodexUsageCache(processCodexAccount(proc)) : null,
      currentBatchReactionIds: this.currentBatchReactionIds,
      pendingReactionIds: this.pendingReactionIds,
    }
    // Ownership of reactions transfers with the captured turn. New input can
    // now populate fresh maps while this close awaits rotation/CardKit/usage.
    this.currentBatchReactionIds = new Map()
    this.pendingReactionIds = new Map()
    if (opts.filesInBackground) {
      turn.filesInBackground = true
      turn.releaseImageWait?.()
      // 登记进来，kill、重启和停机取消后仍会等它说完哪些没发出。
      this.trackTurnClose(this.finishTurnFiles(turn))
    }
    const close = this.finishTurnCardClose(snapshot, suffix, opts)
      .finally(() => this.releaseTurnCloseReactions(snapshot))
    // 后台进程刚启动就结束时，两张卡可能同时收尾。前一张多写了后台面板，
    // 防止恢复轮的完成通知先于启动通知。没有通知或尚在传文件的轮次不挡后续通知。
    if (turn.agentNotice && !turn.chatAttachments && !turn.driveDeliveries?.length && !turn.imageDeliveryInflight?.size) {
      this.closingNotice = close
      const clear = () => { if (this.closingNotice === close) this.closingNotice = undefined }
      void close.then(clear, clear)
    }
    this.trackTurnClose(close)
    return close
  }

  private trackTurnClose(close: Promise<void>): void {
    this.turnCloseInflight.add(close)
    const done = (): void => { this.turnCloseInflight.delete(close) }
    void close.then(done, done)
  }

  /** 等本轮的生图、聊天附件和云空间文件都有结果（发出、失败或取消）。 */
  private async finishTurnFiles(turn: TurnState): Promise<void> {
    await sessionTools.waitForImageDeliveries(turn)
    if (turn.cancelledImages?.length) {
      void this.announceFileCancellation(turn.cancelledImages).catch(error => logError('session: file cancellation notice failed', error))
    }
    // Chat attachments settle here as Drive files do below: 📎 counts only what reached the chat.
    if (turn.chatAttachments) {
      try {
        for (const path of await turn.chatAttachments.finish()) turn.outboundSentPaths.add(path)
      } catch (error) {
        logError('session: chat attachment close failed', error)
        await feishu.sendTextRaw(this.chatId, `❌ 文件交付收尾失败：${messageOf(error)}`)
      } finally {
        this.fileDeliveries.delete(turn.chatAttachments)
      }
    }
    for (const delivery of turn.driveDeliveries ?? []) {
      try {
        for (const path of await delivery.finish()) turn.outboundSentPaths.add(path)
      } catch (error) {
        logError('session: file delivery close failed', error)
        await feishu.sendTextRaw(this.chatId, `❌ 文件交付收尾失败：${messageOf(error)}`)
      } finally {
        this.fileDeliveries.delete(delivery)
      }
    }
  }

  private async finishTurnCardClose(
    snapshot: TurnCloseSnapshot,
    suffix?: string,
    opts: { forcePush?: boolean; hasFreshResult?: boolean } = {},
  ): Promise<void> {
    const { turn } = snapshot
    if (turn.steeringInflight?.size) await Promise.all([...turn.steeringInflight])
    // 竞态修复:mid-turn rotation 的 swap 阶段(sendCard / id_convert 的 await
    // 之后,见 startMidTurnRotate)会切 turn.cardId 到新卡并 startWritingFooter
    // 重启一个 footer 计时 interval。若 result 在那个 await 窗口里抢先到达,
    // 本函数会先终态化旧卡、置 currentTurn=null,随后 swap 才重启 interval ——
    // 该 interval 再没有路径会 stop(closeTurnCard 只跑一次;stop/kill/exit 的
    // stopFooterStatus(this.currentTurn) 拿到的是 null),新卡 footer 一直计时。
    // 首 turn 长输出触发 rotation 时必现(2026-06-26 turn=1 计时不止)。等
    // rotating 落定后再终态化:turn.cardId 此时是新卡,再 stop 一次清掉 swap
    // 重启的 interval,终态 footer 也写在新卡上。
    if (turn.rotating) await turn.rotating
    // A missing block-stop, or deltas buffered during migration, can leave
    // the final paragraph unqueued. This turn no longer owns currentTurn, so
    // the normal write callback cannot start a rotation on its behalf.
    if (!suffix && !this.currentTurn && !turn.cardRotationFailed && turn.turnNo === this.turnCounter
      && turn.currentAssistantSegmentId && stripAgentNotices(turn.currentAssistantText).trim()
      && cardkit.needsPageForFinalElement(turn.cardId,
        this.completedAssistantElement(turn.currentAssistantSegmentId, turn.currentAssistantText))) {
      this.startMidTurnRotate(turn)
      await turn.rotating
    }
    if (turn.filesInBackground) {
      for (const delivery of [turn.chatAttachments, ...turn.driveDeliveries ?? []]) {
        for (const path of delivery?.sent ?? []) turn.outboundSentPaths.add(path)
      }
    } else await this.finishTurnFiles(turn)
    this.stopFooterStatus(turn)
    const elapsed = (Date.now() - turn.startedAt) / 1000
    const cardId = turn.cardId
    const segmentTexts = turn.segmentTexts
    await cardkit.flush(cardId)

    // Markers are admitted during deltas; their cloud uploads and separate receipt have
    // settled above or go on in the background. The remaining work finalizes conversation prose.
    // 如果最后一个 assistant 段没有等到 block_stop,这里先把内存缓冲的完整
    // 文本作为静态 markdown 插入卡片。
    const fallbackSegments = new Map<string, string>()
    for (const { segId, text, landed } of this.writeAssistantSegment(turn)) {
      if (!await landed) fallbackSegments.set(segId, text)
    }

    // block_stop handler 是同步 fire-and-forget；先等 raw 容器 checked 写完，
    // 才能完整看到随后登记的 mathRenderInflight，避免 close 抢先 dispose。
    const assistantWrites = turn.assistantWriteInflight?.get(cardId)
    if (assistantWrites?.size) {
      await Promise.allSettled([...assistantWrites])
    }

    // 等本卡全部 in-flight 公式渲染落地(渲染+上传是秒级 async,且有超时
    // 上限——math-render 上传 15s AbortController,不会无限挂)。不等的话
    // 下面的原文 replace 会先赢,把还没落地的渲染版覆盖回 $$…$$ 原码降级;
    // 渲染 promise 晚到再写就打在已 dispose 的卡上静默死 —— 这正是「公式
    // 图永远不出现、只见代码块」的病根。只 drain 本卡:rotation 期间登记
    // 的旧卡渲染由 rotation 自己 drain(review #2)。
    const inflight = turn.mathRenderInflight?.get(cardId)
    if (inflight?.size) {
      await Promise.allSettled([...inflight])
    }
    // 对每个 assistant 段 replaceElement 成最终内容。正文已经是静态 markdown,
    // 这里只是收尾重渲兜住异常路径 —— 但公式段例外:replaceSegmentWithMathImgs
    // 已经把段替换成摘出文本 + 紧贴插入公式图,这里再用原文重渲会把渲染版
    // 覆盖回 $$…$$ 原码降级(代码块占位),图也失去归属段。已渲染标记按卡
    // 隔离:本卡的段才跳过(rotation 重编号后新卡同名段不受旧卡标记影响)。
    const renderedHere = turn.mathRendered?.get(cardId)
    for (const [segId, fullText] of segmentTexts) {
      // A whitespace-only block (common just before a tool call) never became an element;
      // replacing it would be a write to an id the card does not have.
      if (!fullText.trim()) continue
      if (cardkit.isDeadElement(cardId, segId)) {
        fallbackSegments.set(segId, fullText)
        continue
      }
      if (renderedHere?.has(segId)) continue
      const element = this.completedAssistantElement(segId, fullText)
      if (cardkit.hasLandedContent(cardId, segId, element)) continue
      await cardkit.replaceElement(cardId, segId, element)
    }
    // 续卡发送失败不代表旧卡上的正文失败。只补发未落地的段，避免重复发送已确认的内容。

    // State marker leads the footer (✅ for natural completion, or the
    // suffix verbatim for non-natural states like `🛑 打断`). The
    // trailing "done" word is gone — the ✅ already carries that
    // meaning. User-confirmed footer order 2026-05-16.
    const stateMark = suffix ? suffix : '✅'
    // Footer line 1 keeps the terminal status compact. Usage-derived
    // numbers only render when a fresh SDK result landed for THIS turn;
    // interrupts/boot failures would otherwise show stale prior-turn data.
    const line1Parts = [`${stateMark} ⏱ ${cards.formatDuration(elapsed)}`]
    if (opts.hasFreshResult) {
      const ctxTokens = snapshot.contextTokens
      const ctxMax = snapshot.contextLimit
      // Claude 路径分母已是 SDK 实测窗口、分子是输入侧占用,走纯除法(baseline=0);Antigravity 的 usage_update
      // 报的就是实际上下文大小与容量,同样不扣;Codex 路径保留 12K baseline 扣减。
      const rawContext = turn.provider === 'claude' || turn.provider === 'agy'
      const ctxPercent = cards.footerContextPercentLabel(ctxTokens, ctxMax, rawContext ? 0 : undefined)
      if (ctxPercent) line1Parts.push(`🧠 ${ctxPercent}`)
      const cost = snapshot.lastTurnDelta?.costUsd ?? 0
      if (cost > 0) line1Parts.push(`💰 $${cost.toFixed(3)}`)
    }
    if (turn.contextCompactCount > 0) line1Parts.push(`🚨 压缩×${turn.contextCompactCount}`)
    if (turn.outboundSentPaths.size > 0) line1Parts.push(`📎 ${turn.outboundSentPaths.size}`)
    const modelLabel = this.modelLine(turn)
    if (modelLabel) line1Parts.push(modelLabel)
    const footerLine1 = line1Parts.join(' ｜ ')
    const footerLine2 = opts.hasFreshResult
      ? cards.footerTokenDetailLine(snapshot.lastTurnUsage, turn.provider) + (turn.cardRotationFailed
        ? ''
        : await this.footerUsageSuffix(
            turn.provider,
            snapshot.proc,
            snapshot.tokenSourceId,
            snapshot.tokenSource,
            snapshot.codexUsage,
            turn.model,
          ))
      : ''
    // 中途的通知还在发：等它加急完再写终态摘要，否则手机显示的是终态。
    await turn.agentNoticePush
    // 加急接口带不了别的内容，手机显示的就是卡片摘要，群列表也是同一段：会加急的收尾只写要说的话和群全名。
    const notice = endsNormally(suffix) ? turn.agentNotice : undefined
    const urgent = notice ?? errorNotice(suffix)
    const footer = footerLine2 ? `${footerLine1}\n${footerLine2}` : footerLine1
    const shortSummary = notice ?? (suffix ? '已结束' : '✅')
    const workload = snapshot.workload ? await snapshot.workload : undefined
    const outputTokens = opts.hasFreshResult ? snapshot.lastTurnUsage?.output_tokens : undefined
    this.backgroundPanel.close(cardId, !urgent && workload ? {
      durationSec: elapsed, outputTokens,
      backgroundOffset: workload.background === null ? null : workload.background - snapshot.trackedBackground,
    } : undefined)
    const result = await this.settleTerminalCard(cardId, footer, cards.streamingOffSettings(urgent ? {
      suffix: cards.urgentPreview(this.sessionName, urgent),
    } : {
      durationSec: elapsed,
      outputTokens,
      workload,
      suffix,
    }), {
      footer: suffix ? '结果见消息' : '✅',
      summary: urgent ? cards.urgentPreview(this.sessionName, shortSummary) : shortSummary,
    })
    if (!result.ok) {
      logError('session: terminal card transaction incomplete', result.detail)
      await feishu.sendTextRaw(
        this.chatId,
        `⚠️ 对话卡片终态写入失败 (${result.detail})。本轮已结束: ${footer}\n${cardFailureDetails(result.failures)}`,
      )
    } else if (result.shortened) {
      await feishu.sendTextRaw(this.chatId, `对话卡片空间不足，完整状态如下。\n${footer}`)
    }

    for (const text of fallbackSegments.values()) {
      await this.sendAssistantTextFallback(text, 'CardKit 元素未落地')
    }

    // 手机加急只有两种：出错（`forcePush`：回合错误、撞限额、崩溃）必推；正常结束时模型写了通知标签才推。
    // Fire-and-forget; urgent_app failures are non-fatal and already logged in feishu.ts.
    // A backend-started turn (resume, ⏰ wake-up, DSH “继续执行”) opens with no
    // sender of its own; the user who asked for the work is still the one to ping.
    // A daemon restart also clears the in-memory sender, so fall back to the
    // last person who actually wrote in this chat (read live, never persisted).
    if (opts.forcePush || notice) {
      if (notice && !opts.forcePush && snapshot.previousNotice) await Promise.allSettled([snapshot.previousNotice])
      const recipient = turn.userOpenId || snapshot.lastUserOpenId || this.lastUserOpenId
        || (turn.messageId ? await this.lastMessageSender() : '')
      const noticeFields = { provider: turn.provider, trigger: turn.trigger }
      if (turn.messageId && recipient) {
        void feishu.urgentApp(turn.messageId, [...new Set([recipient, ...turn.steeredBy ?? []])],
          opts.forcePush ? undefined : () => !this.stoppingProc && !this.blockedProc,
          { notice: opts.forcePush ? 'error' : 'agent', ...noticeFields })
      } else if (opts.forcePush) {
        log(formatLogDiagnostic(turn.messageId ? 'session: urgent push has no recipient'
          : 'session: urgent push skipped without card message id', noticeFields))
      }
    }

    // Release the OneSecond reactions on every queued Feishu message
    // this turn was responsible for. Two buckets:
    //   1. `currentBatchReactionIds` — msgs the init handler explicitly
    //      claimed (SDK dequeued them as a merged next-turn batch).
    //   2. `pendingReactionIds` — msgs whose fate is invisible to the
    //      daemon: the SDK either dequeued them as part of the
    //      JUST-CLOSED turn OR injected them mid-turn as
    //      `<system-reminder>` and silently removed them from the
    //      queue (common when the current turn had tool calls).
    //      Without visibility into queue-operation events the daemon
    //      can't tell which; the safe default is "the prior turn just
    //      ended, so the msg is at least *acknowledged* now —
    //      release the OneSecond and let it stop saying 'queued',
    //      instead of leaving it stuck permanently."
    //      For merged-batch follow-ups, this releases slightly early
    //      (before the merged turn actually runs), which is an
    //      acceptable trade vs. msgs stuck under OneSecond forever.
    // Reaction ownership was transferred into `snapshot` synchronously at
    // close entry and is released by the wrapper's finally. Never touch the
    // fresh maps that may already belong to the next turn here.
  }
}
