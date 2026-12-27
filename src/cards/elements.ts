/**
 * Element-id convention (must be unique within a card):
 *   user_input        — collapsible_panel,header "📥 收到 (N)",body 是这一轮
 *                       Codex 收到的 user wireText(多条 mid-turn 合并的就是 N>1)。
 *                       默认 expanded=false,把"自己刚才说了啥"收纳进卡片自己,
 *                       不必滚群里找原消息。
 *   tool_<i>          — one collapsible per tool call, indexed from 0
 *   plan_update_<i>   — timeline snapshot inserted where a plan update occurs
 *   goal_update_<i>   — timeline snapshot inserted where a goal update occurs
 *   context_compact_<i> — collapsible context-compaction lifecycle panel.
 *                       item/started creates it; item/completed replaces it.
 *   assistant_<i>     — completed assistant answer segment, or the notice box
 *                       made from a `[[notice: …]]` line right after it
 *   footer            — runtime footer. While the model is silent it
 *                       shows `Thinking...(Ns)` while the model is silent,
 *                       `Writing...(Ns)` while assistant text is buffered,
 *                       `Working...(Ns)` while tools/non-text work run; at
 *                       turn close it becomes the terminal status line.
 */
import { delimitedSpans, fencedCodeBlock, findMarkdownFenceRanges, inlineCodeSpans, transformMarkdownProse } from '../markdown-code'

/** Feishu Card JSON 2.0 compiles each GFM Markdown table into a `table`
 *  component and enforces a hard ceiling of 5 per entire card (ErrCode 11310). */
export const FEISHU_CARD_MAX_TABLES = 5

/** 给飞书渲染时增加的样式留余量。计算净化后的 JSON，中文和转义后的字节都计入。 */
export const CARD_JSON_SAFE_BYTES = 28_000
export const CARD_JSON_MAX_BYTES = 30 * 1024

export function serializedCardBytes(card: object): number {
  return Buffer.byteLength(JSON.stringify(neutralizeMarkdownImagesInCard(card)))
}

/** Split only between complete list entries so button values stay intact.
 * maxRows also bounds the number of nested components in the final JSON. */
export function cardPageRows<T>(entries: T[], maxRows: number, render: (rows: T[]) => object): T[][] {
  if (!entries.length) return [[]]
  const pages: T[][] = []
  for (let start = 0; start < entries.length;) {
    let rows = entries.slice(start, start + maxRows)
    while (rows.length > 1 && serializedCardBytes(render(rows)) > CARD_JSON_SAFE_BYTES - 128) {
      rows = rows.slice(0, Math.ceil(rows.length / 2))
    }
    pages.push(rows)
    start += rows.length
  }
  return pages
}

export function listCardPages<T>(entries: T[], maxRows: number, render: (rows: T[], page: string) => object): object[] {
  const pages = cardPageRows(entries, maxRows, rows => render(rows, ''))
  return pages.map((rows, index) => render(rows, pages.length > 1 ? ` · ${index + 1}/${pages.length}` : ''))
}

export const ELEMENTS = {
  userInput: 'user_input',
  footer: 'footer',
  /** Live task-board overview panel — 列表里有任务的 Task 工具调用、或开卡时上轮还有
   *  未完成任务(原生清单跨 turn 常驻)就在 footer 正前建立(固定 id,后续只 replace
   *  内容、不挪位)。默认展开、每次 Task 工具结果都刷新成整个 board 的最新快照,对齐
   *  claude cli 底部常驻 todo。
   *  独立于 tool_<i>(那是每次工具调用的过程变更记录、折叠);这个是实时总览。
   *  建立后它成为新的插入锚点 —— 后续过程元素 insert_before 它而非 footer,
   *  保证实时区永远压在 footer 正前(见 session-tools.taskLiveAnchor)。 */
  taskBoardLive: 'task_board_live',
  /** Live plan panel — codex turn/plan/updated 首次到达即建立(footer 正前,
   *  固定 id,后续只 replace 内容、不挪位),始终显示最新计划,对齐 claude 侧
   *  taskBoardLive 的常驻语义(最新状态压在卡片末尾,不被后续元素顶走)。
   *  timeline 上的 plan_update_<i> 快照与此并存。建立后与 taskBoardLive
   *  共同构成插入锚点链(见 session-tools.taskLiveAnchor)。 */
  planLive: 'plan_live',
  tool: (i: number) => `tool_${i}`,
  planUpdate: (i: number) => `plan_update_${i}`,
  goalUpdate: (i: number) => `goal_update_${i}`,
  contextCompact: (i: number) => `context_compact_${i}`,
  /** Assistant text is segmented: every completed agentMessage becomes one
   * static markdown element, so element order in the card matches Codex's
   * emission order. */
  assistant: (i: number) => `assistant_${i}`,
  /** Group `hi` card: this project's status/model/account block, and the
   * quota of its account as its own element so it can be replaced after the
   * card lands. The 1:1 panel reuses `consoleUsage` for all accounts and adds
   * the active-projects and host sections. */
  consoleProject: 'console_project',
  consoleProjects: 'console_projects',
  consoleHost: 'console_host',
  consoleUsage: 'console_usage',
  /** Model command card — one replaceable panel for model → effort
   * multi-step selection inside a single card. */
  modelPanel: 'model_panel',
  /** In-place status for codex-login/account/accounts command replies. */
  codexAccountPanel: 'codex_account_panel',
  modelAgentGroup: (agent: string) => `model_agent_${agent}`,
  /** Independent receipt for one turn's delivered cloud files. */
  fileDeliveryList: 'file_delivery_list',
  /** Global delegated-agent identity catalog and run status. */
  agentIdentityPanel: 'agent_id_panel',
  agentRunFooter: 'agent_run_footer',
} as const

function escapeHtmlEntities(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 降级不可信 prose 里的 Markdown 图片为纯文本标记。Card Kit 会把目标
 * 字符串直接当 img_key；按 `img_...` 外形放行并不能证明它来自飞书上传，
 * 线上已出现占位符 `img_key` 被误放行后触发 200570 invalid image key。
 * 公式/通知图片均由本地 uploader 生成并作为结构化 `tag: 'img'` 组件插入，
 * 不经过这条 Markdown 清洗路径，因此这里必须一律降级。 */
function downgradeExternalImagesInProse(s: string): string {
  const downgraded = s.replace(
    /!\[([^\]]*)\]\(([^)]*)\)/g,
    (_, alt: string, url: string) => {
      const u = url.trim()
      return alt.trim() ? `🖼️ ${alt.trim()} (${u})` : `🖼️ ${u}`
    },
  )
  // The readable pass above intentionally handles the common shape, but a
  // regex cannot balance nested brackets/parentheses. Neutralize every
  // residual image opener so crafted/nested Markdown can never reach Card
  // Kit as an img_key lookup.
  return downgraded.replace(/!\[/g, '🖼️ [')
}

interface TableBudget {
  remaining: number
  count: number
}

export interface NeutralizeCardOptions {
  maxTables?: number
}

function splitLinesWithEol(text: string): Array<{ text: string; eol: string }> {
  const lines: Array<{ text: string; eol: string }> = []
  let start = 0
  while (start < text.length) {
    const lf = text.indexOf('\n', start)
    if (lf === -1) {
      lines.push({ text: text.slice(start), eol: '' })
      break
    }
    const hasCr = lf > start && text[lf - 1] === '\r'
    lines.push({
      text: text.slice(start, hasCr ? lf - 1 : lf),
      eol: hasCr ? '\r\n' : '\n',
    })
    start = lf + 1
  }
  return lines
}

function stripBlockquotePrefix(line: string): { prefix: string; rest: string } {
  const match = /^(?: {0,3}(?:> ?|&gt; ?))+/.exec(line)
  if (!match) return { prefix: '', rest: line }
  return { prefix: match[0], rest: line.slice(match[0].length) }
}

function isUnescapedAt(text: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++
  return backslashes % 2 === 0
}

function hasUnescapedTablePipe(rest: string): boolean {
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '|' && isUnescapedAt(rest, i)) return true
  }
  return false
}

function parseTableDelimiterCells(rest: string): number {
  if (!hasUnescapedTablePipe(rest)) return 0
  let trimmed = rest.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && isUnescapedAt(trimmed, trimmed.length - 1)) {
    trimmed = trimmed.slice(0, -1)
  }
  if (!trimmed) return 0
  const cells = trimmed.split('|')
  for (const cell of cells) {
    if (!/^\s*:?-+:?\s*$/.test(cell)) return 0
  }
  return cells.length
}

function decodeHtmlOutsideInlineCode(line: string): string {
  const decode = (s: string): string =>
    s.replace(/&(lt|gt|amp);/g, m => (m === '&lt;' ? '<' : m === '&gt;' ? '>' : '&'))
  const spans = inlineCodeSpans(line)
  let out = ''
  if (!spans.length) {
    out = decode(line)
  } else {
    let last = 0
    for (const span of spans) {
      if (span.start > last) out += decode(line.slice(last, span.start))
      out += line.slice(span.start, span.end)
      last = Math.max(last, span.end)
    }
    if (last < line.length) out += decode(line.slice(last))
  }
  return neutralizeMentionsInCode(out)
}

function capMarkdownTablesInProse(prose: string, budget: TableBudget): string {
  if (!prose.includes('|')) return prose
  const lines = splitLinesWithEol(prose)
  if (lines.length < 2) return prose
  let out = ''
  let changed = false
  let i = 0
  while (i < lines.length) {
    const cur = stripBlockquotePrefix(lines[i]!.text)
    if (i + 1 < lines.length && /\S/.test(cur.rest) && !/^\s{0,3}#{1,6}(?:\s|$)/.test(cur.rest) && parseTableDelimiterCells(cur.rest) === 0) {
      const next = stripBlockquotePrefix(lines[i + 1]!.text)
      const delimCells = parseTableDelimiterCells(next.rest)
      if (Boolean(cur.prefix) === Boolean(next.prefix) && delimCells > 0 && (hasUnescapedTablePipe(cur.rest) || delimCells === 1)) {
        let end = i + 2
        while (end < lines.length) {
          const row = stripBlockquotePrefix(lines[end]!.text)
          if (!/\S/.test(row.rest) || Boolean(row.prefix) !== Boolean(cur.prefix) || /^\s{0,3}#{1,6}(?:\s|$)/.test(row.rest) || !hasUnescapedTablePipe(row.rest)) {
            break
          }
          end++
        }
        budget.count++
        if (budget.remaining > 0) {
          budget.remaining--
          for (let j = i; j < end; j++) out += lines[j]!.text + lines[j]!.eol
        } else {
          changed = true
          const decodedLines = lines.slice(i, end).map(line => decodeHtmlOutsideInlineCode(line.text))
          out += fencedCodeBlock(decodedLines.join('\n'), 'text') + lines[end - 1]!.eol
        }
        i = end
        continue
      }
    }
    out += lines[i]!.text + lines[i]!.eol
    i++
  }
  return changed ? out : prose
}

function capMarkdownTables(text: string, budget: TableBudget): string {
  if (!text || !text.includes('|')) return text
  const fences = findMarkdownFenceRanges(text)
  if (!fences.length) return capMarkdownTablesInProse(text, budget)
  let out = ''
  let last = 0
  let changed = false
  for (const fence of fences) {
    if (fence.start > last) {
      const prose = text.slice(last, fence.start)
      const next = capMarkdownTablesInProse(prose, budget)
      if (next !== prose) changed = true
      out += next
    }
    out += text.slice(fence.start, fence.end)
    last = Math.max(last, fence.end)
  }
  if (last < text.length) {
    const prose = text.slice(last)
    const next = capMarkdownTablesInProse(prose, budget)
    if (next !== prose) changed = true
    out += next
  }
  return changed ? out : text
}

function neutralizeCardNode<T>(value: T, budget: TableBudget): T {
  if (Array.isArray(value)) {
    return value.map(item => neutralizeCardNode(item, budget)) as T
  }
  if (value == null || typeof value !== 'object') return value
  const source = value as Record<string, unknown>
  if (source.tag === 'table') {
    budget.count++
    budget.remaining = Math.max(0, budget.remaining - 1)
  }
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(source)) {
    out[key] = neutralizeCardNode(child, budget)
  }
  if (source.tag === 'markdown' && typeof source.content === 'string') {
    if (!source.content.trim()) {
      out.content = '—'
    } else {
      const imageSafe = downgradeExternalImagesForCardKit(source.content)
      out.content = capMarkdownTables(imageSafe, budget)
    }
  }
  return out as T
}

function countTablesNode(value: unknown, budget: TableBudget): void {
  if (Array.isArray(value)) {
    for (const item of value) countTablesNode(item, budget)
    return
  }
  if (value == null || typeof value !== 'object') return
  const source = value as Record<string, unknown>
  if (source.tag === 'table') {
    budget.count++
  }
  for (const child of Object.values(source)) {
    countTablesNode(child, budget)
  }
  if (source.tag === 'markdown' && typeof source.content === 'string') {
    capMarkdownTables(source.content, budget)
  }
}

/** Count structured `tag: 'table'` nodes and prose GFM Markdown tables inside a card or element. */
export function countTablesInCardElement(value: unknown): number {
  const budget: TableBudget = { remaining: Infinity, count: 0 }
  countTablesNode(value, budget)
  return budget.count
}

/** Final Card JSON safety boundary. Templates have many Markdown sinks
 * (plan/goal/task/Ask/tool fields); recursively neutralize images in every
 * markdown element while preserving intentional Card Kit HTML such as
 * `<font>` and `<at id=…>` in prose, and cap total tables per card at
 * `FEISHU_CARD_MAX_TABLES` (5) by fencing overflow tables as plain-text code
 * blocks. A `<at` tag inside a code range is broken up, which also covers code
 * that templates build with `inlineCodeSpan` / `fencedCodeBlock`. Formula and
 * notification images use structured `tag: 'img'` elements and are untouched. */
export function neutralizeMarkdownImagesInCard<T>(value: T, opts?: NeutralizeCardOptions): T {
  const budget: TableBudget = {
    remaining: Math.max(0, opts?.maxTables ?? FEISHU_CARD_MAX_TABLES),
    count: 0,
  }
  return neutralizeCardNode(value, budget)
}

/** 代码区按字面量显示：2026-11-30 用真实飞书卡片实测，行内代码与代码块里 HTML 实体不解码（`&lt;` 原样
 *  显示）、原始标签不生效（`<font color='red'>` 显示为文字），所以代码区不能转义。但代码区是按我们自己的
 *  解析判定的，飞书若把某段当正文，里面的 `<at id=all>` 就成了 @所有人：只在 `<at`（后接空白、`/`、`>` 或
 *  结尾，不分大小写）的 `<` 后插零宽空格，与文本消息的 `neutralizeTextMentions` 相同，看起来不变、不再是
 *  提及标签。其他标签不动，用户从卡片复制的 HTML 代码保持原样。 */
function neutralizeMentionsInCode(code: string): string {
  return code.replace(/<(?=at(?:[\s/>]|$))/gi, `<${String.fromCodePoint(0x200b)}`)
}

/** 把不可信文本(用户消息 / LLM 正文 / 工具输出 / SDK 结构化字段)规范化成
 *  Card Kit markdown 元素可安全渲染的 content:代码块与行内 code 字面保留
 *  (只拆开其中的 `<at` 提及标签),只清洗其外 prose —— 转义 & < >(防被 CardKit
 *  当 HTML 结构吞)+ 降级外链图片。代码主动构造的飞书标签(<font> 等)经此函数会被转义;
 *  需保留标签做彩色的场景(如 notify opts.text)用 downgradeExternalImagesForCardKit。
 *  保留 **粗体** / [文字](url) / 列表 / 代码块等合法 markdown。
 *  公式先降级成代码，再按降级后的代码区清洗：降级出的代码与原有代码一样显示公式原文（先转义的话，
 *  `\(a<b\)` 会在代码里显示成 `a&lt;b`）；公式里的反引号截出的部分落在代码区外，照常转义。 */
export function sanitizeMarkdownForCardKit(text: string): string {
  const prose = (s: string) => transformMarkdownProse(downgradeMathBlocksInProse(s),
    p => downgradeExternalImagesInProse(escapeHtmlEntities(p)), neutralizeMentionsInCode)
  return transformMarkdownProse(text, prose, neutralizeMentionsInCode)
}

/** 飞书卡片 markdown 不渲染 LaTeX($$…$$ / \\[…\\] / \\(…\\) / $…$ 以及
 *  \\text{}/\\frac{}{}{} 这类裸命令)——原样透传会得到夹着反斜杠命令的乱码
 *  正文。降级成代码块:公式至少等宽完整可读,不再和正文混排。
 *  $…$ inline 需带数学特征(\\ 命令或 ^ _ =)才降级 —— 「$5 和 $10」这类
 *  普通美元文本不误伤。 */
function downgradeMathBlocksInProse(s: string): string {
  // 依次等价于 .replace(/\\\[([\s\S]*?)\\\]/g, …)、/\$\$([\s\S]*?)\$\$/g、/\\\(([\s\S]*?)\\\)/g，
  // 但线性扫描：懒惰正则为每个未闭合的定界符重扫到文末。
  const replaceDelimited = (text: string, open: string, close: string, replace: (body: string) => string): string => {
    let out = ''
    let last = 0
    for (const span of delimitedSpans(text, [{ open, close }], 0)) {
      out += text.slice(last, span.start) + replace(span.body)
      last = span.end
    }
    return out + text.slice(last)
  }
  const codeBlock = (body: string) => `\n\`\`\`\n${body.trim()}\n\`\`\`\n`
  // \[ … \] 与 $$ … $$(display math)→ 代码块;\( … \)(inline math)→ 行内 code,定界符无歧义,直接降级
  const blocks = replaceDelimited(replaceDelimited(s, '\\[', '\\]', codeBlock), '$$', '$$', codeBlock)
  return replaceDelimited(blocks, '\\(', '\\)', body => `\`${body.trim()}\``)
    // $…$ 仅在含数学特征(反斜杠命令 / ^ / _ / =)时降级,防美元金额误伤
    .replace(/\$([^$\n]+)\$/g, (m, body: string) =>
      /\\|\^|_|=/.test(body) ? `\`${body.trim()}\`` : m)
}

/** 只降级外链图片、不转义 HTML —— 给 notify 这种调用方用:opts.text 里想用
 *  <font color='...'> 做彩色强调(Card Kit 支持的合法标签,不执行脚本)。卡
 *  失败的根因是外链图片(img_key 被拒),不是 HTML 标签,故只防图片、保留
 *  <font> 等标签;代码块与行内 code 仍字面保留,只同 sanitizeMarkdownForCardKit
 *  一样拆开其中的 `<at`。正文里有意写的 `<at id=…>`(notify 回复提示 @ 回复人)不动。 */
export function downgradeExternalImagesForCardKit(text: string): string {
  return transformMarkdownProse(text, downgradeExternalImagesInProse, neutralizeMentionsInCode)
}
