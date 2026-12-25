import { networkFetch } from './network'
import { tokenSourceErrorMessage } from './token-source-errors'
import { usageRetryAfter } from './usage-cache'

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fieldText(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined
}

/** 上游 JSON 正文里的错误。`failed`：正文自己声明失败（部分兼容入口用 HTTP 200 返回业务错误）；`error` 写明 HTTP 状态、
 * 错误码和上游说明（状态码不能省，认证失败靠它识别），并带上 Retry-After。 */
export function describeApiError(label: string, response: Response, payload: unknown): { failed: boolean; error: Error } {
  const body = object(payload) ? payload : undefined
  const error = object(body?.error) ? body.error : undefined
  const code = fieldText(error?.code ?? error?.type ?? body?.code)
  const message = fieldText(error?.message ?? body?.msg ?? body?.message ?? body?.error)
  const detail = [code !== undefined ? `code=${code}` : '', message].filter(Boolean).join(': ')
  return {
    failed: body?.success === false || body?.error != null || (code !== undefined && code !== '0' && code !== '200'),
    error: Object.assign(new Error(`${label} HTTP ${response.status}${detail ? `: ${detail}` : ''}`),
      { retryAfterMs: usageRetryAfter(response.headers) }),
  }
}

/** 换成带提示、已脱敏的说明再抛出，保留上游要求的等待。 */
export function modelApiError(error: unknown, secrets: string[]): Error {
  return Object.assign(new Error(tokenSourceErrorMessage(error, secrets)), { retryAfterMs: (error as { retryAfterMs?: number }).retryAfterMs })
}

/** 部分兼容入口以 HTTP 200 返回业务错误，必须先检查正文再读 data。 */
export async function fetchApiModelData(url: string, token: string, label: string): Promise<Record<string, unknown>[]> {
  try {
    if (!token.trim()) throw new Error(`${label}: 请填写 API Key`)
    return await requestModelData(url, token, label)
  } catch (error) {
    throw modelApiError(error, [token])
  }
}

async function requestModelData(url: string, token: string, label: string): Promise<Record<string, unknown>[]> {
  const response = await networkFetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  })
  const text = await response.text()
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch (error) {
    throw new Error(`${label} HTTP ${response.status}: 响应不是有效 JSON`, { cause: error })
  }
  const body = object(payload) ? payload : undefined
  const failure = describeApiError(label, response, payload)
  if (!response.ok || failure.failed) throw failure.error
  if (!Array.isArray(body?.data)) throw new Error(`${label} 缺少 data 数组`)
  if (!body.data.length) throw new Error(`${label} 模型目录为空`)
  if (!body.data.every(object)) throw new Error(`${label} 模型目录包含无效条目`)
  return body.data
}
