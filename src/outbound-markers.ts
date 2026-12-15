import { realpathSync, statSync, type Stats } from 'node:fs'
import { CONFIG_FILE } from './paths'

const SEND_MARKER = '[[send:'

/** 定时冲刷不能截断标记。跨增量只记匹配到的前缀和可能的第一个右括号，不重复累计或扫描文件路径。 */
export function sendMarkerTail(text: string): string {
  const close = text.lastIndexOf(']]')
  const line = text.slice(Math.max(text.lastIndexOf('\n') + 1, close < 0 ? 0 : close + 2))
  if (line.includes(SEND_MARKER)) return line.endsWith(']') ? SEND_MARKER + ']' : SEND_MARKER
  for (let length = SEND_MARKER.length - 1; length > 0; length--) {
    const prefix = SEND_MARKER.slice(0, length)
    if (line.endsWith(prefix)) return prefix
  }
  return ''
}

export interface SendMarkerScan {
  paths: string[]
  nextOffset: number
}

/** Incrementally scans `text` from `startOffset` for complete single-line `[[send: …]]` markers,
 * matching `/\[\[send:([^\n]*?)\]\]/g` linearly. Returns newly completed marker paths and the safe
 * resume offset so streamed deltas trigger each complete marker once, immediately upon `]]`. */
export function scanSendMarkerPaths(text: string, startOffset = 0): SendMarkerScan {
  const offset = Math.max(0, Math.min(startOffset, text.length))
  const paths: string[] = []
  // Next `]]` and line break after the current marker; markers only move forward, so each of
  // these is searched past its last answer and the text is scanned once.
  let close = -2
  let lineEnd = -2
  let lastEnd = offset
  for (let start = text.indexOf(SEND_MARKER, offset); start >= 0;) {
    const body = start + SEND_MARKER.length
    if (close !== -1 && close < body) close = text.indexOf(']]', body)
    if (close === -1) break
    if (lineEnd < body) {
      lineEnd = text.indexOf('\n', body)
      if (lineEnd < 0) lineEnd = text.length
    }
    if (close > lineEnd) {
      start = text.indexOf(SEND_MARKER, start + 1)
      continue
    }
    const path = text.slice(body, close).trim()
    if (path) paths.push(path)
    lastEnd = close + 2
    start = text.indexOf(SEND_MARKER, lastEnd)
  }
  // Single-line markers never cross `\n`; any unclosed prefix before the last `\n` can never match.
  const lastLineStart = text.lastIndexOf('\n') + 1
  return { paths, nextOffset: Math.max(lastEnd, lastLineStart) }
}

/** Paths of `[[send: …]]` markers, matched exactly as `/\[\[send:([^\n]*?)\]\]/g` and trimmed. */
export function extractSendMarkerPaths(text: string): string[] {
  return scanSendMarkerPaths(text, 0).paths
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
