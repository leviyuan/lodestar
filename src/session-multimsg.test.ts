import { beforeEach, expect, test } from 'bun:test'
import { resetFeishuMock } from './feishu-test-mock'
import { INTERNAL_REQUESTER } from './requester-tenant'

// feishu-test-mock 必须先注册，session-multimsg 才会拿到共享的 Feishu 替身。
const { onMultiMessageInbound } = await import('./session-multimsg')

beforeEach(resetFeishuMock)

test('合并后的一批带上每条有内容的消息，供自动 BTW 逐条转发', async () => {
  const accepted: unknown[][] = []
  const session: any = { chatId: 'oc_1', multiMsgBuffer: null, multiMsgReactions: new Map(),
    acceptGroupMessage: async (...args: unknown[]) => { accepted.push(args) } }
  const send = (text: string, files: string[], messageId: string) =>
    onMultiMessageInbound(session, text, files, 'ou_1', messageId, INTERNAL_REQUESTER)

  expect(await send('>>>', [], 'om_open')).toBe(true)
  expect(await send('登录页要点两次', [], 'om_text')).toBe(true)
  expect(await send('', ['/tmp/a.png'], 'om_image')).toBe(true)
  expect(accepted).toEqual([])
  expect(await send('<<< 先查原因', [], 'om_close')).toBe(true)

  expect(accepted).toEqual([['登录页要点两次\n\n[file: /tmp/a.png]\n\n\n先查原因', [], 'ou_1', ['om_text', 'om_image', 'om_close'], INTERNAL_REQUESTER]])
  expect(await send('普通消息', [], 'om_plain')).toBe(false)
})
