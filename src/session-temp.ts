/**
 * 临时会话 / fork / back / rs 历史分支。
 *
 * 控制面只持有 provider-neutral ConversationLaunch。Claude/Codex 的具体
 * fork 参数由 Session.spawnAgent 翻译；选择卡只携带 panel/choice opaque id。
 * Antigravity CLI 本身不能分叉：rs 选中的历史会话在本群就地续接（resume），
 * 已被别的群使用的会话拒绝续接。
 */

import type { Session } from './session'
import type { AgentProvider } from './agent-process'
import * as feishu from './feishu'
import { formatChatFeishuError, redactMemberIds } from './feishu-errors'
import { logError } from './log'
import { INTERNAL_REQUESTER, type RequesterTenant } from './requester-tenant'
import * as cards from './cards'
import { claudeTranscriptDir } from './claude-agent-process'
import { isAgentSession } from './agent-session-registry'
import {
  validateConversationLaunch,
  type ConversationBranchBase,
  type ConversationLaunch,
  type ConversationRouting,
  type ConversationSummary,
} from './conversation'
import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { diagnosticIdLabel, messageOf } from './session-util'
import { newGroupFields, type NewGroupFields } from './session-group-owner'
import type { TempFirstMessage } from './temp-session-runtime'
import { setAutoBtw } from './auto-btw'
import { suggestBtwNote } from './btw-note'
import { inlineCodeSpan } from './markdown-code'
import { claudeSessionAccount } from './claude-session-accounts'
import { AGY_FORK_UNSUPPORTED } from './agy-process'
import { withoutSteeringNote } from './instructions'

const DAY_MS = 24 * 60 * 60 * 1000
const PANEL_TTL_MS = 30 * 60 * 1000
const CONSUMED_PANEL_TTL_MS = 60 * 60 * 1000
const HISTORY_CARD_MAX = 40

export interface TempSelectionResult {
  ok: boolean
  message: string
  /** false means validation never claimed the panel; keep the shared picker intact. */
  replaceCard?: boolean
  /** Trusted rs selection/result snapshot for replacing the consumed picker. */
  resumePresentation?: ResumeSelectionPresentation
}

export interface ResumeSelectionPresentation {
  projectName: string
  provider: AgentProvider
  selectedPreview: string
  selectedTs: number
  sourceSessionId: string
  /** 所选会话最后一条用户输入；缺失时省略。 */
  selectedLastPreview?: string | null
  sourceStatus?: string
  previousSessionId: string | null
  newSessionId: string | null
  bindingState: 'changed' | 'prepared' | 'unchanged' | 'unknown'
  /** 就地续接所选会话（Antigravity CLI 不能分叉），而不是从它创建独立分支。 */
  inPlace?: boolean
}

type PanelMode = 'fork' | 'back' | 'resume'

interface ForkChoice {
  kind: 'fork' | 'back'
  launch: ConversationLaunch
  branchBase: ConversationBranchBase
  seedAnchors: feishu.TurnAnchor[]
  writes: feishu.TurnWrite[]
}

interface ResumeChoice {
  kind: 'resume'
  /** fork：从所选历史创建独立分支；resume：本群就地续接所选会话（Antigravity CLI）。 */
  launch: Extract<ConversationLaunch, { kind: 'fork' | 'resume' }>
  sourcePreview: string
  sourceLastPreview?: string
  sourceTs: number
  sourceStatus?: string
  /** Recorded Claude account of the source session; unknown for legacy sessions. */
  sourceAccountId?: string | null
}

type TempPanelChoice = ForkChoice | ResumeChoice

interface TempPanelState {
  id: string
  mode: PanelMode
  requesterOpenId: string
  provider: AgentProvider
  sourceSessionId: string | null
  workDir: string
  baseName: string
  routing: ConversationRouting
  createdAt: number
  status: 'open' | 'processing' | 'consumed'
  consumedAt?: number
  choices: Map<string, TempPanelChoice>
}

const panelsBySession = new WeakMap<Session, Map<string, TempPanelState>>()
const reservedTempChatNames = new Set<string>()
/** 正在就地续接的 Antigravity 会话 → 发起的群（Session，按 chat_id 登记）：两个群同时点选同一会话时，后到的在检查时就能
 *  看到。按群而不是群名区分：规范化后同名的两个群（`my proj` 与 `my_proj`）也不能同时续接它。 */
const claimedAgyConversations = new Map<string, Session>()

/** rs 就地续接成功的回执（agy 没有分叉）。 */
export const AGY_IN_PLACE_RESUMED = '已就地续接该会话（agy 不支持分叉，本群直接接着写这个会话）'

/** 临时群基名：剥掉 `*` 后缀，保留 worktree 的 `[分支]`。
 * 这样 WT 里发起的 btw/fk 落在该 worktree 目录，重启后也能由群名复原。 */
function baseSessionName(s: Session): string {
  return feishu.stripTempSuffix(s.sessionName)
}

function reserveTempChatName(baseName: string, role = ''): string {
  const name = feishu.tempChatName(baseName, reservedTempChatNames, role)
  reservedTempChatNames.add(name)
  return name
}

function releaseTempChatName(name: string): void {
  reservedTempChatNames.delete(name)
}

function panelMap(s: Session): Map<string, TempPanelState> {
  let panels = panelsBySession.get(s)
  if (!panels) {
    panels = new Map()
    panelsBySession.set(s, panels)
  }
  const now = Date.now()
  for (const [id, panel] of panels) {
    const ttl = panel.status === 'consumed' ? CONSUMED_PANEL_TTL_MS : PANEL_TTL_MS
    const since = panel.consumedAt ?? panel.createdAt
    if (now - since > ttl) panels.delete(id)
  }
  return panels
}

function sameRouting(a: ConversationRouting, b: ConversationRouting): boolean {
  return a.provider === b.provider
    && (a.codexAccountId ?? 'default') === (b.codexAccountId ?? 'default')
    && !!a.codexAccountAutomatic === !!b.codexAccountAutomatic
    && (a.claudeAccountId ?? 'default') === (b.claudeAccountId ?? 'default')
    && a.tokenSourceId === b.tokenSourceId
    && a.model === b.model
    && a.effort === b.effort
}

function createPanel(
  s: Session,
  mode: PanelMode,
  requesterOpenId: string,
  choices: Map<string, TempPanelChoice>,
): TempPanelState {
  const panel: TempPanelState = {
    id: randomUUID(),
    mode,
    requesterOpenId,
    provider: s.selectedProvider,
    sourceSessionId: s.lastSessionId,
    workDir: s.workDir,
    baseName: baseSessionName(s),
    routing: s.conversationRouting(),
    createdAt: Date.now(),
    status: 'open',
    choices,
  }
  panelMap(s).set(panel.id, panel)
  return panel
}

function claimPanelChoice(
  s: Session,
  mode: PanelMode,
  panelId: string,
  choiceId: string,
  userOpenId: string,
): { panel: TempPanelState; choice: TempPanelChoice } | { error: string } {
  const panel = panelMap(s).get(panelId)
  if (!panel || panel.mode !== mode) return { error: '这张选择卡已过期，请重新发送命令' }
  if (!userOpenId || panel.requesterOpenId !== userOpenId) {
    return { error: '只有打开这张选择卡的用户可以执行；请自行发送命令重新打开' }
  }
  if (panel.status !== 'open') return { error: '这张选择卡已执行或正在处理，请勿重复点击' }
  if (
    panel.provider !== s.selectedProvider
    || panel.workDir !== s.workDir
    || panel.sourceSessionId !== s.lastSessionId
    || !sameRouting(panel.routing, s.conversationRouting())
  ) {
    return { error: '这张卡对应的 provider、目录或源会话已经变化，请重新发送命令' }
  }
  const choice = panel.choices.get(choiceId)
  if (!choice) return { error: '无效的选择项，这张卡可能已过期' }
  panel.status = 'processing'
  return { panel, choice }
}

function consumePanel(panel: TempPanelState): void {
  panel.status = 'consumed'
  panel.consumedAt = Date.now()
}

function forkLaunch(checkpoint: feishu.TurnAnchor['checkpoint']): Extract<ConversationLaunch, { kind: 'fork' }> {
  return { kind: 'fork', source: checkpoint.source, through: checkpoint }
}

function eligibleAnchors(s: Session): feishu.TurnAnchor[] {
  return feishu.getTurnAnchors(s.sessionName)
    .filter(anchor => anchor.checkpoint.provider === s.selectedProvider && anchor.checkpoint.source.cwd === s.workDir)
}

function usableBranchBase(s: Session): ConversationBranchBase {
  const base = feishu.getSessionBranchBase(s.sessionName)
  if (base === null || base.kind === 'fresh') return base
  try {
    validateConversationLaunch(base, s.selectedProvider, s.workDir)
    return base
  } catch {
    return null
  }
}

// ── Claude stopped-session history catalog ───────────────────────────

export function listClaudeSessions(
  workDir: string, options?: { configDir?: string; projectDirName?: string }, limit = HISTORY_CARD_MAX,
): ConversationSummary[] {
  const dir = claudeTranscriptDir(workDir, options)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error: any) {
    if (error?.code === 'ENOENT') return []
    throw new Error(`读取 Claude 会话目录失败: ${error?.message ?? error}`)
  }
  const candidates: Array<{ sessionId: string; path: string; ts: number }> = []
  for (const name of names) {
    if (!name.endsWith('.jsonl') || name.includes('.orphaned-') || name.includes('.superseded-')) continue
    const sessionId = name.slice(0, -6)
    if (isAgentSession('claude', sessionId)) continue
    const full = join(dir, name)
    let ts: number
    try { ts = statSync(full).mtimeMs } catch (error: any) {
      throw new Error(`读取 Claude 会话元数据失败 (${name}): ${error?.message ?? error}`)
    }
    candidates.push({ sessionId, path: full, ts })
  }
  candidates.sort((a, b) => b.ts - a.ts)
  // The picker renders at most `limit` rows, newest first. Transcripts are opened in that
  // order and the scan stops once the card is full: a long-lived project has hundreds of
  // them, and reading every head would block the daemon for the whole listing.
  const rows: ConversationSummary[] = []
  for (const candidate of candidates) {
    if (rows.length >= limit) break
    const preview = firstUserSummary(candidate.path, workDir)
    if (preview === null) continue
    const summary: ConversationSummary = { provider: 'claude', sessionId: candidate.sessionId, cwd: workDir, preview, ts: candidate.ts }
    const lastPreview = lastMessageSummary(candidate.path)
    rows.push(lastPreview && lastPreview !== preview ? { ...summary, lastPreview } : summary)
  }
  return rows
}

/** Tail size for the last-input scan. Tool output can be large, so a small
 *  tail can miss the closing prompt; 256 KiB keeps one rs open cheap. */
const HISTORY_TAIL_BYTES = 256 * 1024

/** Last *user* input of a Claude transcript, for the rs picker: the first
 *  input tells you how a session started, the latest request tells you what
 *  you were doing in it. Assistant prose, tool results and sidechains are
 *  ignored. Reads only the file tail. */
function lastMessageSummary(path: string): string | null {
  let text = ''
  let fd: number | null = null
  try {
    const size = statSync(path).size
    const length = Math.min(size, HISTORY_TAIL_BYTES)
    if (length <= 0) return null
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(length)
    const n = readSync(fd, buffer, 0, length, size - length)
    text = buffer.subarray(0, n).toString('utf8')
    if (size > length) {
      // Drop the partial first line created by slicing mid-file.
      const newline = text.indexOf('\n')
      text = newline >= 0 ? text.slice(newline + 1) : ''
    }
  } catch (error: any) {
    throw new Error(`读取 Claude 会话结尾失败 (${path}): ${error?.message ?? error}`)
  } finally {
    if (fd !== null) closeSync(fd)
  }
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    let data: any
    try { data = JSON.parse(line) } catch { continue }
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue
    // Claude Code keeps the leaf prompt in its own near-EOF record; a big
    // assistant turn can push the raw user message megabytes back, so this
    // record is what makes a bounded tail read reliable. Assistant content,
    // tool results and sidechains never count: "last" means the user's last
    // input, matching the first-input preview.
    const raw = data.type === 'last-prompt' && typeof data.lastPrompt === 'string'
      ? data.lastPrompt
      : data.type === 'user' && data.isSidechain !== true ? userMessageText(data.message) : ''
    const preview = previewLine(raw)
    if (preview) return preview.slice(0, 80)
  }
  return null
}

/** First meaningful line: skip blank lines, markdown headings and fences. */
function previewLine(text: string): string {
  const withoutFiles = text.replace(/^(?:\[file: [^\]]+\]\s*)+/, '')
  for (const raw of withoutFiles.split(/\r?\n/)) {
    const line = raw.replace(/^[\s>#*\-–—]+/, '').trim()
    if (line) return line
  }
  return ''
}

function recentHistory(entries: ConversationSummary[]): ConversationSummary[] {
  const ordered = entries.slice().sort((a, b) => b.ts - a.ts)
  const cutoff = Date.now() - DAY_MS
  const withinCount = ordered.filter(entry => entry.ts >= cutoff).length
  return ordered.slice(0, Math.min(HISTORY_CARD_MAX, Math.max(10, withinCount)))
}

function firstUserSummary(path: string, workDir?: string): string | null {
  let text = ''
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    const b = Buffer.alloc(65536)
    const n = readSync(fd, b, 0, 65536, 0)
    text = b.subarray(0, n).toString('utf8')
  } catch (error: any) {
    throw new Error(`读取 Claude 会话摘要失败 (${path}): ${error?.message ?? error}`)
  } finally {
    if (fd !== null) closeSync(fd)
  }
  let fallback = ''
  let queued = ''
  let checkedCwd = false
  const canonical = (path: string): string => { try { return realpathSync(path) } catch { return resolve(path) } }
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    let data: any
    try { data = JSON.parse(line) } catch { continue }
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue
    if (data.isSidechain === true) return null
    if (!checkedCwd && workDir && typeof data.cwd === 'string' && isAbsolute(data.cwd)) {
      if (canonical(data.cwd) !== canonical(workDir)) return null
      checkedCwd = true
    }
    if (data.type === 'queue-operation' && data.operation === 'enqueue' && typeof data.content === 'string') {
      const content = data.content.trim()
      if (content && !queued) queued = content
    }
    if (!fallback && data.type === 'user' && data.message) {
      const userText = userMessageText(data.message)
      if (userText) fallback = userText
    }
  }
  return (queued || fallback).slice(0, 80)
}

function userMessageText(message: any): string {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') return part.text
  }
  return ''
}

// ── Picker cards ─────────────────────────────────────────────────────

async function showTurnList(s: Session, mode: 'fork' | 'back', userOpenId: string): Promise<void> {
  if (s.selectedProvider === 'agy') {
    await feishu.sendText(s.chatId, `❌ ${mode === 'fork' ? 'fk' : 'bk'} 不可用：${AGY_FORK_UNSUPPORTED}。需要换个方向时发送 clear 开始新会话。`)
    return
  }
  if (!userOpenId) {
    await feishu.sendText(s.chatId, '❌ 找不到发起人，无法创建安全选择卡。')
    return
  }
  const anchors = eligibleAnchors(s)
  const branchBase = usableBranchBase(s)
  const choices = new Map<string, TempPanelChoice>()
  const entries: cards.TurnListEntry[] = []
  for (let index = 0; index < anchors.length; index++) {
    const anchor = anchors[index]
    // Legacy/unknown baseline cannot prove that the first retained prompt was
    // truly at conversation origin. Omit only that destructive choice; later
    // prompts can still fork through their previous canonical checkpoint.
    if (index === 0 && branchBase === null) continue
    const choiceId = randomUUID()
    const launch: ConversationLaunch = index === 0
      ? branchBase!
      : forkLaunch(anchors[index - 1].checkpoint)
    choices.set(choiceId, {
      kind: mode,
      launch,
      branchBase,
      seedAnchors: anchors.slice(0, index),
      writes: anchors.slice(index).flatMap(item => item.writes),
    })
    entries.push({ choiceId, preview: anchor.preview, ts: anchor.ts })
  }
  entries.reverse()
  const panel = createPanel(s, mode, userOpenId, choices)
  const card = cards.turnListCard({
    projectName: baseSessionName(s),
    panelId: panel.id,
    mode,
    entries,
  })
  let messageId: string | null
  let failure: unknown
  try { messageId = await feishu.sendCard(s.chatId, card, error => { failure = error }) } catch (error) {
    panelMap(s).delete(panel.id)
    throw error
  }
  if (!messageId) {
    panelMap(s).delete(panel.id)
    await feishu.sendTextRaw(s.chatId, `❌ ${mode === 'fork' ? 'fk' : 'bk'} 列表发送失败\n${formatChatFeishuError(failure)}`)
  }
}

export function showForkList(s: Session, userOpenId: string): Promise<void> {
  return showTurnList(s, 'fork', userOpenId)
}

export function showBackList(s: Session, userOpenId: string): Promise<void> {
  return showTurnList(s, 'back', userOpenId)
}

export async function showResumeList(s: Session, userOpenId: string): Promise<void> {
  if (!userOpenId) {
    await feishu.sendText(s.chatId, '❌ 找不到发起人，无法创建安全选择卡。')
    return
  }
  // Antigravity CLI 不能分叉（见 AGY_FORK_UNSUPPORTED）：所选会话在本群就地续接。
  const inPlace = s.selectedProvider === 'agy'
  let history: ConversationSummary[]
  try {
    history = s.selectedProvider === 'codex'
      ? await s.listCodexConversations()
      : s.selectedProvider === 'dsh' ? await s.listDshConversations()
      : s.selectedProvider === 'agy' ? await s.listAgyConversations()
      : listClaudeSessions(s.workDir, s.claudeHistoryOptions())
  } catch (error) {
    await feishu.sendTextRaw(s.chatId, `❌ 历史会话读取失败: ${error instanceof Error ? error.message : error}`)
    return
  }
  const choices = new Map<string, TempPanelChoice>()
  const entries = recentHistory(history).map(summary => {
    const choiceId = randomUUID()
    const sourceAccountId = summary.provider === 'claude' ? claudeSessionAccount(summary.sessionId) : null
    const source = { provider: summary.provider, sessionId: summary.sessionId, cwd: summary.cwd }
    const lastPreview = summary.lastPreview && withoutSteeringNote(summary.lastPreview)
    choices.set(choiceId, {
      kind: 'resume',
      launch: inPlace ? { kind: 'resume', source } : { kind: 'fork', source },
      sourcePreview: summary.preview,
      ...(lastPreview ? { sourceLastPreview: lastPreview } : {}),
      sourceTs: summary.ts,
      sourceStatus: summary.status,
      sourceAccountId,
    })
    return {
      choiceId,
      preview: summary.preview,
      ...(lastPreview ? { lastPreview } : {}),
      ts: summary.ts,
      label: diagnosticIdLabel(summary.sessionId),
    }
  })
  const panel = createPanel(s, 'resume', userOpenId, choices)
  const card = cards.resumeListCard({ projectName: baseSessionName(s), panelId: panel.id, entries, ...(inPlace ? { inPlace } : {}) })
  let messageId: string | null
  let failure: unknown
  try { messageId = await feishu.sendCard(s.chatId, card, error => { failure = error }) } catch (error) {
    panelMap(s).delete(panel.id)
    throw error
  }
  if (!messageId) {
    panelMap(s).delete(panel.id)
    await feishu.sendTextRaw(s.chatId, `❌ rs 历史列表发送失败\n${formatChatFeishuError(failure)}`)
  }
}

// ── btw / bye ────────────────────────────────────────────────────────
// 交互提示统一用 `cards.tempSessionNoticeCard`：状态一眼可见，创建、加入、
// 退出和解散共用同一版式；卡片发送失败时回退到原文并附带飞书诊断。

/** 卡片发送失败必须回退原文并保留飞书诊断，不能静默丢掉回执。
 * 传入既有回执消息时用 message.patch 原地更新，同一次 btw/bye 只留一张卡。 */
async function sendTempNotice(
  s: Session,
  opts: cards.TempSessionNoticeCardOpts,
  fallback: string,
  messageId?: string | null,
): Promise<string | null> {
  const card = cards.tempSessionNoticeCard(opts)
  if (messageId) {
    try {
      await feishu.updateCard(messageId, card)
      return messageId
    } catch (error) {
      // 原地更新失败不再补发第二张卡：最终状态和诊断以原文回执发出。
      await feishu.sendTextRaw(s.chatId, `${fallback}\n${formatChatFeishuError(error)}`)
      return null
    }
  }
  let failure: unknown
  let sentId: string | null = null
  try {
    sentId = await feishu.sendCard(s.chatId, card, error => { failure = error })
  } catch (error) {
    failure = error
  }
  if (!sentId) await feishu.sendTextRaw(s.chatId, `${fallback}\n${formatChatFeishuError(failure)}`)
  return sentId
}

function tempNoticeFailure(
  s: Session,
  chatName: string,
  message: string,
  messageId?: string | null,
): Promise<string | null> {
  // 提示会留在群里：去掉飞书拒绝原因里回显的成员 ID，code 与 log_id 保留。
  const body = redactMemberIds(message)
  return sendTempNotice(s, { chatName, state: 'error', body }, `❌ ${body}`, messageId)
}

/** 临时群的群类型与群主：规则见 `session-group-owner.ts`，与 wt 共用。 */
function externalTempGroupFields(
  s: Session,
  userOpenId: string,
  requester: RequesterTenant,
  reuseChatName: string | null,
): Promise<NewGroupFields> {
  return newGroupFields(s, userOpenId, requester, reuseChatName, 'temp')
}

/** 临时群的来源群：先找基名群（发起 btw/fk 的主群或 WT 群），再找项目主群；都找不到为 null。 */
function parentGroupChatId(s: Session): string | null {
  for (const name of [baseSessionName(s), feishu.mainSessionName(s.sessionName)]) {
    const chatId = feishu.chatIdForSession(name)
    if (chatId && chatId !== s.chatId) return chatId
  }
  return null
}

/** 机器人已经离开临时群、在群里发不出消息时，把失败报到来源群；找不到来源群就只靠日志。 */
async function reportToParentGroup(s: Session, message: string): Promise<void> {
  const parentChatId = parentGroupChatId(s)
  if (!parentChatId) return
  const body = redactMemberIds(message)
  const card = cards.tempSessionNoticeCard({ chatName: s.sessionName, state: 'error', body })
  let failure: unknown
  let sentId: string | null = null
  try {
    sentId = await feishu.sendCard(parentChatId, card, error => { failure = error })
  } catch (error) {
    failure = error
  }
  if (!sentId) await feishu.sendTextRaw(parentChatId, `❌ ${s.sessionName}: ${body}\n${formatChatFeishuError(failure)}`)
}

/** 开 BTW 群的前提；不满足时在本群说明并返回 false。 */
async function btwAvailable(s: Session, userOpenId: string): Promise<boolean> {
  if (!userOpenId) { await tempNoticeFailure(s, baseSessionName(s), '找不到发起人，无法建临时群。'); return false }
  if (!s.opts.onCreateTempSession) { await tempNoticeFailure(s, baseSessionName(s), '临时群能力未就绪（daemon 未注入回调）。'); return false }
  return true
}

export async function runBtwCommand(
  s: Session,
  userOpenId: string,
  role = '',
  requester: RequesterTenant = INTERNAL_REQUESTER,
): Promise<void> {
  const baseName = baseSessionName(s)
  const normalizedRole = feishu.normalizeTempRole(role)
  if (!await btwAvailable(s, userOpenId)) return
  if (role.trim() && !normalizedRole) {
    await tempNoticeFailure(s, baseName, 'btw 备注至少需要一个中文、字母或数字字符；空格等会写成 _。不带备注时使用时间后缀。')
    return
  }
  // 带备注的 btw 用真实备注当群名,同名即同一个群:后到的人加入既有群,不再另开 *备注-2。
  const reuse = Boolean(normalizedRole)
  let chatName: string
  try {
    chatName = reuse ? feishu.tempRoleChatName(baseName, normalizedRole) : reserveTempChatName(baseName)
  } catch (error) {
    await tempNoticeFailure(s, baseName, messageOf(error))
    return
  }
  try { await openBtwGroup(s, { chatName, reuse, userOpenId, requester }) }
  finally { if (!reuse) releaseTempChatName(chatName) }
}

const autoBtwShutdown = new AbortController()
/** 停机：还在起名的不再开群，在卡片上说明消息没有处理；已经在建群的照常走完。 */
export function stopAutoBtw(): void { autoBtwShutdown.abort(new Error('Lodestar 正在重启')) }

/** 自动 BTW：把 `btw 备注` 和「到新群里提需求」并成一步。备注由来源里最便宜的模型起，起不出来改用时间后缀；
 * 总是开新群，同名加 -2，不并进已有的群。 */
export async function runAutoBtw(
  s: Session, firstMessage: TempFirstMessage, userOpenId: string, requester: RequesterTenant = INTERNAL_REQUESTER,
): Promise<void> {
  if (!await btwAvailable(s, userOpenId)) return
  const baseName = baseSessionName(s)
  // 起名只看文字，不含合并消息里的附件标记；只有图片或文件时没有可看的，直接用时间后缀。
  const words = firstMessage.text.replace(/\[file: [^\]\n]*\]/g, ' ').replace(/\s+/g, ' ').trim()
  // 连发几条时，靠这一行看出哪张卡对应哪条消息。
  const excerpt = [...words].slice(0, 40).join('')
  let body = `🚩 ${inlineCodeSpan(words ? excerpt === words ? words : `${excerpt}…` : '图片或文件')}`
  const noticeId = await sendTempNotice(s, { chatName: `${baseName}*…`, state: 'creating', backendLabel: s.backendLabel(), body },
    `🚀 正在为这条消息开群 · ${s.backendLabel()}`)
  let note = ''
  if (words) {
    try { note = await suggestBtwNote(s.conversationRouting(), words, autoBtwShutdown.signal) }
    catch (error) {
      if (autoBtwShutdown.signal.aborted) {
        await tempNoticeFailure(s, baseName, `${body}\nLodestar 正在重启，这条消息还没有处理，请稍后重发。`, noticeId)
        return
      }
      logError('session-temp: btw note failed', error)
      body += `\n⚠️ 备注没起出来，用时间代替：${redactMemberIds(messageOf(error))}`
    }
  }
  const chatName = reserveTempChatName(baseName, note)
  try { await openBtwGroup(s, { chatName, reuse: false, userOpenId, requester, auto: { noticeId, firstMessage, body } }) }
  finally { releaseTempChatName(chatName) }
}

/** `btw on` / `btw off`：只影响本群，立即生效。 */
export async function runAutoBtwSwitch(s: Session, on: boolean): Promise<void> {
  if (on && feishu.tempProjectName(s.sessionName)) {
    await feishu.sendText(s.chatId, '⚪ 临时群里不能打开自动 BTW，请到项目群里发 btw on。')
    return
  }
  setAutoBtw(s.sessionName, on)
  await feishu.sendText(s.chatId, on
    ? '✅ 自动 BTW 已打开：本群之后的每条消息都会单独开一个 BTW 群处理。命令仍在本群执行；要在本群直接对话，先发 btw off。'
    : '✅ 自动 BTW 已关闭：本群的消息由本群的 Agent 处理。')
}

interface OpenBtwGroupOptions {
  chatName: string
  /** 同名群已存在时加入它，而不是报错。 */
  reuse: boolean
  userOpenId: string
  requester: RequesterTenant
  auto?: { noticeId: string | null; firstMessage: TempFirstMessage; body: string }
}

async function openBtwGroup(s: Session, { chatName, reuse, userOpenId, requester, auto }: OpenBtwGroupOptions): Promise<void> {
  const fail = (message: string, noticeId?: string | null) =>
    tempNoticeFailure(s, chatName, auto ? `${auto.body}\n${message}\n这条消息还没有处理。` : message, noticeId)
  if (chatName.length > feishu.SESSION_NAME_MAX) {
    await fail(`群名太长（${chatName.length} > ${feishu.SESSION_NAME_MAX}），请换一个更短的备注。`, auto?.noticeId)
    return
  }
  // 「创建中」和后续结果共用同一张卡：拿到 message id 后原地更新，不追加第二张。
  const noticeId = auto ? auto.noticeId : await sendTempNotice(
    s,
    { chatName, state: 'creating', backendLabel: s.backendLabel() },
    reuse ? `🚀 正在创建或加入 ${chatName} · ${s.backendLabel()}` : `🚀 正在创建 ${chatName} · ${s.backendLabel()}`,
  )
  // 群类型、群主不合格或查询失败时直接失败，不建群也不拉人。
  let external: NewGroupFields
  try {
    external = await externalTempGroupFields(s, userOpenId, requester, reuse ? chatName : null)
  } catch (error) {
    await fail(`建临时会话失败: ${messageOf(error)}`, noticeId)
    return
  }
  const result = await s.opts.onCreateTempSession!({
    chatName,
    userOpenId,
    workDir: s.workDir,
    routing: s.conversationRouting(),
    launch: { kind: 'fresh' },
    branchBase: { kind: 'fresh' },
    seedAnchors: [],
    ...(reuse ? { groupMode: 'reuse' as const } : {}),
    ...(auto ? { firstMessage: auto.firstMessage } : {}),
    ...external,
  })
  if (!result.ok) {
    await fail(`建临时会话失败: ${result.error ?? '未知'}`, noticeId)
    return
  }
  await sendTempNotice(
    s,
    {
      chatName,
      state: result.join ? (result.join === 'added' ? 'joined' : 'present') : 'created',
      backendLabel: s.backendLabel(),
      ...(auto ? { body: auto.body } : {}),
    },
    result.join ? `✅ 已加入 ${chatName}` : `✅ 已创建 ${chatName}`,
    noticeId,
  )
}

/** `bl` / `btwlist`：列出与当前群同一项目的临时会话（btw/fk 都算），
 * 并合并本 daemon 已构造会话的实时状态；只读本地租约、内存和运行中后端的本机进程状态，不发网络查询。
 * 项目按 `stripTempSuffix` 的基名区分：主群只列 `<项目>*…`，WT 群只列 `<项目>[分支]*…`，不跨项目。 */
export async function runBtwListCommand(s: Session): Promise<void> {
  const projectName = baseSessionName(s)
  const peers = new Map((await s.tempSessionPeers(projectName)).map(peer => [peer.chatId, peer]))
  const entries = new Map<string, cards.BtwListEntry>()
  const entryFor = (
    chatName: string,
    chatId: string,
    createdAt: number | null,
    peer: Awaited<ReturnType<Session['tempSessionPeers']>>[number] | undefined,
  ): cards.BtwListEntry => {
    const selection = peer ? null : feishu.getSessionModelSelection(chatName)
    return {
      chatName,
      createdAt,
      isCurrent: chatId === s.chatId,
      status: peer?.status ?? null,
      running: peer?.running ?? false,
      provider: peer?.provider ?? selection?.provider ?? null,
      model: peer ? peer.model : selection?.model ?? null,
      effort: peer ? peer.effort : selection?.effort ?? null,
      workload: peer?.workload ?? null,
    }
  }
  for (const lease of feishu.listTempSessionLeases()) {
    if (feishu.stripTempSuffix(lease.sessionName) !== projectName) continue
    entries.set(lease.chatId, entryFor(lease.sessionName, lease.chatId, lease.createdAt, peers.get(lease.chatId)))
  }
  // 兼容租约机制之前创建、但本 daemon 已加载的临时群：内存里仍在就同样列出。
  for (const peer of peers.values()) {
    if (!entries.has(peer.chatId)) entries.set(peer.chatId, entryFor(peer.sessionName, peer.chatId, null, peer))
  }
  const list = [...entries.values()].sort((a, b) => {
    if (a.createdAt !== b.createdAt) {
      if (a.createdAt === null) return 1
      if (b.createdAt === null) return -1
      return b.createdAt - a.createdAt
    }
    return a.chatName.localeCompare(b.chatName)
  })
  for (const card of cards.btwListCards({ projectName, entries: list })) {
    let messageId: string | null = null
    let failure: unknown
    try { messageId = await feishu.sendCard(s.chatId, card, error => { failure = error }) }
    catch (error) { failure = error }
    if (!messageId) {
      await feishu.sendTextRaw(s.chatId, `❌ bl 列表发送失败\n${formatChatFeishuError(failure)}`)
      break
    }
  }
}

export async function runByeCommand(s: Session, userOpenId = ''): Promise<void> {
  if (!feishu.tempProjectName(s.sessionName)) {
    await tempNoticeFailure(s, s.sessionName, 'bye 只能在带 *MMDD-HHMM 或 *备注 后缀的临时会话群里使用。')
    return
  }
  if (!s.opts.onDisbandTempSession) { await tempNoticeFailure(s, s.sessionName, '解散能力未就绪（daemon 未注入回调）。'); return }
  if (!userOpenId) { await tempNoticeFailure(s, s.sessionName, '找不到发起人，无法退出临时群。'); return }

  // 外部群里机器人既不能解散群，也不能移出成员，不走下面的退出/最后一人解散流程。
  let external: boolean
  try {
    external = await feishu.isExternalChat(s.chatId)
  } catch (error) {
    logError('session-temp: temp group type lookup failed', error)
    await tempNoticeFailure(s, s.sessionName, `读取群信息失败: ${messageOf(error)}；未执行退出或解散。`)
    return
  }
  if (external) {
    await retireExternalTempChat(s)
    return
  }

  // bye 不看创建者：谁发谁退出；群里的最后一个人退出时连同会话一起解散。
  // 退出和解散共用同一张卡，拿到 message id 后原地更新。
  let noticeId: string | null = null
  const disband = async (): Promise<void> => {
    noticeId = await sendTempNotice(
      s,
      { chatName: s.sessionName, state: 'disbanding' },
      `👋 正在停止会话并解散 ${s.sessionName}`,
      noticeId,
    )
    const result = await s.opts.onDisbandTempSession!(s.sessionName, s.chatId)
    if (!result.ok) {
      await tempNoticeFailure(s, s.sessionName, `解散失败: ${result.error ?? '未知'}`, noticeId)
    }
  }

  let others: string[]
  try {
    others = (await feishu.chatMemberOpenIds(s.chatId)).filter(id => id !== userOpenId)
  } catch (error) {
    await tempNoticeFailure(s, s.sessionName, `读取群成员失败: ${messageOf(error)}；未执行退出或解散。`, noticeId)
    return
  }
  if (others.length === 0) { await disband(); return }

  noticeId = await sendTempNotice(s, { chatName: s.sessionName, state: 'leaving' }, `🚪 正在退出 ${s.sessionName}`)
  try {
    await feishu.leaveChatForMember(s.chatId, userOpenId)
  } catch (error) {
    await tempNoticeFailure(s, s.sessionName, `退出失败: ${messageOf(error)}；可以在飞书群设置里手动退出。`, noticeId)
    return
  }
  // 两个人同时退出时可能都看到还有人：退出后再数一次，最后一个走的负责解散。
  try {
    if ((await feishu.chatMemberOpenIds(s.chatId)).length > 0) return
  } catch (error) {
    await tempNoticeFailure(s, s.sessionName, `已退出，但无法确认是否还有成员: ${messageOf(error)}；群未解散。`, noticeId)
    return
  }
  await disband()
}

/**
 * 外部群的 bye（任何成员都可以发）：停止会话、机器人退群，本地状态与普通解散一样清理，群本身保留。
 * 机器人退群后可能无法再在群里发言，所以「请群主手动解散」的提示必须在退群之前发出。
 */
async function retireExternalTempChat(s: Session): Promise<void> {
  const noticeId = await sendTempNotice(
    s,
    { chatName: s.sessionName, state: 'retiring' },
    `👋 正在停止会话：外部群机器人无法解散，请群主在群设置里解散 ${s.sessionName}`,
  )
  const result = await s.opts.onDisbandTempSession!(s.sessionName, s.chatId)
  if (result.ok) return
  if (result.left) {
    // 机器人已经退群，原群里再也发不出消息：记日志，并把失败报到来源群（找不到就只靠日志）。
    logError('session-temp: external temp group cleanup failed after the bot left', result.error)
    await reportToParentGroup(s, `bye 未完成：${result.error ?? '机器人已退出外部临时群，但本地状态清理失败'}`)
    return
  }
  await tempNoticeFailure(s, s.sessionName, `停止会话或退群失败: ${result.error ?? '未知'}`, noticeId)
}

// ── Picker actions ───────────────────────────────────────────────────

export async function onForkSelect(
  s: Session,
  panelId: string,
  choiceId: string,
  userOpenId: string,
  requester: RequesterTenant = INTERNAL_REQUESTER,
): Promise<TempSelectionResult> {
  const claimed = claimPanelChoice(s, 'fork', panelId, choiceId, userOpenId)
  if ('error' in claimed) return { ok: false, message: claimed.error, replaceCard: false }
  const { panel, choice } = claimed
  try {
    if (choice.kind !== 'fork') return { ok: false, message: '选择项类型不匹配' }
    if (!s.opts.onCreateTempSession) return { ok: false, message: '临时群能力未就绪' }
    const chatName = reserveTempChatName(panel.baseName)
    let result
    try {
      // 超过群名上限的分叉群名会被入站消息截断，对不上已注册的会话：建群之前就拒绝（同 btw）。
      if (chatName.length > feishu.SESSION_NAME_MAX) {
        return { ok: false, message: `分叉失败: 群名太长（${chatName.length} > ${feishu.SESSION_NAME_MAX}），当前群名之后放不下分叉后缀，未建群` }
      }
      // 群类型、群主不合格或查询失败时直接失败，不建群。
      const external = await externalTempGroupFields(s, userOpenId, requester, null)
      await feishu.sendText(s.chatId, `🔱 正在分叉到 ${chatName}…`)
      result = await s.opts.onCreateTempSession({
        chatName,
        userOpenId,
        workDir: panel.workDir,
        routing: panel.routing,
        launch: choice.launch,
        branchBase: choice.branchBase,
        seedAnchors: choice.seedAnchors,
        ...external,
      })
    } finally {
      releaseTempChatName(chatName)
    }
    if (!result.ok) return { ok: false, message: `分叉失败: ${redactMemberIds(result.error ?? '未知')}` }
    return { ok: true, message: `已分叉到 ${chatName}；原会话和磁盘文件未回滚` }
  } catch (error) {
    return { ok: false, message: `分叉失败: ${redactMemberIds(messageOf(error))}` }
  } finally {
    consumePanel(panel)
  }
}

export async function onBackSelect(s: Session, panelId: string, choiceId: string, userOpenId: string): Promise<TempSelectionResult> {
  const claimed = claimPanelChoice(s, 'back', panelId, choiceId, userOpenId)
  if ('error' in claimed) return { ok: false, message: claimed.error, replaceCard: false }
  const { panel, choice } = claimed
  try {
    if (choice.kind !== 'back') return { ok: false, message: '选择项类型不匹配' }
    let writeLogWarning = ''
    try {
      let failure: unknown
      const messageId = await feishu.sendCard(s.chatId, cards.writeLogCard({ projectName: panel.baseName, entries: choice.writes }), error => { failure = error })
      if (!messageId) writeLogWarning = `；文件变更记录卡发送失败: ${formatChatFeishuError(failure)}`
    } catch (error) {
      writeLogWarning = `；文件变更记录卡发送失败: ${formatChatFeishuError(error)}`
    }
    const ok = await s.rollbackTo(choice.launch, {
      anchors: choice.seedAnchors,
      base: choice.branchBase,
    })
    if (!ok) return { ok: false, message: `回退失败；原会话绑定未改，请检查日志后重试${writeLogWarning}` }
    if (panel.routing.provider === 'claude') {
      return {
        ok: true,
        message: `本群已准备 Claude 新分支；发送下一条消息时生成并接入，旧会话未删除，磁盘文件未回滚${writeLogWarning}`,
      }
    }
    const thread = s.lastSessionId ? ` ${diagnosticIdLabel(s.lastSessionId)}` : ''
    return { ok: true, message: `本群已改接新会话${thread}；旧会话未删除，磁盘文件未回滚${writeLogWarning}` }
  } catch (error) {
    return { ok: false, message: `回退失败: ${error instanceof Error ? error.message : error}` }
  } finally {
    consumePanel(panel)
  }
}

type ResumeFinish = (
  ok: boolean,
  message: string,
  bindingState: ResumeSelectionPresentation['bindingState'],
  newSessionId?: string | null,
) => TempSelectionResult

/**
 * Antigravity CLI 的 rs：agy 不能分叉，所选会话在本群就地续接（ACP `session/resume`）。已被别的群使用
 * （保存的续接点或存活的进程）的会话拒绝续接，本群绑定不变：两个群续接同一会话会同时写入它。
 */
async function resumeInPlace(
  s: Session,
  launch: Extract<ConversationLaunch, { kind: 'resume' }>,
  finish: ResumeFinish,
): Promise<TempSelectionResult> {
  const sourceId = launch.source.sessionId
  const claimedBy = claimedAgyConversations.get(sourceId)
  const holder = claimedBy && claimedBy !== s ? claimedBy.sessionName : s.agyConversationHolder(sourceId)
  if (holder) {
    const group = holder === s.sessionName ? `另一个同名群「${holder}」` : `群「${holder}」`
    return finish(false,
      `该会话已在${group}中使用；Antigravity CLI 不能分叉，两个群续接同一会话会同时写入它。请到该群继续，或另选会话、发送 hi 开始新会话`,
      'unchanged')
  }
  claimedAgyConversations.set(sourceId, s)
  try {
    if (!await s.rollbackTo(launch, { anchors: [], base: launch, pendingLaunch: null })) {
      return finish(false, '续接失败；原会话绑定未改，请检查日志后重试', 'unchanged')
    }
  } catch (error) {
    return finish(false, `续接失败: ${messageOf(error)}`, 'unknown')
  } finally {
    if (claimedAgyConversations.get(sourceId) === s) claimedAgyConversations.delete(sourceId)
  }
  const proc = s.proc
  // 以进程确实恢复在所选会话上为准：session/resume 成功后进程即公布该会话（已接入）；没有公布时只能用
  // resumedSessionId 识别，等第一条消息再确认。
  if (!proc?.isAlive() || proc.provider !== 'agy' || (proc.sessionId ?? proc.resumedSessionId) !== sourceId
    || s.lastSessionId !== sourceId) {
    return finish(false, '续接进程没有确认所选会话；为避免误判，本次不标记为续接成功', 'unknown', proc?.sessionId ?? null)
  }
  return proc.sessionId === sourceId
    ? finish(true, AGY_IN_PLACE_RESUMED, 'changed', sourceId)
    : finish(true, `${AGY_IN_PLACE_RESUMED}；发送下一条消息时由 Antigravity CLI 确认`, 'prepared')
}

export async function onResumeSelect(s: Session, panelId: string, choiceId: string, userOpenId: string): Promise<TempSelectionResult> {
  const claimed = claimPanelChoice(s, 'resume', panelId, choiceId, userOpenId)
  if ('error' in claimed) return { ok: false, message: claimed.error, replaceCard: false }
  const { panel, choice } = claimed
  if (choice.kind !== 'resume') {
    consumePanel(panel)
    throw new Error('resume panel contained a non-resume choice')
  }
  const sourceId = choice.launch.source.sessionId
  const sourceProvider = choice.launch.source.provider
  const previousSessionId = s.lastSessionId
  const inPlace = choice.launch.kind === 'resume'
  const presentation = (
    newSessionId: string | null,
    bindingState: ResumeSelectionPresentation['bindingState'],
  ): ResumeSelectionPresentation => ({
    projectName: panel.baseName,
    provider: sourceProvider,
    selectedPreview: choice.sourcePreview,
    ...(choice.sourceLastPreview ? { selectedLastPreview: choice.sourceLastPreview } : {}),
    selectedTs: choice.sourceTs,
    sourceSessionId: sourceId,
    ...(choice.sourceStatus ? { sourceStatus: choice.sourceStatus } : {}),
    previousSessionId,
    newSessionId,
    bindingState,
    ...(inPlace ? { inPlace } : {}),
  })
  const finish = (
    ok: boolean,
    message: string,
    bindingState: ResumeSelectionPresentation['bindingState'],
    newSessionId: string | null = null,
  ): TempSelectionResult => ({
    ok,
    message,
    resumePresentation: presentation(newSessionId, bindingState),
  })
  try {
    if (s.isRunning()) return finish(false, '当前群已经启动了新进程；为避免误杀，请先停止后重新发送 rs', 'unchanged')
    if (choice.launch.kind === 'resume') return await resumeInPlace(s, choice.launch, finish)
    if (choice.sourceStatus === 'active') {
      return finish(false, '所选 Codex 会话仍在运行；请先在原位置停止后再创建完整分支', 'unchanged')
    }
    // Keep the account this history ran on. It is only used when every usable
    // account is out of quota, so rs does not silently move the conversation
    // to the default account just because all quotas are spent.
    if (sourceProvider === 'claude') s.claudeResumeAccountId = choice.sourceAccountId ?? undefined
    const ok = await s.rollbackTo(choice.launch, {
      anchors: [],
      base: choice.launch,
      pendingLaunch: choice.launch.source.provider === 'claude'
        ? { launch: choice.launch, previousSessionId }
        : null,
    })
    if (!ok) return finish(false, '历史分支创建失败；原会话绑定未改，请检查日志后重试', 'unchanged')
    if (choice.launch.source.provider === 'claude') {
      return finish(true, 'Claude 独立分支已准备；首条消息时生成并接入新会话', 'prepared')
    }
    const newSessionId = s.lastSessionId
    if (!newSessionId) {
      return finish(false, '历史分支已启动，但后端没有返回新会话 id', 'unknown')
    }
    if (newSessionId === sourceId || (previousSessionId && newSessionId === previousSessionId)) {
      return finish(false, '后端没有返回独立的新会话 id；为避免误判，本次不标记为恢复成功', 'unknown', newSessionId)
    }
    return finish(true, '已创建并接入独立分支；源会话未修改', 'changed', newSessionId)
  } catch (error) {
    return finish(false, `历史分支创建失败: ${error instanceof Error ? error.message : error}`, 'unknown')
  } finally {
    consumePanel(panel)
  }
}
