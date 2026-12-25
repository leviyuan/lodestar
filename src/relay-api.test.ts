import { afterEach, expect, test } from 'bun:test'
import { fetchRelayModels } from './relay-api'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })

const reply = (body: unknown, status = 200) => {
  globalThis.fetch = (async () => typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status })) as unknown as typeof fetch
}
const failure = () => fetchRelayModels('https://gateway.test', 'relay-key', 'openai').then(() => 'listed', (error: Error) => error.message)

test.each([
  [401, { message: '无效的令牌' }, '认证失败', 'HTTP 401: 无效的令牌'],
  [401, { error: { message: 'bad relay-key', type: 'one_api_error' } }, '认证失败', 'HTTP 401: code=one_api_error: bad [redacted]'],
  [429, { message: 'slow down' }, '请求受限', 'HTTP 429: slow down'],
  [500, { success: false, message: '操作失败' }, '上游服务异常', 'HTTP 500: 操作失败'],
  [502, '<html>Bad Gateway</html>', '上游服务异常', 'HTTP 502: 响应不是有效 JSON'],
  [200, { success: false, message: '额度不足', data: [] }, '', 'HTTP 200: 额度不足'],
  [200, { object: 'list' }, '模型接口返回异常', '缺少 models 或 data 数组'],
  [200, { data: [] }, '账号未返回可用模型', '模型目录为空'],
])('HTTP %i %j keeps the status and the upstream reason', async (status, body, hint, detail) => {
  reply(body, status)
  const message = await failure()
  expect(message).toStartWith(hint)
  expect(message).toContain(detail)
  expect(message).not.toContain('relay-key')
})

test('a failure keeps the wait the site asked for', async () => {
  globalThis.fetch = (async () => Response.json({ message: 'slow down' }, { status: 429, headers: { 'retry-after': '3600' } })) as unknown as typeof fetch
  const error = await fetchRelayModels('https://gateway.test', 'relay-key', 'openai').then(() => undefined, error => error)
  expect(error.retryAfterMs).toBe(3_600_000)
})

test('a site that lists models is working, whatever else its answer says', async () => {
  for (const body of [
    [{ id: 'm-1' }], { models: [{ id: 'm-1' }] }, { code: 'success', data: [{ id: 'm-1' }] }, { code: 20000, message: 'ok', data: [{ id: 'm-1' }] },
  ]) {
    reply(body)
    expect((await fetchRelayModels('https://gateway.test', 'relay-key', 'openai')).map(model => model.id)).toEqual(['m-1'])
  }
})
