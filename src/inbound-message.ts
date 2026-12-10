import { feishuErrorDetails, formatFeishuError, redactMemberIds } from './feishu-errors'

/** Message freshness is measured when the daemon accepts the WS event, not
 * when a per-chat FIFO eventually gets around to processing it. */
export function isStaleAtReceipt(
  createTime: number,
  receivedAt: number,
  thresholdMs: number,
): boolean {
  return createTime > 0 && receivedAt - createTime > thresholdMs
}

/** One incoming text is consumed by exactly one pending interaction. Lower
 * priority Agent routing runs only when this returns false. */
export async function consumePendingTextInput(handlers: {
  reply(): Promise<boolean>
  hasQuestion(): boolean
  answerQuestion(): Promise<void>
}): Promise<boolean> {
  if (await handlers.reply()) return true
  if (!handlers.hasQuestion()) return false
  await handlers.answerQuestion()
  return true
}

export interface InboundMessageResource {
  key: string
  type: 'image' | 'file'
  name?: string
  displayText: string
}

export function inboundResourceDownloadFailureText(messageType: unknown, error?: unknown): string {
  const label = messageType === 'media' ? '视频' : messageType === 'image' ? '图片' : '文件'
  if (error === undefined || error === null || error === '') {
    return `❌ 收到的${label}下载失败，未转交给 Agent。`
  }
  const details = feishuErrorDetails(error)
  const isDomException = typeof DOMException !== 'undefined' && error instanceof DOMException
  const isApiError = !isDomException && (
    (error instanceof Error && error.name === 'FeishuRequestError')
    || typeof details.status === 'number'
    || details.logId !== undefined
    || (details.code !== undefined && /^\d{4,}$/.test(String(details.code)))
  )
  const rawReason = isApiError
    ? formatFeishuError(error)
    : (error instanceof Error ? (error.message || error.name) : String(error)).trim()
  const reason = redactMemberIds(rawReason)
  const note = messageType === 'image' && String(details.code ?? '') === '234037'
    ? ' 备注：飞书图片消息不支持分片下载（上限 100 MB），改用「文件」发送即可不受此限制。'
    : ''
  return reason
    ? `❌ 收到的${label}下载失败，未转交给 Agent：${reason}${note}`
    : `❌ 收到的${label}下载失败，未转交给 Agent。`
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Map Feishu's native attachment message types onto the resource download
 * API. Video messages arrive as `media`, but their binary payload is fetched
 * with `type=file`; `image_key` is only the video's preview thumbnail. */
export function inboundMessageResource(
  messageType: unknown,
  content: unknown,
): InboundMessageResource | null {
  if (!content || typeof content !== 'object') return null
  const body = content as Record<string, unknown>

  if (messageType === 'image') {
    const key = nonEmptyString(body.image_key)
    return key ? { key, type: 'image', displayText: '' } : null
  }

  if (messageType !== 'file' && messageType !== 'media') return null
  const key = nonEmptyString(body.file_key)
  if (!key) return null
  const name = nonEmptyString(body.file_name)
  const kind = messageType === 'media' ? 'video' : 'file'
  return {
    key,
    type: 'file',
    ...(name ? { name } : {}),
    displayText: name ? `(${kind}: ${name})` : '',
  }
}
