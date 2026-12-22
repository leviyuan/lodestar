import { describe, expect, test } from 'bun:test'

import {
  FEISHU_CARD_MAX_TABLES,
  countTablesInCardElement,
  sanitizeMarkdownForCardKit,
  downgradeExternalImagesForCardKit,
  neutralizeMarkdownImagesInCard,
} from './elements'

describe('sanitizeMarkdownForCardKit', () => {
  test('降级 prose 里的外链图片,保留 alt + url', () => {
    const out = sanitizeMarkdownForCardKit('看 ![logo](https://res.mail.qq.com/x/y.png) 图')
    expect(out).not.toMatch(/!\[/) // 不残留会被 CardKit 解析成 image 的语法
    expect(out).toContain('https://res.mail.qq.com/x/y.png')
    expect(out).toContain('logo')
  })

  test('alt 为空时只保留 url', () => {
    const out = sanitizeMarkdownForCardKit('前置 ![](https://x/y.png) 后置')
    expect(out).not.toMatch(/!\[/)
    expect(out).toContain('https://x/y.png')
  })

  test('不按字符串外形信任图片 key,占位符和伪造 key 都降级', () => {
    for (const key of ['img_key', 'img_v2_fakeKey123']) {
      const out = sanitizeMarkdownForCardKit(`评分公式:\n\n![formula](${key})\n\n完`)
      expect(out).not.toContain('![formula]')
      expect(out).toContain(key)
    }
  })

  test('代码块内的图片语法原样保留(字面量,不解析也不转义)', () => {
    const src = '```\n![](https://x/y.png)\n```'
    expect(sanitizeMarkdownForCardKit(src)).toBe(src)
  })

  test('行内代码内的图片/特殊字符原样保留', () => {
    expect(sanitizeMarkdownForCardKit('运行 `a & b <c> ![](x)` 命令')).toBe('运行 `a & b <c> ![](x)` 命令')
  })

  test('prose 里的 HTML 特殊字符转义,防被 CardKit 当结构吞', () => {
    expect(sanitizeMarkdownForCardKit('a <b> & c > d')).toBe('a &lt;b&gt; &amp; c &gt; d')
  })

  test('代码块内的 & 与 <> 不被转义(字面量保真)', () => {
    expect(sanitizeMarkdownForCardKit('```\na & b < c > d\n```')).toBe('```\na & b < c > d\n```')
  })

  test('保留合法 markdown:粗体 / 文字链接 / 列表(<> 仍转义,引用块退化为字面 >)', () => {
    const src = '**粗体** [文字](https://x) - 列表项'
    expect(sanitizeMarkdownForCardKit(src)).toBe(src)
    // 行首 > 是引用语法,但 > 属 HTML 特殊字符会被转义 → 引用退化为字面
    // "> ..."(信息保留,仅样式丢失),换来 prose 里 <tag> 不被 CardKit 吞。
    expect(sanitizeMarkdownForCardKit('> 引用')).toBe('&gt; 引用')
  })

  test('文字链接 [text](url) 不被降级(只有 ! 开头的图片才降级)', () => {
    const src = '见 [文档](https://open.feishu.cn/x)'
    expect(sanitizeMarkdownForCardKit(src)).toBe(src)
  })

  test('混合:prose 图片降级,代码块内图片保留', () => {
    const out = sanitizeMarkdownForCardKit('图 ![](https://a/b.png) 代码\n```\n![](https://c/d.png)\n```')
    expect(out).not.toMatch(/!\[\]\(https:\/\/a\//) // prose 的已降级
    expect(out).toContain('🖼️ https://a/b.png')
    expect(out).toContain('![](https://c/d.png)') // 代码块内原样
  })

  test('空串安全', () => {
    expect(sanitizeMarkdownForCardKit('')).toBe('')
  })

  test('4+ 反引号 fence(fenceBlock 包裹含 ``` 的内容)内层 ``` 与 & < > 字面保留', () => {
    // tool.ts 的 fenceBlock 在内容含 ``` 时把 fence 扩到 4+ 反引号;
    // sanitize 必须用「同长反向引用」识别可变 fence,否则会把内层 ```
    // 当边界劈开 fence,把 fence 内的 & < > 当 prose 转义。
    const src = '````\nsee ```a < b & c``` here\n````'
    expect(sanitizeMarkdownForCardKit(src)).toBe(src)
  })

  test('tilde fence 与多反引号 inline code 内的公式保持字面量', () => {
    const src = '~~~tex\n$$x^2$$ & <tag>\n~~~\n``$$y^2$$ & <tag>``'
    expect(sanitizeMarkdownForCardKit(src)).toBe(src)
  })

  test('行首 ```foo``` 是行内代码，后文与反引号长度不配对的内容仍被清洗', () => {
    expect(sanitizeMarkdownForCardKit('```npm test``` 跑完了\n<at id=all></at> ![x](img_key)'))
      .toBe('```npm test``` 跑完了\n&lt;at id=all&gt;&lt;/at&gt; 🖼️ x (img_key)')
    expect(sanitizeMarkdownForCardKit('`<at id=all></at>`` x')).toBe('`&lt;at id=all&gt;&lt;/at&gt;`` x')
  })

  test('代码区里的 <at 提及标签插零宽空格拆开，看起来不变；其他标签与正文照旧', () => {
    const zwsp = String.fromCodePoint(0x200b)
    const code = [
      '```html', '<at id=all></at> <AT user_id="all">x</at> <at>y</at> <at/> <at\tid=1>', '<attr> <atx> <font color=\'red\'>z</font> <b>w</b>', '<at', '```',
    ].join('\n')
    const fenced = sanitizeMarkdownForCardKit(code)
    expect(fenced.replaceAll(zwsp, '')).toBe(code)
    expect(fenced).not.toMatch(/<at(?:[\s/>]|$)/im)
    expect(fenced.split(zwsp)).toHaveLength(7)
    expect(fenced).toContain(`<${zwsp}at id=all></at> <${zwsp}AT user_id="all">x</at> <${zwsp}at>y</at> <${zwsp}at/>`)
    expect(fenced).toContain('<attr> <atx> <font color=\'red\'>z</font> <b>w</b>')
    // 行内代码同样处理；正文里的标签照旧整体转义，不插零宽空格。
    expect(sanitizeMarkdownForCardKit('运行 `<at id=all></at> & <b>` 后 <at id=all></at>'))
      .toBe(`运行 \`<${zwsp}at id=all></at> & <b>\` 后 &lt;at id=all&gt;&lt;/at&gt;`)
    expect(sanitizeMarkdownForCardKit('~~~\n<at id=all></at>\n~~~')).toBe(`~~~\n<${zwsp}at id=all></at>\n~~~`)
    // 已拆开的不再重复插入。
    expect(sanitizeMarkdownForCardKit(fenced)).toBe(fenced)
  })

  test('大量未闭合的公式定界符线性扫描，降级结果不变', () => {
    const started = performance.now()
    const text = `${'\\( x '.repeat(20_000)}\\(y\\)`
    expect(sanitizeMarkdownForCardKit(text)).toBe(`\`${text.slice(2, -2).trim()}\``)
    expect(sanitizeMarkdownForCardKit('\\[ x '.repeat(20_000))).toBe('\\[ x '.repeat(20_000))
    expect(performance.now() - started).toBeLessThan(500)
  })

  test('图片 url 含空格时保留完整(不截断到空白)', () => {
    const out = sanitizeMarkdownForCardKit('![diagram](https://example.com/my architecture.png)')
    expect(out).not.toMatch(/!\[/)
    expect(out).toContain('https://example.com/my architecture.png')
  })

  test('嵌套 alt/url 也不残留可解析的图片 opener', () => {
    for (const src of [
      '![](foo![x](img_key))',
      '![a [b]](img_key)',
    ]) {
      expect(sanitizeMarkdownForCardKit(src)).not.toContain('![')
    }
  })
})

describe('downgradeExternalImagesForCardKit', () => {
  test('降级 prose 外链图片,代码块内图片原样保留', () => {
    const out = downgradeExternalImagesForCardKit('图 ![](https://x/y.png) 代码\n```\n![](https://c/d.png)\n```')
    expect(out).not.toMatch(/!\[\]\(https:\/\/x\//)
    expect(out).toContain('https://x/y.png')
    expect(out).toContain('![](https://c/d.png)')
  })

  test('保留 <font> 等 HTML 标签不转义(供 notify 调用方做彩色)', () => {
    expect(downgradeExternalImagesForCardKit("<font color='red'>构建失败</font>"))
      .toBe("<font color='red'>构建失败</font>")
  })

  test('prose 里的 & < > 不转义(与 sanitizeMarkdownForCardKit 的关键区别)', () => {
    expect(downgradeExternalImagesForCardKit('a < b & c > d')).toBe('a < b & c > d')
  })

  test('代码块内的图片语法与 HTML 标签原样保留(字面)', () => {
    const src = "```\n![](https://x/y.png)\n<font color='red'>x</font>\n```"
    expect(downgradeExternalImagesForCardKit(src)).toBe(src)
  })

  test('正文里有意写的 <at id=…> 保留，代码区里的 <at 拆开', () => {
    const zwsp = String.fromCodePoint(0x200b)
    expect(downgradeExternalImagesForCardKit('<at id=ou_owner></at> 请在群里回复\n`<at id=all></at>`'))
      .toBe(`<at id=ou_owner></at> 请在群里回复\n\`<${zwsp}at id=all></at>\``)
  })
})

describe('neutralizeMarkdownImagesInCard', () => {
  test('递归覆盖 plan/goal/task/Ask 等任意 markdown sink,保留结构化图片和 HTML', () => {
    const card = neutralizeMarkdownImagesInCard({
      body: {
        elements: [
          {
            tag: 'collapsible_panel',
            elements: [{ tag: 'markdown', content: "<font color='red'>x</font> ![bad](img_key)" }],
          },
          { tag: 'img', img_key: 'img_v2_uploaded' },
        ],
      },
    }) as any

    const markdown = card.body.elements[0].elements[0].content
    expect(markdown).toContain("<font color='red'>x</font>")
    expect(markdown).not.toContain('![')
    expect(markdown).toContain('img_key')
    expect(card.body.elements[1]).toEqual({ tag: 'img', img_key: 'img_v2_uploaded' })
  })

  test('模板用 inlineCodeSpan / fencedCodeBlock 包的字面量在出口同样拆开 <at，正文提及与净化结果不变', () => {
    const zwsp = String.fromCodePoint(0x200b)
    const sanitized = sanitizeMarkdownForCardKit('```\n<at id=all></at>\n```\n正文 <at id=all></at>')
    const card = neutralizeMarkdownImagesInCard({ body: { elements: [
      { tag: 'markdown', content: '选项：`a`&#96;` <at id=all></at> `&#96;`b`' },
      { tag: 'markdown', content: '````\n```\n<at id=all></at>\n````' },
      { tag: 'markdown', content: '<at id=ou_owner></at> 请在群里发送一条文字消息作为回复。' },
      { tag: 'markdown', content: sanitized },
    ] } }) as any
    expect(card.body.elements.map((element: any) => element.content)).toEqual([
      `选项：\`a\`&#96;\` <${zwsp}at id=all></at> \`&#96;\`b\``,
      `\`\`\`\`\n\`\`\`\n<${zwsp}at id=all></at>\n\`\`\`\``,
      '<at id=ou_owner></at> 请在群里发送一条文字消息作为回复。',
      sanitized,
    ])
  })
})

describe('FEISHU_CARD_MAX_TABLES 5-table budget guard', () => {
  const mdTable = (n: number) => `| Col ${n} | Val ${n} |\n| --- | --- |\n| a${n} | b${n} |`

  test('keeps up to 5 tables across nested containers untouched', () => {
    const card = {
      body: {
        elements: [
          { tag: 'markdown', content: `${mdTable(1)}\n\n${mdTable(2)}` },
          {
            tag: 'collapsible_panel',
            elements: [{ tag: 'markdown', content: `${mdTable(3)}\n\n${mdTable(4)}` }],
          },
          {
            tag: 'column_set',
            columns: [{ tag: 'column', elements: [{ tag: 'markdown', content: mdTable(5) }] }],
          },
        ],
      },
    }
    expect(FEISHU_CARD_MAX_TABLES).toBe(5)
    expect(countTablesInCardElement(card)).toBe(5)
    const out = neutralizeMarkdownImagesInCard(card)
    expect(out).toEqual(card)
    expect(countTablesInCardElement(out)).toBe(5)
  })

  test('fences 6th and later tables into text code blocks and is idempotent', () => {
    const card = {
      body: {
        elements: [
          { tag: 'markdown', content: `${mdTable(1)}\n\n${mdTable(2)}\n\n${mdTable(3)}` },
          {
            tag: 'collapsible_panel',
            elements: [{ tag: 'markdown', content: `${mdTable(4)}\n\n${mdTable(5)}\n\n${mdTable(6)}` }],
          },
          { tag: 'markdown', content: mdTable(7) },
        ],
      },
    }
    const out = neutralizeMarkdownImagesInCard(card) as any
    expect(countTablesInCardElement(out)).toBe(5)
    expect(out.body.elements[0].content).not.toContain('```text')
    const panelMd = out.body.elements[1].elements[0].content as string
    expect(panelMd).toContain(mdTable(4))
    expect(panelMd).toContain(mdTable(5))
    expect(panelMd).toContain('```text\n' + mdTable(6) + '\n```')
    expect(out.body.elements[2].content).toBe('```text\n' + mdTable(7) + '\n```')
    expect(neutralizeMarkdownImagesInCard(out)).toEqual(out)
  })

  test('skips fenced code blocks and Setext headings, while counting 1-col tables and inline-code cells', () => {
    const fencedTable = '```\n' + mdTable(9) + '\n```'
    const tildeTable = '~~~md\n' + mdTable(10) + '\n~~~'
    const setext = 'Title | Pipe\n---'
    const oneCol = '| Col |\n| --- |\n| 1 |'
    const inlinePipe = '| Expr | Ok |\n| --- | --- |\n| `a | b` | yes |'
    const card = {
      body: {
        elements: [
          {
            tag: 'markdown',
            content: [fencedTable, tildeTable, setext, mdTable(1), mdTable(2), mdTable(3), oneCol, inlinePipe, mdTable(6)].join('\n\n'),
          },
        ],
      },
    }
    expect(countTablesInCardElement(card)).toBe(6)
    const out = neutralizeMarkdownImagesInCard(card) as any
    const content = out.body.elements[0].content as string
    expect(countTablesInCardElement(out)).toBe(5)
    expect(content).toContain(fencedTable)
    expect(content).toContain(tildeTable)
    expect(content).toContain(setext)
    expect(content).toContain(oneCol)
    expect(content).toContain(inlinePipe)
    expect(content).toContain('```text\n' + mdTable(6) + '\n```')
  })

  test('unescapes sanitized prose entities once and neutralizes <at inside fenced overflow tables', () => {
    const overflowTable = '| Key | Note |\n| --- | --- |\n| x &lt; y &amp; z &gt; 0 | &amp;lt;lit&amp;gt; `a &lt; b` <at id=all> |'
    const card = {
      body: {
        elements: [
          { tag: 'markdown', content: [1, 2, 3, 4, 5].map(mdTable).join('\n\n') },
          { tag: 'markdown', content: overflowTable },
        ],
      },
    }
    const out = neutralizeMarkdownImagesInCard(card) as any
    const fenced = out.body.elements[1].content as string
    expect(fenced).toBe(
      '```text\n| Key | Note |\n| --- | --- |\n| x < y & z > 0 | &lt;lit&gt; `a &lt; b` <\u200bat id=all> |\n```',
    )
    expect(neutralizeMarkdownImagesInCard(out)).toEqual(out)
  })
})

describe('latex downgrade for cardkit markdown', () => {
  test('display math \\[..\] and $$..$$ become code blocks', () => {
    const out = sanitizeMarkdownForCardKit('公式:\n\\[\\text{IM} \\frac{a}{b}\\]\n结束')
    expect(out).toContain('```\n\\text{IM} \\frac{a}{b}\n```')
    const out2 = sanitizeMarkdownForCardKit('$$x^2 + y^2 = r^2$$')
    expect(out2).toContain('```\nx^2 + y^2 = r^2\n```')
  })
  test('inline \\(..\\) becomes inline code; math-flavored $..$ downgraded', () => {
    expect(sanitizeMarkdownForCardKit('\\(a_1 + b_2\\)')).toBe('`a_1 + b_2`')
    expect(sanitizeMarkdownForCardKit('$x = 1$')).toBe('`x = 1`')
  })
  test('plain dollar amounts are not mangled', () => {
    expect(sanitizeMarkdownForCardKit('价格 $5 和 $10')).toBe('价格 $5 和 $10')
  })
  test('code made from a formula shows its source: entities are not decoded in Feishu code', () => {
    const zwsp = String.fromCodePoint(0x200b)
    expect(sanitizeMarkdownForCardKit('\\(a<b\\)')).toBe('`a<b`')
    expect(sanitizeMarkdownForCardKit('$x_1<y \\& z$')).toBe('`x_1<y \\& z`')
    expect(sanitizeMarkdownForCardKit('\\[a < b\\]')).toBe('\n```\na < b\n```\n')
    expect(sanitizeMarkdownForCardKit('$$x > 0 \\& y$$')).toBe('\n```\nx > 0 \\& y\n```\n')
    // Text around the formula, and a $…$ without math features, are prose and still escaped.
    expect(sanitizeMarkdownForCardKit('a<b \\(c<d\\) e>f & $a<b$')).toBe('a&lt;b `c<d` e&gt;f &amp; $a&lt;b$')
    // The formula code is code like any other: <at is split, image syntax stays literal.
    expect(sanitizeMarkdownForCardKit('\\(<at id=all></at>\\) ![x](img_key)')).toBe(`\`<${zwsp}at id=all></at>\` 🖼️ x (img_key)`)
    expect(sanitizeMarkdownForCardKit('$$![x](img_key)$$')).toBe('\n```\n![x](img_key)\n```\n')
    // A backtick inside the formula ends its code early: what falls outside is escaped, never a live tag.
    expect(sanitizeMarkdownForCardKit('\\(x`<font color=red>y</font>\\)')).toBe('`x`&lt;font color=red&gt;y&lt;/font&gt;`')
    // A fence line inside a display formula opens real fenced code first; that formula is not downgraded.
    expect(sanitizeMarkdownForCardKit('\\[a\n```\n<b>bold</b>\\]')).toBe('\\[a\n```\n<b>bold</b>\\]')
  })
})
