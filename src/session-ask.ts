/**
 * AskUserQuestion flow split out of session.ts. Codex and Claude both
 * route AskUserQuestion through can_use_tool, so the "answered" state
 * lives across two SDK control messages — option clicks/custom text
 * land via Feishu callbacks first, then can_use_tool arrives and we
 * finalize with `updatedInput.answers`.
 */

import type { Session } from './session'
import { AnswerNotRepresentableError } from './agent-process'
import * as cardkit from './cardkit'
import * as cards from './cards'
import * as feishu from './feishu'
import { formatChatFeishuError } from './feishu-errors'
import { logDiagnostic, logError } from './log'
import { findPendingReply } from './notify-callbacks'

function currentAsk(s: Session) {
  return [...s.pendingAsks.entries()].find(([, pending]) => pending.currentIdx !== undefined)
}

export function askBlockReason(s: Session, toolUseId: string): string | null {
  const pending = s.pendingAsks.get(toolUseId)
  if (!pending || pending.currentIdx === undefined) return null
  if (findPendingReply(s.chatId)) return '请先完成或取消通知回复，再回答 Agent 的提问'
  if (currentAsk(s)?.[0] !== toolUseId) return '请先回答当前问题，再回答排队中的提问'
  return null
}

export function askRenderState(s: Session, toolUseId: string): cards.AskState {
  const pending = s.pendingAsks.get(toolUseId)
  if (!pending) throw new Error(`missing pending ask: ${toolUseId}`)
  const waitingFor = pending.currentIdx === undefined ? undefined
    : findPendingReply(s.chatId) ? 'notification' as const
    : currentAsk(s)?.[0] !== toolUseId ? 'question' as const : undefined
  return { currentIdx: pending.currentIdx, answered: pending.answered, waitingFor }
}

/** Alert only for the single question currently eligible for an answer. */
export function announceAsk(s: Session, toolUseId: string): void {
  const pending = s.pendingAsks.get(toolUseId)
  const turn = s.currentTurn
  if (!pending || pending.currentIdx === undefined || pending.announced || askBlockReason(s, toolUseId)
    || !turn?.messageId) return
  pending.announced = true
  const announcementVersion = (pending.announcementVersion ?? 0) + 1
  pending.announcementVersion = announcementVersion
  const question = pending.questions[pending.currentIdx]?.question.trim() ?? ''
  const preview = question.length > 40 ? question.slice(0, 40) + '…' : question
  const summary = cards.urgentPreview(s.sessionName, pending.questions.length > 1
    ? `❓ 待回答 ${pending.questions.length} 题${preview ? `: ${preview}` : ''}`
    : preview ? `❓ ${preview}` : '❓ 等你回答问题')
  void (async () => {
    cardkit.cancelSummary(turn.cardId)
    await cardkit.patchSettings(turn.cardId, { config: { summary: { content: summary } } })
    const recipient = turn.userOpenId || s.lastUserOpenId || (await s.resolveNotificationRecipient?.(turn.userOpenId)) || ''
    const messageId = turn.messageId
    const waiting = () => s.currentTurn === turn && turn.messageId === messageId && s.pendingAsks.get(toolUseId) === pending
      && pending.announcementVersion === announcementVersion && pending.currentIdx !== undefined && !askBlockReason(s, toolUseId)
    if (recipient && waiting()) await feishu.urgentApp(messageId, [recipient], waiting, {
      notice: 'question', provider: turn.provider, trigger: turn.trigger,
    })
  })().catch(error => logError('session-ask: question notification failed', error))
}

/** Repaint after a reply opens/closes or the current question completes.
 * Pending tool calls remain parked for their original backend handshake. */
export function refreshPendingAsks(s: Session): void {
  const turn = s.currentTurn
  if (!turn) return
  for (const [toolUseId, pending] of s.pendingAsks) {
    const meta = turn.toolByUseId.get(toolUseId)
    if (!meta || pending.currentIdx === undefined) continue
    const state = askRenderState(s, toolUseId)
    if (state.waitingFor) {
      pending.announced = false
      pending.announcementVersion = (pending.announcementVersion ?? 0) + 1
    }
    paintAsk(s, toolUseId, pending.questions, '🤔', state)
    announceAsk(s, toolUseId)
  }
}

/** True iff there's at least one open AskUserQuestion awaiting an
 * answer in this session. `daemon.handleMessage` uses this to
 * decide whether an inbound chat message should be a custom answer
 * (routed to onAskMessageAnswer) instead of opening a new turn. */
export function hasPendingAsk(s: Session): boolean {
  return currentAsk(s) !== undefined
}

/** 后端撤销（或卡片和文字都未送达）时收起按钮，下一条群消息不能再被这道题吃掉。 */
export function cancelAsk(s: Session, toolUseId: string, reason: string): void {
  const pending = s.pendingAsks.get(toolUseId)
  if (!pending) return
  s.pendingAsks.delete(toolUseId)
  if (pending.requestId) s.pendingPermissions.delete(pending.requestId)
  if (!s.pendingPermissions.size && s.status === 'awaiting_permission') s.status = 'working'
  const meta = s.currentTurn?.toolByUseId.get(toolUseId)
  if (meta) {
    meta.output = reason
    meta.isError = true
    paintAsk(s, toolUseId, pending.questions, '❌', { answered: pending.answered, cancelled: reason })
  }
  refreshPendingAsks(s)
}

/** 这一轮结束（打断、出错、进程退出）时，没答完的提问和没批的审批都作废：提问留着，下一条群消息会被当成它的答案吃掉。
 * 从最后一题往前收：先撤排队的题，当前这题撤掉时就不会再去显示、推送下一题。 */
export function dropOpenRequests(s: Session): void {
  for (const toolUseId of [...s.pendingAsks.keys()].reverse()) cancelAsk(s, toolUseId, '本轮已结束')
  s.pendingPermissions.clear()
  if (s.status === 'awaiting_permission') s.status = 'working'
}

/** Funnel an arbitrary chat message into the *current* question
 * of the oldest pending ask as a `customText` answer. Multi-
 * question semantics: from the user's perspective, the chat
 * input always answers whatever question is on screen right now
 * (`pending.currentIdx`), and a new question slides in after. */
export async function onAskMessageAnswer(s: Session, text: string, user: string, msgId: string): Promise<void> {
  const active = currentAsk(s)
  if (!active) {
    await s.onUserMessage(text, [], user, msgId)
    return
  }
  const [toolUseId, pending] = active
  const blocked = askBlockReason(s, toolUseId)
  if (blocked) {
    const notice = `${blocked}。这条文字未提交，请稍后重新发送。`
    let failure: unknown
    if (!await feishu.sendText(s.chatId, notice, error => { failure = error })) {
      throw new Error(`提问等待提示发送失败: ${notice}\n${formatChatFeishuError(failure)}`)
    }
    return
  }
  const consumed = await onAskCustomAnswer(s, toolUseId, pending.currentIdx!, text, user)
  if (consumed && msgId) void feishu.addReaction(msgId, 'CheckMark')
}

/** Click handler for an option button. The click must target the
 * question currently on screen (`pending.currentIdx`); a stale
 * click (e.g. user clicked an older render before it swapped in
 * the next question) is logged and dropped — better than double-
 * answering. */
export async function onAskAnswer(
  s: Session,
  toolUseId: string,
  questionIdx: number,
  optionIdx: number,
  user: string,
): Promise<boolean> {
  const pending = s.pendingAsks.get(toolUseId)
  if (!pending) {  return false }
  if (questionIdx !== pending.currentIdx) {
    return false
  }
  return advanceAsk(s, toolUseId, { optionIdx, user })
}

/** Custom-text branch. Same staleness rule as onAskAnswer; empty
 * input is silently ignored (panel stays pending). Returns true iff
 * the text was actually recorded as the answer to the current
 * question — onAskMessageAnswer uses this to decide whether to stamp
 * the ✅ "answer received" reaction on the chat message. Stray /
 * empty / stale inputs, and answers the backend declined, return
 * false and earn no ✅. (Card-action callers turn it into a toast.) */
export async function onAskCustomAnswer(
  s: Session,
  toolUseId: string,
  questionIdx: number,
  customText: string,
  user: string,
): Promise<boolean> {
  const pending = s.pendingAsks.get(toolUseId)
  if (!pending) {  return false }
  const trimmed = (customText ?? '').trim()
  if (!trimmed) {  return false }
  if (questionIdx !== pending.currentIdx) {
    return false
  }
  return advanceAsk(s, toolUseId, { customText: trimmed, user })
}

/** Record an answer for the current question, advance the state
 * machine, repaint. If every question is now answered, finalize
 * (or defer the finalize until can_use_tool lands — the race is
 * handled by renderPermission). */
export function advanceAsk(
  s: Session,
  toolUseId: string,
  answer: { optionIdx?: number; customText?: string; user: string },
): boolean {
  const pending = s.pendingAsks.get(toolUseId)
  if (!pending || pending.currentIdx === undefined) return false
  const blocked = askBlockReason(s, toolUseId)
  if (blocked) {  return false }
  const cur = pending.currentIdx
  const q = pending.questions[cur]
  if (!q) {  return false }
  // Resolve the literal answer value — custom text wins if both set.
  let value: string
  if (answer.customText !== undefined) {
    value = answer.customText
  } else if (answer.optionIdx !== undefined) {
    const opt = q.options?.[answer.optionIdx]
    if (!opt) {  return false }
    value = opt.label
  } else {
    return false
  }
  pending.answers[q.question] = value
  pending.answered.set(cur, {
    optionIdx: answer.optionIdx,
    customText: answer.customText,
    user: answer.user,
  })
  // Next unanswered idx — linear from cur+1. Implementation
  // always moves forward; we don't currently let users revisit a
  // previous question (would need richer UI affordance for that).
  const total = pending.questions.length
  let nextIdx: number | undefined = undefined
  for (let i = cur + 1; i < total; i++) {
    if (!pending.answered.has(i)) { nextIdx = i; break }
  }
  pending.currentIdx = nextIdx

  // All done and the permission request id is known: hand the answers to the backend first, then paint the
  // terminal panel — a backend that cannot carry them declines the question, and finalizeAsk paints ❌ instead
  // of a ✅ that never reached it. Without a request id yet, renderPermission finalizes when it arrives.
  const declined = nextIdx === undefined && pending.requestId ? finalizeAsk(s, toolUseId) !== null : false
  if (!declined) paintAsk(s, toolUseId, pending.questions, nextIdx === undefined ? '✅' : '🤔', { currentIdx: nextIdx, answered: pending.answered })
  if (nextIdx === undefined && !pending.requestId) refreshPendingAsks(s)
  // A declined answer was not taken: no ✅ reaction on the chat message, and the card toast says it was not accepted.
  return !declined
}

/** 新建、翻题、恢复和续卡都要确保用户能看到当前问题。Card Kit 自己负责重试；
 * 在这里重新 PUT 会跨过后续答案，换卡后还可能覆盖编号相同的另一个工具。 */
export function paintAsk(
  s: Session, toolUseId: string, questions: cards.AskQuestion[], status: '🤔' | '✅' | '❌',
  state: cards.AskState, insertBefore?: string,
): void {
  const turn = s.currentTurn
  const meta = turn?.toolByUseId.get(toolUseId)
  if (!turn || !meta) return
  const cardId = turn.cardId
  const proc = s.proc
  const pending = s.pendingAsks.get(toolUseId)
  const version = (pending?.panelVersion ?? 0) + 1
  if (pending) pending.panelVersion = version
  const idx = state.currentIdx
  const el = cards.askUserQuestionElement(meta.i, toolUseId, questions, status, state)
  const elementId = cards.ELEMENTS.tool(meta.i)
  void (async () => {
    const landed = insertBefore
      ? await cardkit.addElementChecked(cardId, el, { type: 'insert_before', targetElementId: insertBefore })
      : await cardkit.replaceElementChecked(cardId, elementId, el, { notifyCardFailure: idx !== undefined })
    if (landed) {
      if (pending && pending.panelVersion === version) pending.displayedIdx = state.waitingFor ? undefined : idx
      return
    }
    if (state.waitingFor) return
    logDiagnostic('session-ask: answer panel repaint failed')
    if (idx === undefined) {
      if (status === '✅') await feishu.sendTextRaw(s.chatId, '⚠️ 已收到回答，提问卡片更新失败，请勿重复提交。')
      return
    }
    // 容量溢出时先让新卡重建按钮；新卡写入、切题或撤销后旧失败不能再提示回答。
    if (turn.rotating) await turn.rotating
    if (!pending) return
    const active = () => s.currentTurn === turn && turn.cardId === cardId && s.proc === proc
      && s.pendingAsks.get(toolUseId) === pending && pending.panelVersion === version
      && pending.currentIdx === idx && !askBlockReason(s, toolUseId)
    if (!active() || pending.textPromptIdx === idx) return
    const q = questions[idx]
    if (!q) return
    pending.textPromptIdx = idx
    const sent = await feishu.sendTextRaw(s.chatId, [
      `❓ 提问卡片显示失败，问题 ${idx + 1}/${questions.length}`,
      q.question,
      ...q.options.map(opt => `· ${opt.label}${opt.description ? ` — ${opt.description}` : ''}`),
      q.multiSelect ? '请直接在群里回答，多个选项用逗号分隔。' : '请直接在群里回复答案。',
    ].join('\n'))
    if (!sent) {
      if (pending.textPromptIdx === idx) pending.textPromptIdx = undefined
      logDiagnostic('session-ask: question text fallback failed')
      if (!active() || pending.displayedIdx === idx) return
      const reason = '提问卡片和文字均未能送达'
      // can_use_tool 如果稍后到达，renderPermission 会拒绝已取消的请求。
      try {
        if (pending.requestId) proc?.sendPermissionResponse(pending.requestId, 'deny', { denyMessage: reason })
      } catch (error) {
        // Even a broken backend must not capture the next chat message as
        // an answer to a question the user has never seen.
        logError('session-ask: unavailable question denial failed', error)
        const detail = `${reason}，拒绝请求也未送达，请发送 stop 停止等待。`
        cancelAsk(s, toolUseId, detail)
        await feishu.sendTextRaw(s.chatId, `⚠️ ${detail}`)
        return
      }
      cancelAsk(s, toolUseId, reason)
    }
  })().catch(error => logError('session-ask: answer panel repaint failed', error))
}

/** Settle a fully-answered AskUserQuestion: emit the SDK allow
 * with the full `answers` record folded into `updatedInput`,
 * drop bookkeeping, restore status. The ✅ panel is painted by the
 * final advanceAsk. A backend that cannot carry the answers (an
 * Antigravity choice-only question answered with other text) gets
 * the question declined instead: the panel turns ❌ with the reason,
 * the chat is told, and the reason is returned. */
export function finalizeAsk(s: Session, toolUseId: string): string | null {
  const pending = s.pendingAsks.get(toolUseId)
  if (!pending || !pending.requestId) return null
  const meta = s.currentTurn?.toolByUseId.get(toolUseId)
  const originalInput = meta?.input ?? {}
  let failure: string | null = null
  try {
    s.proc?.sendPermissionResponse(pending.requestId, 'allow', {
      updatedInput: { ...originalInput, answers: pending.answers },
    })
  } catch (error) {
    if (!(error instanceof AnswerNotRepresentableError)) throw error
    failure = error.message
    logDiagnostic('session-ask: answer not representable, question declined')
    s.proc?.sendPermissionResponse(pending.requestId, 'deny', { denyMessage: `回答未送达：${failure}` })
  }
  s.pendingPermissions.delete(pending.requestId)
  if (meta) {
    meta.output = failure !== null ? `回答未送达：${failure}` : JSON.stringify({ answers: pending.answers })
    meta.isError = failure !== null
  }
  s.pendingAsks.delete(toolUseId)
  refreshPendingAsks(s)
  if (s.pendingPermissions.size === 0 && s.status === 'awaiting_permission') {
    s.status = 'working'
  }
  if (failure !== null) {
    paintAsk(s, toolUseId, pending.questions, '❌', { currentIdx: undefined, answered: pending.answered, failure })
    void feishu.sendTextRaw(s.chatId, `⚠️ ${s.backendLabel(s.proc?.provider)} 回答未送达，已拒绝该提问：${failure}`)
  }
  // 用户答完 → 球踢回 SDK,期望模型基于 answers 推理出后续动作。
  return failure
}
