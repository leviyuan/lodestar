import { realpathSync, statSync, type Stats } from 'node:fs'
import { findMarkdownCodeRanges } from './markdown-code'
import { CONFIG_FILE } from './paths'

const SEND_MARKER = '[[send:'
/** 手机加急通知的标签。`notify` 是旧名，和发通知卡的 `feishu-notify` Skill 容易搞混，已经改掉；
 * 改名前开始的会话会照着自己的历史继续写旧名，所以仍然认。 */
const NOTICE_MARKERS = ['[[notice:', '[[notify:']
const NOTICE_HEAD_RE = /^\[\[(?:notice|notify)[:：]/

/** 定时冲刷不能截断标记。跨增量只记匹配到的前缀和可能的第一个右括号，不重复累计或扫描标记内容。 */
export function openMarkerTail(text: string): string {
  const close = text.lastIndexOf(']]')
  const line = text.slice(Math.max(text.lastIndexOf('\n') + 1, close < 0 ? 0 : close + 2))
  let tail = ''
  for (const marker of [SEND_MARKER, ...NOTICE_MARKERS]) {
    if (line.includes(marker)) return line.endsWith(']') ? marker + ']' : marker
    for (let length = marker.length - 1; length > tail.length; length--) {
      if (line.endsWith(marker.slice(0, length))) tail = marker.slice(0, length)
    }
  }
  return tail
}

/** 去掉围栏代码块里的标记：那里是在讲解或引用，不执行。`start` 是标记所在行的行首，按位置递增，与代码区各走一遍。
 * 只看更早一行开始的围栏：行内代码不跨行，不算；这些行都已写完，所以流式扫描与全文扫描的结论一致。 */
function outsideFences<T extends { start: number }>(text: string, markers: T[]): T[] {
  if (!markers.length || (!text.includes('```') && !text.includes('~~~'))) return markers
  const ranges = findMarkdownCodeRanges(text)
  let next = 0
  return markers.filter(({ start }) => {
    while (next < ranges.length && ranges[next]!.end <= start) next++
    return !(next < ranges.length && ranges[next]!.start < start)
  })
}

export interface SendMarkerScan {
  paths: string[]
  nextOffset: number
}

/** Incrementally scans `text` from `startOffset` for complete single-line `[[send: …]]` markers,
 * matching `/\[\[send:([^\n]*?)\]\]/g` linearly, except those inside a fenced code block. Returns newly
 * completed marker paths and the safe resume offset so streamed deltas trigger each complete marker
 * once, immediately upon `]]`. */
export function scanSendMarkerPaths(text: string, startOffset = 0): SendMarkerScan {
  const offset = Math.max(0, Math.min(startOffset, text.length))
  const markers: Array<{ start: number; path: string }> = []
  // Next `]]` and line break after the current marker; markers only move forward, so each of
  // these is searched past its last answer and the text is scanned once.
  let close = -2
  let lineEnd = -2
  let lineStart = 0
  let lastEnd = offset
  for (let start = text.indexOf(SEND_MARKER, offset); start >= 0;) {
    const body = start + SEND_MARKER.length
    if (close !== -1 && close < body) close = text.indexOf(']]', body)
    if (close === -1) break
    if (lineEnd < body) {
      lineEnd = text.indexOf('\n', body)
      if (lineEnd < 0) lineEnd = text.length
      lineStart = text.lastIndexOf('\n', start) + 1
    }
    if (close > lineEnd) {
      start = text.indexOf(SEND_MARKER, start + 1)
      continue
    }
    const path = text.slice(body, close).trim()
    if (path) markers.push({ start: lineStart, path })
    lastEnd = close + 2
    start = text.indexOf(SEND_MARKER, lastEnd)
  }
  // Single-line markers never cross `\n`; any unclosed prefix before the last `\n` can never match.
  const lastLineStart = text.lastIndexOf('\n') + 1
  return {
    paths: outsideFences(text, markers).map(marker => marker.path),
    nextOffset: Math.max(lastEnd, lastLineStart),
  }
}

/** Trimmed paths of the `[[send: …]]` markers outside fenced code blocks, otherwise matched exactly as
 * `/\[\[send:([^\n]*?)\]\]/g`. */
export function extractSendMarkerPaths(text: string): string[] {
  return scanSendMarkerPaths(text, 0).paths
}

/** 推到手机和群列表的文字上限 40 个字，通知标签和出错原因共用：半角字符（英文、数字、空格）两个算一个字。 */
const PUSH_MAX_COLUMNS = 80

/** 太长的截掉并加 `…`，免得把末尾的群名挤掉。手机通知栏只有一行（实测 13 个字），放不下的由手机自己截；
 * 卡片上的通知框显示全文。 */
export function clipNotice(text: string): string {
  let columns = 0
  let clipped = ''
  for (const char of text) {
    columns += char.codePointAt(0)! < 0x100 ? 1 : 2
    if (columns > PUSH_MAX_COLUMNS) return `${clipped.trimEnd()}…`
    clipped += char
  }
  return clipped
}

/** 整行就是一个 `[[notice: 文字]]` 时返回其中的文字；提示词把标签写在反引号里，照抄反引号的也算。 */
export function noticeLineText(line: string): string {
  let tag = line.trim()
  if (tag.startsWith('`') && tag.endsWith('`')) tag = tag.slice(1, -1).trim()
  const head = NOTICE_HEAD_RE.exec(tag)
  if (!head || !tag.endsWith(']]')) return ''
  const text = tag.slice(head[0].length, -2).trim()
  return text.includes(']]') || text.includes('\n') ? '' : text
}

/** 正文里独占一行的通知标签。围栏代码块里的是在讲解或引用，不算。 */
function noticeTags(text: string): Array<{ start: number; end: number; text: string }> {
  if (!text.includes('[[noti')) return []
  const tags: Array<{ start: number; end: number; text: string }> = []
  let start = 0
  for (const line of text.split('\n')) {
    const body = noticeLineText(line)
    if (body) tags.push({ start, end: start + line.length, text: body })
    start += line.length + 1
  }
  return outsideFences(text, tags)
}

/** 模型用 `[[notice: 文字]]` 请求的通知：取这段正文里最后一个，原文不截。没有为 undefined。 */
export function agentNoticeText(text: string): string | undefined {
  return noticeTags(text).at(-1)?.text
}

/** 通知框在段落记录里存成一行标签，和正文走同一条写卡路径；`noticeLineText` 据此认出它。 */
export function agentNoticeTag(text: string): string {
  return `[[notice: ${text}]]`
}

/** 正文不显示通知标签：去掉整行；前面已是空行（或在开头）时，后面的空行一并去掉，不留双倍空行。 */
export function stripAgentNotices(text: string): string {
  const kept: string[] = []
  // 只记已保留内容的最后两个字符。对拼接中的长字符串查结尾，每次都会整段复制一遍，标签多时是平方级。
  let tail = ''
  let last = 0
  for (const tag of noticeTags(text)) {
    const piece = text.slice(last, tag.start)
    kept.push(piece)
    tail = (tail + piece.slice(-2)).slice(-2)
    last = tag.end + 1
    if (!tail || tail === '\n\n') while (text[last] === '\n') last++
  }
  return last ? kept.join('') + text.slice(last) : text
}

const MSYS_DRIVE_PREFIX_RE = /^\/([a-zA-Z])\//

/** Normalize an outbound file path so the daemon can actually read it.
 * On Windows, MSYS / Git Bash emit drive paths as `/c/Users/...`
 * (= `C:\Users\...`); Node's fs treats a leading `/` as "root of the
 * current drive" and stats `C:\c\Users\...` instead, so the upload
 * fails with ENOENT. Rewrite the MSYS drive prefix to a native
 * `C:\...` path. No-op on non-Windows (where `/c/...` is a legit
 * absolute path) and on anything that doesn't match the single-letter
 * drive prefix (`/home`, `/tmp`, `C:\...`, `C:/...`). `platform` is a
 * parameter so the Windows branch can be exercised from Linux tests. */
export function normalizeOutboundPath(p: string, platform: string = process.platform): string {
  if (platform !== 'win32') return p
  const m = MSYS_DRIVE_PREFIX_RE.exec(p)
  if (!m) return p
  return `${m[1].toUpperCase()}:\\` + p.slice(m[0].length).replace(/\//g, '\\')
}

/** `[[send:]]` 的目标是不是 Lodestar 配置文件（`CONFIG_FILE`，含 `LODESTAR_CONFIG` 指定的文件；内有飞书应用密钥与中转站 Key）。
 * 按目标文件比较：软链接按指向的文件，同一文件的硬链接或大小写不同的写法也算。只防误发，不是安全边界——Agent 有 shell，
 * 本就能读取并打印配置。配置文件或目标读不到时不算。 */
export function isLodestarConfigFile(path: string, configFile: string = CONFIG_FILE): boolean {
  let config: Stats
  let target: Stats
  try {
    config = statSync(configFile)
    target = statSync(path)
  } catch { return false }
  // 文件系统不提供 inode（报 0）时只比较 realpath。
  if (config.ino !== 0 && target.ino === config.ino && target.dev === config.dev) return true
  try { return realpathSync(path) === realpathSync(configFile) } catch { return false }
}
