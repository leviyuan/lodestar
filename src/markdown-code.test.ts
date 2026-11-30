import { describe, expect, test } from 'bun:test'
import {
  closeOpenMarkdownFence, delimitedSpans, fencedCodeBlock, findMarkdownCodeRanges, inlineCodeSpan, sliceWholeCharacters, type Delimiter,
} from './markdown-code'
import { boundedResultBytes, cardJsonBytes, sliceUtf8Bytes } from './cards/task-content'
import { sanitizeMarkdownForCardKit } from './cards/elements'

/** Whether `needle` lies inside a code range of `content`, as the project's own parser sees it. */
function insideCode(content: string, needle: string): boolean {
  const at = content.indexOf(needle)
  expect(at).toBeGreaterThanOrEqual(0)
  return findMarkdownCodeRanges(content).some(range => range.start <= at && at < range.end)
}

describe('findMarkdownCodeRanges', () => {
  const codeTexts = (text: string) => findMarkdownCodeRanges(text).map(range => text.slice(range.start, range.end))

  test('a line opening with ```js``` is inline code, not a fence running to the end of the text', () => {
    const text = '```npm test``` 跑完了\n<at id=all></at> 之后'
    expect(codeTexts(text)).toEqual(['```npm test```'])
    expect(insideCode(text, '<at id=all></at>')).toBe(false)
    // Tilde fences may still carry backticks in their info string.
    expect(codeTexts('~~~ `x`\na\n~~~\nb')).toEqual(['~~~ `x`\na\n~~~\n'])
  })

  test('a backtick run closes only at the next run of exactly its length', () => {
    expect(codeTexts('`<at id=all></at>`` x')).toEqual([])
    expect(codeTexts('``ab` <at id=all></at>')).toEqual([])
    expect(codeTexts('``a`b`` and `c`')).toEqual(['``a`b``', '`c`'])
    expect(codeTexts('`` a ``` b `` c')).toEqual(['`` a ``` b ``'])
  })

  test('a backslash keeps the next backtick from opening a span, but not from closing one', () => {
    expect(codeTexts('\\`<at id=all></at>`')).toEqual([])
    expect(codeTexts('\\\\`x`')).toEqual(['`x`'])
    expect(codeTexts('\\``x`')).toEqual(['`x`'])
    expect(codeTexts('`a\\` <b>')).toEqual(['`a\\`'])
  })
})

describe('fencedCodeBlock', () => {
  test('uses a fence the content cannot close, so literal text never becomes markup', () => {
    const literal = '说明\n```json\n{"a":1}\n```\n<at id=all></at> 之后 **加粗**\n````\nx'
    const block = fencedCodeBlock(literal)
    expect(block.startsWith('`````\n')).toBe(true)
    expect(block.endsWith('\n`````')).toBe(true)
    expect(findMarkdownCodeRanges(block)).toEqual([{ start: 0, end: block.length }])
    expect(fencedCodeBlock('plain', 'ts')).toBe('```ts\nplain\n```')
  })
})

describe('inlineCodeSpan', () => {
  test('backticks and line breaks in the content cannot end the span early', () => {
    expect(inlineCodeSpan('gpt-5')).toBe('`gpt-5`')
    const code = inlineCodeSpan('a` <at id=all></at> `b\n\nc')
    expect(code).toBe('`a`&#96;` <at id=all></at> `&#96;`b c`')
    // Every backtick of the result belongs to a code span; the tag stays inside one.
    const ranges = findMarkdownCodeRanges(code)
    expect(ranges.some(range => range.start <= code.indexOf('<at') && code.indexOf('<at') < range.end)).toBe(true)
    expect(inlineCodeSpan('`')).toBe('&#96;')
  })
})

describe('delimitedSpans', () => {
  const spans = (text: string, delimiters: Delimiter[], minBody: number) =>
    delimitedSpans(text, delimiters, minBody).map(span => [span.start, span.end, span.body])
  const regexSpans = (re: RegExp, text: string) => [...text.matchAll(re)].map(match =>
    [match.index, match.index! + match[0].length, match[1] ?? match[2] ?? ''])

  test('matches exactly what the lazy delimiter regexes matched', () => {
    let seed = 11
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31
    const tokens = ['$', '$$', '\\', '\\[', '\\]', '\\(', '\\)', 'x', ' ', '\n']
    for (let i = 0; i < 20_000; i++) {
      const text = Array.from({ length: 1 + Math.floor(random() * 14) }, () => tokens[Math.floor(random() * tokens.length)]).join('')
      expect(spans(text, [{ open: '$$', close: '$$', escapable: true }, { open: '\\[', close: '\\]' }], 1))
        .toEqual(regexSpans(/(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$|\\\[([\s\S]+?)\\\]/g, text))
      expect(spans(text, [{ open: '\\(', close: '\\)' }], 1)).toEqual(regexSpans(/\\\(([\s\S]+?)\\\)/g, text))
      expect(spans(text, [{ open: '$$', close: '$$' }], 0)).toEqual(regexSpans(/\$\$([\s\S]*?)\$\$/g, text))
    }
  })

  test('many unclosed openers are scanned in linear time', () => {
    const text = `${'\\[ x '.repeat(20_000)}\\[ y \\]`
    const started = performance.now()
    expect(spans(text, [{ open: '\\[', close: '\\]' }], 1)).toEqual([[0, text.length, text.slice(2, -2)]])
    expect(spans('\\( x '.repeat(20_000), [{ open: '\\(', close: '\\)' }], 1)).toEqual([])
    expect(performance.now() - started).toBeLessThan(500)
  })
})

describe('closeOpenMarkdownFence', () => {
  test('closes only a fence the text leaves open, with the same marker', () => {
    expect(closeOpenMarkdownFence('text\n```ts\nconst x = 1')).toBe('text\n```ts\nconst x = 1\n```')
    expect(closeOpenMarkdownFence('text\n~~~~\ncode\n')).toBe('text\n~~~~\ncode\n~~~~')
    // A longer inner run does not close a shorter... nor a shorter one a longer fence.
    expect(closeOpenMarkdownFence('````\na\n```\nb')).toBe('````\na\n```\nb\n````')
    for (const balanced of ['plain text', '```\ncode\n```\nafter', 'a `inline` b', '```\na\n```\n\n~~~\nb\n~~~',
      // Backticks later on the line make it inline code, not an opening fence.
      '```js``` is inline\ntext', '```npm test```']) {
      expect(closeOpenMarkdownFence(balanced)).toBe(balanced)
    }
  })

  test('a result cut inside a code block keeps the notice and later sections outside it', () => {
    const output = '说明\n```ts\n' + 'const x = 1 // 填充\n'.repeat(600) + '```\n结论:完成'
    const bounded = boundedResultBytes(output, 2000)
    const card = `${bounded}\n\n**最近动作**\n- ✓ done`
    expect(cardJsonBytes(bounded)).toBeLessThanOrEqual(2000)
    expect(insideCode(card, '_结果超过卡片安全上限，已截断。_')).toBe(false)
    expect(insideCode(card, '**最近动作**')).toBe(false)
    // Short results and cuts outside a fence are unchanged in shape.
    expect(boundedResultBytes('short', 2000)).toBe('short')
    expect(boundedResultBytes('字'.repeat(3000), 2000)).toMatch(/^字+…\n\n_结果超过卡片安全上限，已截断。_$/)
  })
})

describe('byte-bounded results', () => {
  test('a UTF-8 cut never ends inside a multi-byte character or a surrogate pair', () => {
    const text = 'a中🙂b'
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(bytes => sliceUtf8Bytes(text, bytes)))
      .toEqual(['', 'a', 'a', 'a', 'a中', 'a中', 'a中', 'a中', 'a中🙂', 'a中🙂b'])
    expect(sliceUtf8Bytes('é'.repeat(5), 5)).toBe('éé')
  })

  test('the rendered result stays within the card JSON budget, cut with an explicit notice', () => {
    for (const unit of ['中文结论，含“引号”。\n', 'plain "quoted" line\n', '<b>a & b</b>\n', '🙂']) {
      const value = unit.repeat(5_000)
      const bounded = boundedResultBytes(value, 4_000, sanitizeMarkdownForCardKit)
      expect(cardJsonBytes(bounded)).toBeLessThanOrEqual(4_000)
      // Escaping inflates some texts: the cut still uses most of the budget instead of a fixed guess.
      expect(cardJsonBytes(bounded)).toBeGreaterThan(3_600)
      expect(bounded).toEndWith('…\n\n_结果超过卡片安全上限，已截断。_')
      expect(bounded).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/)
    }
    expect(boundedResultBytes('short <b>', 100, sanitizeMarkdownForCardKit)).toBe('short &lt;b&gt;')
  })
})

describe('sliceWholeCharacters', () => {
  test('never ends between the halves of a surrogate pair', () => {
    expect(sliceWholeCharacters('ab🚀cd', 3)).toBe('ab')
    expect(sliceWholeCharacters('ab🚀cd', 4)).toBe('ab🚀')
    expect(sliceWholeCharacters('abc', 10)).toBe('abc')
    expect(sliceWholeCharacters('中文内容', 2)).toBe('中文')
  })
})
