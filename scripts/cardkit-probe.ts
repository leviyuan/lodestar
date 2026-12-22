#!/usr/bin/env bun
/** Probe JSON + id_convert, card references and deliberately empty Markdown.
 * Each path is independent. Rejected variants are part of the experiment. */
import { randomUUID } from 'node:crypto'
import { networkFetch } from '../src/network'
import { readFeishuResponse } from '../src/feishu-retry'
import { formatFeishuError, redactMemberIds } from '../src/feishu-errors'

const targetName = process.argv[2]?.trim()
if (!targetName) {
  console.error('usage: bun scripts/cardkit-probe.ts <chat_name|chat_id>')
  process.exit(1)
}

const feishu = await import('../src/feishu')
const cardkit = await import('../src/cardkit')
const chats = await feishu.listNormalChatIdsByName()
const matches = [...chats].flatMap(([name, ids]) => name === targetName ? ids : ids.filter(id => id === targetName))
if (matches.length !== 1) throw new Error('未能唯一确定测试群，请指定 chat_id')
const [chatId] = matches

async function http(method: string, path: string, body: object) {
  const token = await feishu.getTenantToken()
  const res = await networkFetch(`${feishu.OPEN_API_BASE}${path}`, {
    method, signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return (await readFeishuResponse(res, 'Card Kit probe')).data
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} MISS`)
  return value
}

// The raw IM route is intentional for invalid reference types and empty Markdown.
// Production sendCard normalizes the latter before sending.
async function sendRaw(content: object): Promise<string> {
  const data = await http('POST', '/im/v1/messages?receive_id_type=chat_id', {
    receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(content), uuid: randomUUID(),
  })
  return requireId(data?.message_id, 'message_id')
}

const describeError = (error: unknown) => redactMemberIds(formatFeishuError(error))

async function attempt(label: string, run: () => Promise<unknown>, required = true): Promise<boolean> {
  try {
    await run()
    console.log(label, 'OK')
    return true
  } catch (error) {
    console.error(label, describeError(error))
    if (required) process.exitCode = 1
    return false
  }
}

async function convert(messageId: string): Promise<string> {
  try { return await cardkit.convertMessageToCard(messageId) }
  catch (error) {
    await feishu.closeUninitializedCard(messageId, '测试卡片初始化失败')
    throw error
  }
}

// The probe uses the streaming text endpoint, unlike production static blocks.
// Keep its sequence through the terminal PATCH, even after a rejected variant.
async function withCard(cardId: string, probe: (put: (elementId: string, content: string) => Promise<unknown>) => Promise<void>) {
  const base = `/cardkit/v1/cards/${encodeURIComponent(cardId)}`
  let sequence = 0
  const put = (id: string, content: string) => http('PUT', `${base}/elements/${id}/content`, {
    content, sequence: ++sequence, uuid: randomUUID(),
  })
  let completed = false
  try {
    await probe(put)
    completed = true
  } finally {
    const closed = await attempt('关闭流式状态', () => http('PATCH', `${base}/settings`, {
      settings: JSON.stringify({ config: { streaming_mode: false } }), sequence: ++sequence, uuid: randomUUID(),
    }))
    if (completed && !closed) throw new Error('测试卡片未能关闭流式状态')
  }
}

const minimalCard = (path: 'A' | 'B') => ({
  schema: '2.0',
  config: { update_multi: true, streaming_mode: true, streaming_config: { print_strategy: 'fast' } },
  body: { elements: [{ tag: 'markdown', element_id: `probe${path}_md`, content: `[${path}] initial` }] },
})

await attempt('PATH A · sendCard + id_convert', async () => {
  let failure: unknown
  const messageId = await feishu.sendCard(chatId, minimalCard('A'), error => { failure = error })
  if (!messageId?.trim()) throw failure ?? new Error('message_id MISS')
  await withCard(await convert(messageId), async put => {
    await put('probeA_md', '[A] initial 流式追加文本测试 PATH-A')
  })
})

await attempt('PATH B · POST /cards', async () => {
  const data = await http('POST', '/cardkit/v1/cards', {
    type: 'card_json', data: JSON.stringify(minimalCard('B')),
  })
  const cardId = requireId(data?.card_id, 'card_id')
  await withCard(cardId, async put => {
    let sent = false
    for (const type of ['card', 'card_id', 'card_template']) {
      if (await attempt(`  type=${type}`, () => sendRaw({ type, data: { card_id: cardId } }), false)) sent = true
    }
    if (!sent) throw new Error('所有卡片引用方式都未收到 message_id')
    await put('probeB_md', '[B] initial 流式追加 PATH-B')
  })
})

const candidates = [
  { name: 'short ascii to thinking',   eid: 'thinking',    content: 'hello world' },
  { name: 'short ascii to assistant',  eid: 'assistant',   content: 'hello world' },
  { name: 'longer cn to thinking',     eid: 'thinking',    content: '正在分析任务步骤……' },
  { name: 'markdown header to thinking', eid: 'thinking',  content: '## step1\n- read README\n- write code' },
  { name: 'fenced code block',         eid: 'thinking',    content: '```bash\nls -la\n```' },
  { name: 'empty string',              eid: 'thinking',    content: '' },
  { name: 'starts empty + 1 char',     eid: 'thinking',    content: ' ' },
]

await attempt('PATH C · empty Markdown', async () => {
  const messageId = await sendRaw({
    schema: '2.0',
    config: { update_multi: true, streaming_mode: true },
    body: {
      elements: [
        { tag: 'markdown', element_id: 'thinking', content: '' },
        { tag: 'markdown', element_id: 'assistant', content: '' },
        { tag: 'markdown', element_id: 'footer', content: 'working' },
      ],
    },
  })
  await withCard(await convert(messageId), async put => {
    let accepted = false
    for (const c of candidates) {
      if (await attempt(`  ${c.name} (${c.eid})`, () => put(c.eid, c.content), false)) accepted = true
    }
    if (!accepted) throw new Error('所有流式文本写入均失败')
  })
})
