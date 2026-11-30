import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { addedReactions, resetFeishuMock, sentRawTexts, urgentPushes } from './feishu-test-mock'
import { AgyAnswerNotRepresentableError } from './agy-process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as cardkit from './cardkit'
import * as feishu from './feishu'
import { ELEMENTS } from './cards'
import { addTool } from './session-tools'
import { renderPermission } from './session-permission'
import { onAskAnswer, onAskMessageAnswer, refreshPendingAsks } from './session-ask'
import { __setStoreFileForTest, get, register, setReplyState } from './notify-callbacks'
import type { Session } from './session'

let dir: string
let panels: Map<string, any>
let restore: Array<() => void>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lodestar-ask-priority-'))
  __setStoreFileForTest(join(dir, 'callbacks.json'))
  resetFeishuMock()
  panels = new Map()
  const add = spyOn(cardkit, 'addElement').mockImplementation(async (_id, element) => {
    panels.set((element as any).element_id, element)
  })
  const replace = spyOn(cardkit, 'replaceElement').mockImplementation(async (_id, elementId, element) => {
    panels.set(elementId, element)
  })
  const settings = spyOn(cardkit, 'patchSettings').mockResolvedValue(undefined)
  const summary = spyOn(cardkit, 'cancelSummary').mockImplementation(() => {})
  // Production registers every turn card right after sendCard; the checked
  // panel writes refuse to touch an unregistered card.
  cardkit.recordCardCreated('card_ask', 1)
  restore = [() => add.mockRestore(), () => replace.mockRestore(), () => settings.mockRestore(), () => summary.mockRestore()]
})
afterEach(async () => {
  await new Promise<void>(resolve => setImmediate(resolve))
  for (const undo of restore.reverse()) undo()
  __setStoreFileForTest(join(dir, 'callbacks.json'))
  rmSync(dir, { recursive: true, force: true })
})

function harness(provider: 'codex' | 'claude' | 'dsh') {
  const answers: Array<{ requestId: string; decision: string; options: any }> = []
  const s = {
    chatId: 'oc_ask', sessionName: 'ask-priority', status: 'working',
    pendingAsks: new Map(), pendingPermissions: new Map(),
    currentTurn: {
      cardId: 'card_ask', messageId: 'om_turn', userOpenId: 'ou_owner', provider,
      toolCount: 0, toolByUseId: new Map(), toolBatches: new Map(), openBatchI: null,
    },
    maybeMidTurnRotate: () => {}, startWorkingFooter: () => {},
    proc: { provider, sendPermissionResponse: (requestId: string, decision: string, options: any) => {
      answers.push({ requestId, decision, options })
    } },
  } as unknown as Session
  const add = (id: string, text: string) => {
    const input = { questions: [{ question: text, options: [{ label: 'A' }, { label: 'B' }] }] }
    addTool(s, id, 'AskUserQuestion', input)
    renderPermission(s, { request_id: `permission_${id}`, tool_use_id: id, tool_name: 'AskUserQuestion', input })
  }
  return { s, answers, add }
}

function startReply() {
  register({
    notifyId: 'nf_ask_priority', callbackUrl: '', chatId: 'oc_ask', messageId: 'om_notify',
    project: 'ops', title: '回复', text: '请输入', level: 'info', imageKeys: [], buttons: [], allowReply: true,
    createdAt: Date.now(), replyState: {
      id: 'reply', openId: 'ou_owner', promptMessageId: 'om_prompt', openedAt: Date.now(), status: 'waiting',
    },
  })
}

function endReply() {
  setReplyState('nf_ask_priority', { ...get('nf_ask_priority')!.replyState!, status: 'cancelled' })
}

const flushAnnouncements = () => new Promise<void>(resolve => setImmediate(resolve))

describe('question presentation and backend handshakes', () => {
  test('a blocked-answer notice failure retains Feishu diagnostics without submitting the answer', async () => {
    const h = harness('codex')
    startReply()
    h.add('first', '先选择区域')
    const send = spyOn(feishu, 'sendText').mockImplementation(async (_chatId, _text, onFailure) => {
      onFailure?.({ code: 230002, msg: 'message rejected', log_id: 'ask-notice-log' })
      return null
    })
    restore.push(() => send.mockRestore())
    await expect(onAskMessageAnswer(h.s, '回答', 'ou_owner', 'om_answer'))
      .rejects.toThrow('code=230002 message=message rejected log_id=ask-notice-log')
    expect(h.answers).toHaveLength(0)
    expect(h.s.pendingAsks.get('first')!.currentIdx).toBe(0)
  })

  for (const provider of ['codex', 'claude', 'dsh'] as const) {
    test(`${provider}: notification input defers question controls and alerts; completion activates one question at a time`, async () => {
      const h = harness(provider)
      startReply()
      h.add('first', '先选择区域')
      h.add('second', '再选择环境')
      await flushAnnouncements()
      expect(panels.get(ELEMENTS.tool(0)).header.title.content).toBe('⏳ 等待通知回复完成')
      expect(JSON.stringify([...panels.values()])).not.toContain('interactive_container')
      expect(urgentPushes).toHaveLength(0)
      expect(await onAskAnswer(h.s, 'first', 0, 0, 'ou_owner')).toBe(false)
      expect(h.answers).toHaveLength(0)

      endReply()
      refreshPendingAsks(h.s)
      await flushAnnouncements()
      expect(JSON.stringify(panels.get(ELEMENTS.tool(0)))).toContain('interactive_container')
      expect(panels.get(ELEMENTS.tool(1)).header.title.content).toBe('⏳ 提问排队中')
      expect(urgentPushes).toHaveLength(1)
      expect(await onAskAnswer(h.s, 'second', 0, 1, 'ou_owner')).toBe(false)

      expect(await onAskAnswer(h.s, 'first', 0, 0, 'ou_owner')).toBe(true)
      await flushAnnouncements()
      expect(panels.get(ELEMENTS.tool(0)).header.title.content).toBe('✅ 已回答 · 1/1')
      expect(JSON.stringify(panels.get(ELEMENTS.tool(1)))).toContain('interactive_container')
      expect(urgentPushes).toHaveLength(2)
      expect(h.answers[0]).toMatchObject({ requestId: 'permission_first', decision: 'allow', options: {
        updatedInput: { questions: [{ question: '先选择区域' }], answers: { '先选择区域': 'A' } },
      } })
    })
  }

  test('an answer Antigravity cannot carry declines the question: the panel says it was not delivered instead of ✅ and the chat is told why', async () => {
    const h = harness('claude')
    const responses: Array<[string, string, any]> = []
    const reason = '「选哪个？」只能从选项中选择，没有自由回答：丙'
    Object.assign(h.s, {
      backendLabel: () => 'Antigravity',
      proc: { provider: 'agy', sendPermissionResponse: (requestId: string, decision: string, options: any) => {
        if (decision === 'allow') throw new AgyAnswerNotRepresentableError(reason)
        responses.push([requestId, decision, options])
      } },
    })
    h.add('only', '选哪个？')
    await flushAnnouncements()
    await onAskMessageAnswer(h.s, '丙', 'ou_owner', 'om_answer')
    await flushAnnouncements()
    const panel = panels.get(ELEMENTS.tool(0))
    expect(panel.header.title.content).toBe('❌ 回答未送达 · 1/1')
    expect(JSON.stringify(panel.elements)).toContain(`**未送达**：${reason}；已拒绝该提问`)
    expect(JSON.stringify(panel.elements)).not.toContain('✅')
    expect(responses).toEqual([['permission_only', 'deny', { denyMessage: `回答未送达：${reason}` }]])
    expect(h.s.pendingAsks.size).toBe(0)
    expect(h.s.pendingPermissions.size).toBe(0)
    expect(h.s.currentTurn!.toolByUseId.get('only')).toMatchObject({ isError: true, output: `回答未送达：${reason}` })
    expect(sentRawTexts).toEqual([`⚠️ Antigravity 回答未送达，已拒绝该提问：${reason}`])
    // 没交给后端的回答不打 ✅ 表情。
    expect(addedReactions).toEqual([])
  })

  test('opening a reply suspends an already visible question and later restores it', async () => {
    const h = harness('codex')
    h.add('first', '继续吗')
    await flushAnnouncements()
    expect(urgentPushes).toHaveLength(1)
    startReply()
    refreshPendingAsks(h.s)
    expect(panels.get(ELEMENTS.tool(0)).header.title.content).toBe('⏳ 等待通知回复完成')
    endReply()
    refreshPendingAsks(h.s)
    await flushAnnouncements()
    expect(JSON.stringify(panels.get(ELEMENTS.tool(0)))).toContain('interactive_container')
    expect(urgentPushes).toHaveLength(2)
  })

  test('a delayed question alert cannot overtake a reply or duplicate the resumed alert', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    spyOn(cardkit, 'patchSettings').mockImplementation(async () => { await gate })
    const h = harness('codex')
    h.add('first', '继续吗')
    startReply()
    refreshPendingAsks(h.s)
    endReply()
    refreshPendingAsks(h.s)
    release()
    await flushAnnouncements()
    expect(urgentPushes).toHaveLength(1)
  })
})
