import { closeOpenMarkdownFence } from '../markdown-code'

const DEFAULT_TASK_CONTENT_CHARS = 360

/** Card JSON bytes the results of one task row may take; a delegated run splits them among its
 * workers. Card Kit rejects a card over about 30 KB (200860) and every row of the shared task card
 * must fit a card on its own; the rest of a row (task, status, recent steps) normally takes a few KB. */
export const TASK_RESULT_PREVIEW_BYTES = 20_000
/** A failure reason takes at most this much of it (about 2000 CJK characters). */
export const TASK_ERROR_PREVIEW_BYTES = 6_000
/** Results never shrink below this, so a crowded row still shows a readable excerpt. */
export const TASK_MIN_PREVIEW_BYTES = 1_000
/** Row Markdown above which its results shrink, leaving room for the rest of the card JSON. */
export const TASK_PANEL_MAX_BYTES = 28_000

/** Keep the task request identifiable without putting the full prompt in the card. */
export function compactTaskContent(value: string, maxChars = DEFAULT_TASK_CONTENT_CHARS): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (!normalized) return '说明 MISS'
  if (normalized.length <= maxChars) return normalized
  const receipt = '_任务内容已精简，完整内容仅用于执行。_'
  const available = Math.max(1, maxChars - receipt.length - 2)
  return `${normalized.slice(0, available)}…\n\n${receipt}`
}

const RESULT_TRUNCATED_RECEIPT = '_结果超过卡片安全上限，已截断。_'

/** Bytes `text` adds to a card's JSON: UTF-8 after JSON string escaping. */
export function cardJsonBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - 2
}

/** The longest prefix of `text` within `maxBytes` UTF-8 bytes. It ends between characters, never
 * inside a multi-byte sequence or between the two halves of a surrogate pair. */
export function sliceUtf8Bytes(text: string, maxBytes: number): string {
  let bytes = 0
  let index = 0
  while (index < text.length) {
    const code = text.codePointAt(index)!
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code <= 0xffff ? 3 : 4
    if (bytes + size > maxBytes) break
    bytes += size
    index += size === 4 ? 2 : 1
  }
  return text.slice(0, index)
}

/** Bound result Markdown by the bytes it adds to the card JSON once `render`ed: Card Kit rejects a
 * card over about 30 KB, whatever the character count. Ordinary results stay complete; a cut ends
 * with `…`, closes an open code fence (else the notice and every later section would turn into
 * code) and says the result was truncated. */
export function boundedResultBytes(
  value: string,
  maxBytes: number,
  render: (markdown: string) => string = markdown => markdown,
  receipt = RESULT_TRUNCATED_RECEIPT,
): string {
  // Rendered, a character takes at least half a byte (only whitespace trimmed inside math delimiters
  // takes less), so a far longer result is cut without rendering all of it on every card update.
  const whole = value.length <= maxBytes * 4 ? render(value) : null
  if (whole !== null && cardJsonBytes(whole) <= maxBytes) return whole
  const receiptBytes = cardJsonBytes(`…\n\n${receipt}`)
  let allowance = Math.max(0, maxBytes - receiptBytes)
  for (let attempt = 1; ; attempt++) {
    const cut = render(`${closeOpenMarkdownFence(`${sliceUtf8Bytes(value, allowance)}…`)}\n\n${receipt}`)
    const size = cardJsonBytes(cut)
    if (size <= maxBytes || allowance === 0) return cut
    // HTML and JSON escaping make the rendered text larger than its source: scale the cut to the
    // room the notice leaves, and halve once that has not converged so an odd text still ends quickly.
    const scaled = Math.floor(allowance * (maxBytes - receiptBytes) / Math.max(1, size - receiptBytes))
    allowance = Math.max(0, Math.min(allowance - 1, scaled, attempt >= 8 ? allowance >> 1 : allowance))
  }
}

/** Bound diagnostic prose without cutting an HTML entity introduced by its escaping function. */
export function diagnosticPreview(value: string, maxBytes: number, escape: (text: string) => string): string {
  return boundedResultBytes(value, maxBytes, escape, '详情过长，已截断。')
}
