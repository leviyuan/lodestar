import { afterEach, beforeEach, expect, test } from 'bun:test'
import { resetFeishuMock, sentCards } from './feishu-test-mock'
import type { AgentRunSnapshot } from './agent-run-types'

const { createAgentCards } = await import('./agent-cards-runtime')
const cardkit = await import('./cardkit')
const originalFetch = globalThis.fetch
const cardId = 'completed_task_stream_reopen'

beforeEach(resetFeishuMock)
afterEach(async () => {
  globalThis.fetch = originalFetch
  await cardkit.dispose(cardId)
})

test('appending a delegation to a completed card reopens streaming and closes it after the new result', async () => {
  let streaming = true
  const requests: Array<{ method: string; streaming?: boolean; code: number }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = JSON.parse(String(init?.body))
    if (url.pathname.endsWith('/id_convert')) return Response.json({ code: 0, data: { card_id: cardId } })
    const method = init?.method ?? 'GET'
    if (method === 'PATCH') {
      streaming = JSON.parse(body.settings).config.streaming_mode
      requests.push({ method, streaming, code: 0 })
      return Response.json({ code: 0 })
    }
    const code = streaming ? 0 : 300309
    requests.push({ method, code })
    return Response.json({ code, msg: code ? 'streaming mode is closed' : 'ok' })
  }) as typeof fetch
  const cards = createAgentCards()
  const task = (runId: string): AgentRunSnapshot => ({
    runId, chatId: 'stream-test-chat', sessionName: 'test', workDir: '/repo',
    description: '检查任务', prompt: '请检查', status: 'running', depth: 0, createdAt: new Date(0).toISOString(), workers: [],
  })
  const first = task('first')
  await cards.add(first)
  await cards.update({ ...first, status: 'completed' }, true)
  expect(streaming).toBe(false)
  const second = task('second')
  await cards.add(second)
  expect(streaming).toBe(true)
  await cards.update({ ...second, status: 'completed' }, true)
  expect(requests.some(request => request.code === 300309)).toBe(true)
  expect(requests.some(request => request.method === 'PATCH' && request.streaming === true)).toBe(true)
  expect(streaming).toBe(false)
  expect(requests.at(-1)).toEqual({ method: 'PATCH', streaming: false, code: 0 })
  expect(sentCards).toHaveLength(1)
})
