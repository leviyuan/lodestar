export interface TextRange { start: number; end: number }

function regexEscape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Markdown fenced-code ranges, preserving variable fence lengths. */
export function findMarkdownFenceRanges(text: string): TextRange[] {
  const fenced: TextRange[] = []
  // A backtick fence's info string holds no backtick: "```js``` text" is inline code, not a
  // fence that would leave the rest of the text unescaped (as in closeOpenMarkdownFence).
  const opener = /^(?: {0,3})(?:(`{3,})[^`\n]*|(~{3,})[^\n]*)(?:\n|$)/gm
  let cursor = 0
  while (cursor < text.length) {
    opener.lastIndex = cursor
    const match = opener.exec(text)
    if (!match) break
    const marker = (match[1] ?? match[2])!
    const close = new RegExp(
      `^(?: {0,3})${regexEscape(marker[0])}{${marker.length},}[ \\t]*(?:\\n|$)`,
      'gm',
    )
    close.lastIndex = match.index + match[0].length
    const closing = close.exec(text)
    const end = closing ? closing.index + closing[0].length : text.length
    fenced.push({ start: match.index, end })
    cursor = end
  }
  return fenced
}

/** Markdown fenced-code and inline-code ranges, preserving variable fence lengths. Callers
 * escape only the text outside these ranges, so a range must never cover what renders as
 * prose; both rules follow CommonMark. */
export function findMarkdownCodeRanges(text: string): TextRange[] {
  const fenced = findMarkdownFenceRanges(text)

  const ranges = [...fenced]
  const gaps: TextRange[] = []
  let last = 0
  for (const range of fenced) {
    if (last < range.start) gaps.push({ start: last, end: range.start })
    last = range.end
  }
  if (last < text.length) gaps.push({ start: last, end: text.length })

  for (const gap of gaps) {
    let lineStart = gap.start
    for (const line of text.slice(gap.start, gap.end).split('\n')) {
      for (const span of inlineCodeSpans(line)) {
        ranges.push({ start: lineStart + span.start, end: lineStart + span.end })
      }
      lineStart += line.length + 1
    }
  }
  return ranges.sort((a, b) => a.start - b.start)
}

/** Code spans on one line, as CommonMark pairs them: a backtick run is closed only by the next
 * run of exactly its length ("`a``" holds none, "``a`b``" one), a run with no partner is
 * literal text, and a backslash keeps the backtick after it from opening a span (inside a span
 * it is literal, so it does not stop one closing). */
export function inlineCodeSpans(line: string): TextRange[] {
  const runs = Array.from(line.matchAll(/`+/g), match => ({ start: match.index!, end: match.index! + match[0].length }))
  // Runs of each length in order; openers only move forward, so each list is passed once.
  const byLength = new Map<number, { runs: number[]; next: number }>()
  runs.forEach((run, index) => {
    const same = byLength.get(run.end - run.start) ?? { runs: [], next: 0 }
    same.runs.push(index)
    byLength.set(run.end - run.start, same)
  })
  const spans: TextRange[] = []
  for (let index = 0; index < runs.length; index++) {
    let start = runs[index]!.start
    let backslashes = 0
    while (line[start - 1 - backslashes] === '\\') backslashes++
    if (backslashes % 2) start++
    const closers = byLength.get(runs[index]!.end - start)
    if (!closers) continue
    while (closers.next < closers.runs.length && closers.runs[closers.next]! <= index) closers.next++
    const close = closers.runs[closers.next]
    if (close === undefined) continue
    spans.push({ start, end: runs[close]!.end })
    index = close
  }
  return spans
}

/** `transform` the prose between code ranges; the code itself is kept, or passed through `code`. */
export function transformMarkdownProse(text: string, transform: (prose: string) => string, code?: (code: string) => string): string {
  if (!text) return text
  const ranges = findMarkdownCodeRanges(text)
  if (!ranges.length) return transform(text)
  let out = ''
  let last = 0
  for (const range of ranges) {
    if (range.start > last) out += transform(text.slice(last, range.start))
    out += code ? code(text.slice(range.start, range.end)) : text.slice(range.start, range.end)
    last = Math.max(last, range.end)
  }
  if (last < text.length) out += transform(text.slice(last))
  return out
}

export interface Delimiter {
  open: string
  close: string
  /** A backslash right before the opener or the closer disables it, as `(?<!\\)`. */
  escapable?: boolean
}

/** Spans exactly as the global regex `/o1([\s\S]{minBody,}?)c1|o2([\s\S]{minBody,}?)c2/g` (with
 * `(?<!\\)` before both delimiters of an escapable pair) matches them, in linear time. The lazy
 * regex rescans the rest of the text for every unclosed opener, which is quadratic in
 * model-controlled text. */
export function delimitedSpans(text: string, delimiters: Delimiter[], minBody: number):
  Array<{ start: number; end: number; body: string; delimiter: number }> {
  // Next occurrence at or after a non-decreasing position; each search starts past the last
  // answer, so the text is scanned once per finder.
  const finder = (needle: string, accept: (at: number) => boolean = () => true) => {
    let found = -2
    return (from: number): number => {
      if (found === -1 || found >= from) return found
      found = text.indexOf(needle, from)
      while (found >= 0 && !accept(found)) found = text.indexOf(needle, found + 1)
      return found
    }
  }
  const unescaped = (at: number) => text[at - 1] !== '\\'
  const openers = delimiters.map(d => finder(d.open))
  const closers = delimiters.map(d => finder(d.close, d.escapable ? unescaped : undefined))
  const spans: Array<{ start: number; end: number; body: string; delimiter: number }> = []
  for (let from = 0; ;) {
    const start = Math.min(...openers.map(next => next(from)).filter(at => at >= 0))
    if (!Number.isFinite(start)) break
    from = start + 1
    for (const [index, d] of delimiters.entries()) {
      if (!text.startsWith(d.open, start) || d.escapable && !unescaped(start)) continue
      const close = closers[index]!(start + d.open.length + minBody)
      if (close < 0) continue
      spans.push({ start, end: close + d.close.length, body: text.slice(start + d.open.length, close), delimiter: index })
      from = close + d.close.length
      break
    }
  }
  return spans
}

/** Wrap literal text in a fence longer than any backtick run inside it, so the text can
 * never close the block early and continue as live card markup. */
export function fencedCodeBlock(text: string, lang = ''): string {
  let fence = '```'
  while (text.includes(fence)) fence += '`'
  return `${fence}${lang}\n${text}\n${fence}`
}

/** Literal single-line text as inline code that no content can end early. Markdown has no
 * escape inside a code span (a backslash stays literal there), so each backtick is written
 * between spans as `&#96;`, the entity Feishu documents for it, and line breaks become spaces.
 * For card templates only: sanitizeMarkdownForCardKit would escape the entity's `&`. */
export function inlineCodeSpan(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').split('`').map(part => part && `\`${part}\``).join('&#96;')
}

/** Close a fenced block that `text` leaves open, as happens when Markdown is cut at a
 * character limit. Otherwise everything appended after it renders as part of the code. */
export function closeOpenMarkdownFence(text: string): string {
  // As in CommonMark, a backtick fence's info string holds no backtick: "```js``` text"
  // is inline code, and closing it as a fence would open a block instead.
  const opener = /^(?: {0,3})(?:(`{3,})[^`\n]*|(~{3,})[^\n]*)(?:\n|$)/gm
  let cursor = 0
  while (cursor < text.length) {
    opener.lastIndex = cursor
    const match = opener.exec(text)
    if (!match) break
    const marker = (match[1] ?? match[2])!
    const close = new RegExp(
      `^(?: {0,3})${regexEscape(marker[0]!)}{${marker.length},}[ \\t]*(?:\\n|$)`,
      'gm',
    )
    close.lastIndex = match.index + match[0].length
    const closing = close.exec(text)
    if (!closing) return `${text}${text.endsWith('\n') ? '' : '\n'}${marker}`
    cursor = closing.index + closing[0].length
  }
  return text
}

/** `text.slice(0, max)` that never ends between the two halves of a surrogate pair. */
export function sliceWholeCharacters(text: string, max: number): string {
  if (text.length <= max) return text
  const last = text.charCodeAt(max - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)
}
