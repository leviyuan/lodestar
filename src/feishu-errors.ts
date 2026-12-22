export interface FeishuErrorDetails {
  code?: number | string
  message: string
  logId?: string
  status?: number
  retryAfter?: string | null
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function code(value: unknown): number | string | undefined {
  // Some transports return business codes as decimal strings. Keep network
  // codes (and malformed values) distinct from the numeric API codes.
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value)
  return typeof value === 'number' && Number.isFinite(value) ? value : text(value)
}

function header(headers: unknown, name: string): string | undefined {
  const values = record(headers)
  if (!values) return undefined
  // Native Headers, node-fetch Headers and the SDK's AxiosHeaders expose get().
  if (typeof values.get === 'function') {
    const value = text(values.get.call(headers, name))
    if (value !== undefined) return value
  }
  const key = Object.keys(values).find(key => key.toLowerCase() === name)
  return key === undefined ? undefined : text(values[key])
}

function bodyLogId(body: Record<string, unknown> | undefined): string | undefined {
  return text(body?.logId) ?? text(body?.log_id) ?? text(record(body?.error)?.log_id)
}

/** Read only diagnostic fields: serializing an SDK error can expose its request
 * configuration, including Authorization headers and uploaded file contents. */
export function feishuErrorDetails(raw: unknown): FeishuErrorDetails {
  const outer = record(raw)
  const response = record(outer?.response)
  const data = record(outer?.data)
  const outerCode = code(outer?.code)
  const dataCode = code(data?.code)
  // Some SDK paths reject an HTTP response directly as { data, headers }.
  // Only unwrap diagnostic bodies; task/message business data is not an error.
  // Explicit outer API diagnostics and successful nested data must not be lost.
  const hasOuterApiDetails = typeof outerCode === 'number'
    || (typeof outerCode === 'string' && /^\d+$/.test(outerCode))
    || text(outer?.apiMessage) !== undefined || text(outer?.msg) !== undefined
  const dataIsError = dataCode !== 0 && dataCode !== '0'
    && (dataCode !== undefined || text(data?.msg) !== undefined || bodyLogId(data) !== undefined)
  const body = record(response?.data) ?? (!hasOuterApiDetails && dataIsError ? data : undefined)
  const responseHeaders = response?.headers
  const headers = outer?.headers
  const status = response?.status ?? outer?.status ?? outer?.httpStatus
  return {
    code: code(body?.code) ?? code(outer?.code),
    message: text(body?.apiMessage) ?? text(body?.msg) ?? text(body?.message)
      ?? text(outer?.apiMessage) ?? text(outer?.msg) ?? text(outer?.message) ?? text(raw) ?? 'MISS',
    logId: bodyLogId(body) ?? bodyLogId(outer)
      ?? header(responseHeaders, 'x-tt-logid') ?? header(headers, 'x-tt-logid')
      ?? header(responseHeaders, 'x-request-id') ?? header(headers, 'x-request-id')
      ?? header(responseHeaders, 'request-id') ?? header(headers, 'request-id'),
    status: typeof status === 'number' ? status : undefined,
    retryAfter: text(outer?.retryAfter)
      ?? header(responseHeaders, 'retry-after') ?? header(headers, 'retry-after')
      ?? header(responseHeaders, 'x-ogw-ratelimit-reset') ?? header(headers, 'x-ogw-ratelimit-reset'),
  }
}

/** 飞书的拒绝原因会回显成员 ID（如 `bot is invisible to user ids: [ou_…]`）。展示到群里的文本
 * 去掉 open_id/union_id、成员 ID 列表和 `user_id: …` 取值；code、log_id 和其余原因保留。
 * 单独出现的 ID 只按真实形态（`ou_`/`on_` 加至少 28 位小写字母数字）识别，`on_call`、
 * `project*on_call`、路径等普通文本保持原样。 */
export function redactMemberIds(text: string): string {
  return text
    .replace(/(\b(?:user[_ ]?)?ids?\s*[:：=]\s*)\[[^\]]*\]/gi, '$1[…]')
    .replace(/(\b(?:user|open|union|member)[_ ]?ids?\s*[:：=]\s*)(?!\[|…)[^\s,;，；)\]]+/gi, '$1…')
    .replace(/\b(?:ou|on)_[0-9a-z]{28,}\b/g, '…')
}

/** Redact person identifiers from display-only summaries. This is for
 * persisted previews, not for task content: the latter is user work product. */
export function redactPersonIdentifiers(text: string): string {
  return text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/\b(?:ou|on|od)_[0-9a-z]{8,}\b/gi, '<id>')
    .replace(/(\b(?:user|open|union|member|employee)[_ ]?ids?\s*[:：=]\s*)[^\s,;，；)\]]+/gi, '$1<id>')
}

/** Every displayed API failure names all three fields, even if Feishu omitted one. */
export function formatFeishuError(raw: unknown): string {
  const details = feishuErrorDetails(raw)
  const base = `code=${details.code ?? 'MISS'} message=${details.message} log_id=${details.logId ?? 'MISS'}`
  // 1000040351 = "Incorrect domain name": the app lives on the other cloud.
  const mismatch = String(details.code ?? '') === '1000040351' || /incorrect domain name/i.test(details.message)
  return mismatch
    ? `${base}；应用与当前 [feishu].domain 不匹配（飞书 open.feishu.cn / Lark open.larksuite.com）`
    : base
}

/** Group-facing failure text. Keep unredacted data for the code which must
 * inspect API details, e.g. to identify a rejected temporary group member. */
export function formatChatFeishuError(error: unknown): string {
  return redactMemberIds(formatFeishuError(error))
}
