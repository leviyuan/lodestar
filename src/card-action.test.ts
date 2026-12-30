import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

import { actionCardResponse } from './card-action'
import { neutralizeMarkdownImagesInCard, sanitizeMarkdownForCardKit } from './cards/elements'
import { formatFeishuError, redactMemberIds } from './feishu-errors'

const testCard = { schema: '2.0', body: { elements: [] } }

describe('card action callback response', () => {
  test('wraps replacement cards in the documented card action response shape', () => {
    const result = actionCardResponse(testCard)

    expect(result).toEqual({ card: { type: 'raw', data: testCard } })
    expect((result as any).schema).toBeUndefined()
    expect((result as any).toast).toBeUndefined()
  })

  test('applies the outbound card pass of sendCard/updateCard once, without escaping already sanitized text again', () => {
    const zwsp = String.fromCodePoint(0x200b)
    const sanitized = sanitizeMarkdownForCardKit('结果 a<b & ![图](img_key) `<at id=all></at>`')
    const card = { schema: '2.0', body: { elements: [{ tag: 'column_set', columns: [{ tag: 'column', elements: [
      { tag: 'markdown', content: "<font color='red'>失败</font> ![x](img_key) `<at id=all></at>`" },
      { tag: 'markdown', content: '<at id=ou_owner></at> 请回复' },
      { tag: 'markdown', content: sanitized },
    ] }] }, { tag: 'img', img_key: 'img_v2_uploaded' }] } }
    const data = actionCardResponse(card).card.data as any
    expect(data.body.elements[0].columns[0].elements.map((element: any) => element.content)).toEqual([
      `<font color='red'>失败</font> 🖼️ x (img_key) \`<${zwsp}at id=all></at>\``,
      '<at id=ou_owner></at> 请回复',
      sanitized,
    ])
    expect(sanitized).toBe(`结果 a&lt;b &amp; 🖼️ 图 (img_key) \`<${zwsp}at id=all></at>\``)
    expect(data.body.elements[1]).toEqual({ tag: 'img', img_key: 'img_v2_uploaded' })
    // The input is not mutated, and updateCard's second pass over the response changes nothing.
    expect((card.body.elements[0] as any).columns[0].elements[0].content).toContain('![x](img_key)')
    expect(neutralizeMarkdownImagesInCard(data)).toEqual(data)
  })
})

// Importing daemon.ts would start the live service. As in p2p-panel.test.ts,
// exercise just the callback wiring with injected dependencies.
describe('post-ACK card action handling', () => {
  const source = ts.createSourceFile('daemon.ts', readFileSync(new URL('../daemon.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest)
  const names = new Set(['cardActionLabel', 'rawCardFromActionResult', 'sendActionReceipt', 'publishCardActionResult',
    'publishCardActionFailure', 'withBusinessOutcome', 'handleCardAction'])
  const functions = source.statements.filter(statement =>
    ts.isFunctionDeclaration(statement) && statement.name && names.has(statement.name.text))
  const js = ts.transpileModule(functions.map(fn => fn.getText(source)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
  const make = new Function('feishu', 'sessions', 'logError', 'formatFeishuError', 'redactMemberIds',
    `${js}\nreturn { publish: publishCardActionResult, handle: handleCardAction, failure: publishCardActionFailure }`)

  const harness = () => {
    const replies: string[] = []
    const pending = { panelId: 'panel', cardMessageId: 'message' }
    const session = {
      modelCustomPrompt: pending as typeof pending | null,
      async onModelPanelCancel() { this.modelCustomPrompt = null },
    }
    const { publish } = make({
      updateCard: async () => { throw { code: 230031, msg: 'rejected for user ids: [ou_hidden]', log_id: 'trace' } },
      sendTextRaw: async (_chatId: string, text: string) => { replies.push(text); return 'ok' },
    }, new Map([['chat', session]]), () => {}, formatFeishuError, redactMemberIds)
    const run = async (kind: string, message: string, panelId = 'panel') => {
      const result = { ...actionCardResponse(testCard), __businessOk: true, __businessMessage: message }
      await publish({ context: { open_chat_id: 'chat', open_message_id: 'message' },
        action: { value: { kind, panel_id: panelId } } }, result)
      return result
    }
    return { replies, run, session }
  }

  test('task details are sent by the current chat session without replacing the main card or posting a receipt', async () => {
    const sent: string[] = []
    const receipts: string[] = []
    const sessions = new Map([['chat', {
      async showBackgroundTaskDetail(id: string) {
        if (id !== 'known') throw new Error('任务详情已过期')
        sent.push(id)
      },
    }]])
    const { handle, publish, failure } = make({
      sendTextRaw: async (_chatId: string, text: string) => { receipts.push(text); return 'ok' },
    }, sessions, () => {}, formatFeishuError, redactMemberIds)
    const click = async (chatId: string, detailId: string) => {
      const event = { context: { open_chat_id: chatId, open_message_id: 'main' },
        action: { value: { kind: 'background_detail', detail_id: detailId, chat_id: 'chat' } } }
      await handle(event).then((result: unknown) => publish(event, result), (error: unknown) => failure(event, error))
    }
    await click('chat', 'known')
    expect(sent).toEqual(['known'])
    expect(receipts).toEqual([])
    await click('chat', 'expired')
    await click('other', 'known')
    expect(sessions.size).toBe(1)
    expect(sent).toEqual(['known'])
    expect(receipts).toHaveLength(2)
    for (const text of receipts) expect(text).toContain('任务详情已过期')
  })

  test('the actual result and the update error arrive together without member ids', async () => {
    const h = harness()
    expect((await h.run('worktree_disband', '已删除分支')).__businessOk).toBe(true)
    expect(h.replies).toHaveLength(1)
    expect(h.replies[0]).toContain('已删除分支')
    expect(h.replies[0]).toContain('code=230031 message=rejected for user ids: […] log_id=trace')
  })

  test('only a matching model prompt is released after a failed update, allowing another click', async () => {
    const h = harness()
    await h.run('model_custom_prompt', '等待模型名', 'old')
    expect(h.session.modelCustomPrompt).not.toBeNull()
    expect((await h.run('model_custom_prompt', '等待模型名')).__businessOk).toBe(false)
    expect(h.session.modelCustomPrompt).toBeNull()
    expect(h.replies.at(-1)).toContain('已取消等待模型名')
  })
})
