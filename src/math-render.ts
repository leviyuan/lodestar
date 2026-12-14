/**
 * Assistant Markdown 公式管线。
 *
 * - 代码围栏/行内代码保持字面量，不参与公式识别。
 * - 简单 inline 公式转成 Unicode 文本，复杂 inline 与 display 公式渲染成图。
 * - 返回严格按源码顺序排列的 markdown/image blocks，调用方可原位插入卡片。
 * - 任何渲染或上传失败都在原位置保留完整 LaTeX，并写明错误日志。
 *
 * MathJax 会把缺少内置轮廓的 CJK 直接输出为 SVG <text>；Resvg 加载当前
 * 平台的系统 CJK 字体链。不要再用字符占位/路径替换：那会与真实变量
 * 冲突，也会在长中文公式中生成非法 TeX。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { log, logError } from './log.ts'
import { delimitedSpans, findMarkdownCodeRanges, type Delimiter } from './markdown-code.ts'

const require_ = createRequire(import.meta.url)

const EX_RATIO = 0.5
const DISPLAY_EM = 22
const INK = '#1F2329'
const PAPER = '#F7F8FA'
const PAD_X = 12
const PAD_Y = 8
const MAX_IMAGE_WIDTH = 720
const MIN_CONTENT_HEIGHT = 14
/** 飞书历史 custom_width/compact_width 的移动端安全宽度是 278px。小图
 * 保持原尺寸；更宽的图交给 fit_horizontal 按实际卡片容器响应式缩小。 */
const MAX_FIXED_FORMULA_WIDTH = 278
const CACHE_VERSION = 'v4-native-cjk-tail-pad'
/** MathJax 的 CJK <text> advance 是 1000 SVG unit，但根 viewBox 会停在
 * 最后一个字的 origin，未计入该字实际轮廓。预留略大于一个 advance，防
 * 最长一行的末字在 nested SVG 内部被裁掉。 */
const NATIVE_TEXT_TAIL_UNITS = 1100
const CJK_FONT_FAMILY = process.platform === 'win32'
  ? 'Microsoft YaHei'
  : process.platform === 'darwin'
    ? 'PingFang SC'
    : 'Noto Sans CJK SC'
const CJK_FONT_FALLBACKS = 'Noto Sans CJK SC, Noto Sans CJK JP, Microsoft YaHei, PingFang SC, Arial Unicode MS, sans-serif'

type MathJaxRuntime = {
  adaptor: ReturnType<typeof import('mathjax-full/js/adaptors/liteAdaptor.js')['liteAdaptor']>
  doc: ReturnType<typeof import('mathjax-full/js/mathjax.js')['mathjax']['document']>
  /** TeX 输入；每个公式转换前 `reset()`，清掉上一个公式留下的 \label 与编号。 */
  texInput: { reset(): void }
}

const mjxByEm = new Map<number, MathJaxRuntime>()
const UNUSED_TEX_PACKAGES = new Set(['html', 'action'])
/** 不加载 html/action 包，它们的常用命令在静态图里只显示内容：\href、\class、\cssId、\style 排第二个参数，
 * \mathtip、\texttip 排第一个。其余参数（URL、类名、CSS、提示）由 TeX 按括号原样读入后直接丢弃，不解析，
 * 里面的 `#`、`%`、`_` 不会报错，也进不了图。内容套一层 `{}` 当作整体（`\href{u}{a+b}^2` 的上标作用于整个
 * a+b，同原命令）。\toggle、\data 不在其列，仍按未定义宏显示。 */
const STATIC_HTML_ACTION_MACROS = {
  href: ['{#2}', 2], class: ['{#2}', 2], cssId: ['{#2}', 2], style: ['{#2}', 2],
  mathtip: ['{#1}', 2], texttip: ['{#1}', 2],
}
/** Elements MathJax's SVG output (fontCache 'none') never has, through which Resvg would load a
 * file or copy other nodes. resvg-js has no option that stops it loading local images. */
const EXTERNAL_SVG_ELEMENT = /<(?:image|feImage|use|foreignObject|script)\b/i

function mathjaxRuntime(em: number): MathJaxRuntime {
  const existing = mjxByEm.get(em)
  if (existing) return existing

  const { liteAdaptor } = require_('mathjax-full/js/adaptors/liteAdaptor.js')
  const { RegisterHTMLHandler } = require_('mathjax-full/js/handlers/html.js')
  const { mathjax } = require_('mathjax-full/js/mathjax.js')
  const { TeX } = require_('mathjax-full/js/input/tex.js')
  const { AllPackages } = require_('mathjax-full/js/input/tex/AllPackages.js')
  const { SVG } = require_('mathjax-full/js/output/svg.js')
  const { LiteParser } = require_('mathjax-full/js/adaptors/lite/Parser.js')
  const adaptor = liteAdaptor({ fontSize: em })
  // MathJax's LiteParser writes "CDATA" attributes (style, href…) and the text of PCDATA elements
  // (title…) without escaping, so TeX such as \href, \style, \bbox[…], \unicode[…] or \texttip
  // could close the value and add SVG elements, e.g. an <image> that Resvg reads from the local
  // disk. Serialize every attribute and text node as XML instead.
  adaptor.parser = new (class extends LiteParser {
    static CDATA_ATTR = {}
    static PCDATA = {}
    protectAttribute(text: unknown): string { return escapeXmlAttribute(String(text)) }
  })()
  RegisterHTMLHandler(adaptor)
  // html (\href, \style, \class, \cssId, \data) and action (\toggle, \texttip…) only work in a
  // live page; a static PNG has no links, style hooks or tooltips.
  const texInput = new TeX({
    packages: AllPackages.filter((name: string) => !UNUSED_TEX_PACKAGES.has(name)),
    // multline 默认占满 80em 的容器，缩进图片宽度后字小得看不清；按自然宽度排（首行靠左、末行靠右）。
    ams: { multlineWidth: 'auto' },
    macros: STATIC_HTML_ACTION_MACROS,
  })
  const doc = mathjax.document('', {
    InputJax: texInput,
    OutputJax: new SVG({ fontCache: 'none' }),
  })
  const runtime = { adaptor, doc, texInput }
  mjxByEm.set(em, runtime)
  return runtime
}

interface FormulaSvg {
  svg: string
  width: number
  height: number
}

function parseNumber(value: string | undefined, label: string): number {
  const parsed = Number.parseFloat(value ?? '')
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`MathJax SVG missing valid ${label}`)
  }
  return parsed
}

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** xcolor 颜色模型下的取值 → `#rrggbb`，取值不合法为 null。rgb / RGB / gray 的校验与换算同 MathJax 自己的
 * （`floor(n × 255)`、小写），这些原本就能排的写法换成 `#rrggbb` 后输出逐字节不变。 */
function colorModelHex(model: string, spec: string): string | null {
  const hex = (values: number[]) => `#${values.map(value => value.toString(16).padStart(2, '0')).join('')}`
  const decimal = /^(?:\d+(?:\.\d*)?|\.\d+)$/
  const value = spec.trim()
  const parts = value.split(/\s*,\s*/)
  if (model === 'HTML') return /^[0-9A-Fa-f]{6}$/.test(value) ? `#${value}` : null
  if (model === 'gray') {
    const level = Math.floor(Number(value) * 255)
    return decimal.test(value) && Number(value) <= 1 ? hex([level, level, level]) : null
  }
  if (model === 'rgb' && parts.length === 3 && parts.every(part => decimal.test(part) && Number(part) <= 1)) {
    return hex(parts.map(part => Math.floor(Number(part) * 255)))
  }
  if (model === 'RGB' && parts.length === 3 && parts.every(part => /^\d+$/.test(part) && Number(part) <= 255)) return hex(parts.map(Number))
  return null
}

/** MathJax 的 color 包只给 \color、\textcolor 认 rgb / RGB / gray，不认常用的 HTML（`\color[HTML]{FF8800}` 报
 * Color model 'HTML' not defined）；\colorbox、\fcolorbox 没有模型参数，`[HTML]` 被当成颜色名排出乱码。送进 MathJax
 * 前把这四个命令的 `[HTML]{FF8800}`、`[rgb]{1,0.5,0}`、`[RGB]{255,128,0}`、`[gray]{0.5}` 换成 `{#rrggbb}`；
 * \fcolorbox 的 `[模型]{边框}{底色}` 两色同一模型，`[模型]{边框}[模型]{底色}`、`{边框}[模型]{底色}` 各按各的。取值
 * 不合法的保持原样，照旧报错并在原位保留 LaTeX。`\\color` 是换行加字母，不是颜色命令。 */
function normalizeColorModels(tex: string): string {
  const head = String.raw`(?<!\\)((?:\\\\)*)\\`
  return tex
    .replace(new RegExp(String.raw`${head}(color|textcolor|colorbox)\s*\[([^\]]*)\]\s*\{([^{}]*)\}`, 'g'),
      (whole, escapes: string, command: string, model: string, spec: string) => {
        const color = colorModelHex(model, spec)
        return color ? `${escapes}\\${command}{${color}}` : whole
      })
    .replace(new RegExp(String.raw`${head}fcolorbox\s*(?:\[([^\]]*)\]\s*)?\{([^{}]*)\}\s*(?:\[([^\]]*)\]\s*)?\{([^{}]*)\}`, 'g'),
      (whole, escapes: string, frameModel: string | undefined, frame: string, backgroundModel: string | undefined, background: string) => {
        if (frameModel === undefined && backgroundModel === undefined) return whole
        const frameColor = frameModel === undefined ? frame : colorModelHex(frameModel, frame)
        const backgroundColor = colorModelHex(backgroundModel ?? frameModel!, background)
        return frameColor && backgroundColor ? `${escapes}\\fcolorbox{${frameColor}}{${backgroundColor}}` : whole
      })
}

/** TeX → 带浅色不透明底与 padding 的独立 SVG。 */
function renderTeXToSVG(texSrc: string, em = DISPLAY_EM, display = true): FormulaSvg | null {
  try {
    const ex = em * EX_RATIO
    const { adaptor, doc, texInput } = mathjaxRuntime(em)
    // 每个公式各自独立：MathJax 在同一文档里累计 \label，不清掉的话同一标签第二次出现（另一个公式，
    // 或同一公式重新渲染）就报 multiply defined。
    texInput.reset()
    const node = doc.convert(normalizeColorModels(texSrc), { display, em, ex, containerWidth: 80 * em })
    const outer = adaptor.outerHTML(node)
    if (/data-mjx-error=|mjx-merror/.test(outer)) {
      const detail = outer.match(/data-mjx-error="([^"]+)"/)?.[1] ?? 'MathJax parse error'
      throw new Error(detail)
    }

    const svgStart = outer.indexOf('<svg')
    const svgEnd = outer.lastIndexOf('</svg>')
    if (svgStart < 0 || svgEnd < 0) throw new Error('MathJax returned no SVG')
    const markup = outer.slice(svgStart, svgEnd + 6)
    if (EXTERNAL_SVG_ELEMENT.test(markup)) throw new Error('MathJax SVG has an external or reference element')
    const openTag = markup.match(/^<svg\b[^>]*>/)?.[0]
    if (!openTag) throw new Error('MathJax returned malformed SVG root')

    // 带 \tag 编号的公式：MathJax 输出占满容器的根（width="100%"、style 写 min-width、没有 viewBox），
    // 根 <g> 的 scale 把内容换成像素，嵌套 <svg> 再按视口把公式居中、编号靠右。按 min-width 定宽，
    // 补上以像素为单位的 viewBox，这些百分比定位就落在这个宽度里。
    const fullWidth = /\bwidth="100%"/.test(openTag)
    const widthEx = parseNumber(openTag.match(fullWidth ? /\bmin-width:\s*([\d.]+)ex/ : /\bwidth="([\d.]+)ex"/)?.[1], 'width')
    const heightEx = parseNumber(openTag.match(/\bheight="([\d.]+)ex"/)?.[1], 'height')
    const viewBox = fullWidth ? `0 0 ${widthEx * ex} ${heightEx * ex}` : openTag.match(/\bviewBox="([^"]+)"/)?.[1]
    if (!viewBox) throw new Error('MathJax SVG missing viewBox')
    const viewBoxParts = viewBox.trim().split(/[\s,]+/).map(Number)
    if (
      viewBoxParts.length !== 4 ||
      viewBoxParts.some(part => !Number.isFinite(part)) ||
      viewBoxParts[2] <= 0 ||
      viewBoxParts[3] <= 0
    ) {
      throw new Error('MathJax SVG has invalid viewBox')
    }
    const [viewBoxX, viewBoxY, viewBoxWidth, viewBoxHeight] = viewBoxParts
    // 末字余量按 MathJax 单位补在根 viewBox 右侧；占满容器的根以像素定宽、内容按宽度居中/靠右，
    // 补宽只会把整体挪开，CJK 编号与正文实测完整，不补。
    const nativeTextTail = /<text\b/.test(markup) && !fullWidth ? NATIVE_TEXT_TAIL_UNITS : 0
    const safeViewBox = `${viewBoxX} ${viewBoxY} ${viewBoxWidth + nativeTextTail} ${viewBoxHeight}`

    const baseNaturalWidth = widthEx * ex
    const nativeTextTailPx = nativeTextTail * (baseNaturalWidth / viewBoxWidth)
    const naturalWidth = Math.max(1, Math.ceil(baseNaturalWidth + nativeTextTailPx))
    const naturalHeight = Math.max(1, Math.ceil(heightEx * ex))
    const maxContentWidth = MAX_IMAGE_WIDTH - PAD_X * 2
    const scale = Math.min(1, maxContentWidth / naturalWidth)
    const contentWidth = Math.max(1, Math.round(naturalWidth * scale))
    const contentHeight = Math.max(1, Math.round(naturalHeight * scale))
    if (scale < 1 && contentHeight < MIN_CONTENT_HEIGHT) {
      throw new Error(`formula would be unreadable after width cap (${contentWidth}x${contentHeight})`)
    }
    const width = contentWidth + PAD_X * 2
    const height = contentHeight + PAD_Y * 2

    const body = markup.slice(openTag.length, -6)
      .replace(/currentColor/g, INK)
      .replace(/font-family="serif"/g, `font-family="${CJK_FONT_FALLBACKS}"`)
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" style="color:${INK}">`,
      `<rect x="0" y="0" width="${width}" height="${height}" rx="6" fill="${PAPER}"/>`,
      `<svg x="${PAD_X}" y="${PAD_Y}" width="${contentWidth}" height="${contentHeight}" viewBox="${escapeXmlAttribute(safeViewBox)}" preserveAspectRatio="xMidYMid meet">`,
      body,
      '</svg>',
      '</svg>',
    ].join('')
    return { svg, width, height }
  } catch (error) {
    logError('math-render: TeX to SVG failed', error)
    return null
  }
}

/** TeX → 跨明暗主题可读的 PNG bytes 与精确像素尺寸。 */
export function renderTeXToPNG(
  texSrc: string,
  em = DISPLAY_EM,
  display = true,
): { png: Uint8Array; width: number; height: number } | null {
  const renderedSvg = renderTeXToSVG(texSrc, em, display)
  if (!renderedSvg) return null
  try {
    const { Resvg } = require_('@resvg/resvg-js') as typeof import('@resvg/resvg-js')
    const rendered = new Resvg(renderedSvg.svg, {
      background: PAPER,
      fitTo: { mode: 'original' },
      shapeRendering: 2,
      textRendering: 1,
      font: {
        // MathJax draws its own glyphs as paths; only native <text> (CJK and other
        // characters outside its fonts) needs a system font. Scanning the system fonts
        // costs hundreds of milliseconds of blocked event loop per formula.
        loadSystemFonts: /<text\b/.test(renderedSvg.svg),
        serifFamily: CJK_FONT_FAMILY,
        sansSerifFamily: CJK_FONT_FAMILY,
      },
    }).render()
    const png = rendered.asPng()
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
    const width = view.getUint32(16)
    const height = view.getUint32(20)
    if (width !== renderedSvg.width || height !== renderedSvg.height) {
      throw new Error(`PNG dimensions ${width}x${height} != SVG ${renderedSvg.width}x${renderedSvg.height}`)
    }
    return { png, width, height }
  } catch (error) {
    logError('math-render: SVG to PNG failed', error)
    return null
  }
}

// ── 代码感知公式定位 ─────────────────────────────────────────────────

export interface MathSpan {
  start: number
  end: number
  tex: string
  raw: string
  display: boolean
}

function looksLikeSingleDollarMath(tex: string): boolean {
  if (/^[A-Za-zΑ-ω]$/.test(tex)) return true
  if (/\\[A-Za-z]+|[_^=]|[{}]|[≤≥≠≈∑∫√]/.test(tex)) return true
  return /[A-Za-zΑ-ω]\s*[+\-*/<>]\s*[A-Za-zΑ-ω0-9]/.test(tex)
}

function findMathInProse(prose: string, offset: number): MathSpan[] {
  const spans: MathSpan[] = []
  const push = (index: number, raw: string, tex: string, display: boolean): void => {
    const trimmed = tex.trim()
    if (!trimmed) return
    spans.push({
      start: offset + index,
      end: offset + index + raw.length,
      tex: trimmed,
      raw,
      display,
    })
  }

  // 等价于 /(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$|\\\[([\s\S]+?)\\\]/g 与 /\\\(([\s\S]+?)\\\)/g，
  // 但线性扫描：懒惰正则会为每个未闭合的 \[ / \( 重扫到文末，大量未闭合定界符会卡住主线程。
  const delimited = (delimiters: Delimiter[], display: boolean) => {
    for (const span of delimitedSpans(prose, delimiters, 1)) push(span.start, prose.slice(span.start, span.end), span.body, display)
  }
  delimited([{ open: '$$', close: '$$', escapable: true }, { open: '\\[', close: '\\]' }], true)
  delimited([{ open: '\\(', close: '\\)' }], false)

  // 两侧都不能紧邻另一个 `$`，否则 `$$display$$` 的第二/第四个 `$`
  // 会被误当成一组 single-dollar，并把后续真正的 inline 区间一起吞掉。
  const singleDollar = /(?<![\\$])\$(?!\$)([^$\n]+?)(?<![\\$])\$(?!\$)/g
  let match: RegExpExecArray | null
  while ((match = singleDollar.exec(prose)) !== null) {
    const tex = (match[1] ?? '').trim()
    if (looksLikeSingleDollarMath(tex)) push(match.index, match[0], tex, false)
  }

  spans.sort((a, b) => a.start - b.start || b.end - a.end)
  const nonOverlapping: MathSpan[] = []
  let consumedUntil = -1
  for (const span of spans) {
    if (span.start < consumedUntil) continue
    nonOverlapping.push(span)
    consumedUntil = span.end
  }
  return nonOverlapping
}

function findMathSpans(text: string): MathSpan[] {
  const protectedRanges = findMarkdownCodeRanges(text)
  const spans: MathSpan[] = []
  let last = 0
  for (const range of protectedRanges) {
    if (last < range.start) spans.push(...findMathInProse(text.slice(last, range.start), last))
    last = Math.max(last, range.end)
  }
  if (last < text.length) spans.push(...findMathInProse(text.slice(last), last))
  return spans
}

// ── inline Unicode 转写 ───────────────────────────────────────────────

const GREEK: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ',
  iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ',
  Lambda: 'Λ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
}

function unicodeMathify(tex: string): string | null {
  let value = tex
  value = value.replace(/\\text\{([^{}]*)\}/g, '$1')
  value = value.replace(/\\left\s*/g, '').replace(/\\right\s*/g, '')
  value = value.replace(/\\([A-Za-z]+)\b/g, (whole, name: string) => {
    if (GREEK[name]) return GREEK[name]
    if (name === 'times') return '×'
    if (name === 'cdot') return '·'
    if (name === 'div') return '÷'
    if (name === 'pm') return '±'
    if (name === 'leq' || name === 'le') return '≤'
    if (name === 'geq' || name === 'ge') return '≥'
    if (name === 'neq' || name === 'ne') return '≠'
    if (name === 'approx') return '≈'
    if (name === 'sim') return '~'
    if (name === 'infty') return '∞'
    if (name === 'partial') return '∂'
    if (name === 'nabla') return '∇'
    if (name === 'sqrt') return '√'
    if (name === 'to') return '→'
    return whole
  })
  // 任何未消费的 TeX 转义都走图片，避免把半截命令冒充 Unicode 结果。
  if (/\\/.test(value)) return null
  value = value.replace(/([_^])\{([^{}]+)\}/g, (_whole, operator: string, body: string) =>
    body.length === 1 ? `${operator}${body}` : `${operator}(${body})`)
  value = value.replace(/√\{([^{}]+)\}/g, '√($1)')
  if (/[{}]/.test(value)) return null
  return value
}

// ── PNG 上传、缓存与有序 block 输出 ─────────────────────────────────

export interface FormulaUploadMeta {
  tex: string
  width: number
  height: number
}

export type FormulaUploader = (
  filePath: string,
  meta: FormulaUploadMeta,
) => Promise<string | null>

export interface FormulaImageElement {
  tag: 'img'
  img_key: string
  alt: { tag: 'plain_text'; content: string }
  scale_type: 'crop_center' | 'fit_horizontal'
  size?: string
  preview: false
}

export type RenderedMathBlock =
  | { type: 'markdown'; text: string }
  | { type: 'image'; tex: string; index: number; element: FormulaImageElement }

export interface RenderMathResult {
  blocks: RenderedMathBlock[]
  formulaCount: number
  renderedImageCount: number
}

export interface RenderMathOptions {
  uploader?: FormulaUploader
}

interface UploadedFormula {
  key: string
  width: number
  height: number
}

const defaultUploader: FormulaUploader = async (filePath) => {
  // 延迟导入：纯解析/PNG 单测不应同步读取真实 Lodestar config 或凭据。
  const { uploadImageKey } = await import('./feishu.ts')
  return uploadImageKey(filePath, undefined, { inline: true })
}

let uploaderIds = new WeakMap<FormulaUploader, number>()
let nextUploaderId = 1
const uploadedCache = new Map<string, UploadedFormula>()
const uploadInflight = new Map<string, Promise<UploadedFormula | null>>()
const MAX_UPLOADED_FORMULA_CACHE = 512

function uploaderId(uploader: FormulaUploader): number {
  let id = uploaderIds.get(uploader)
  if (id !== undefined) return id
  id = nextUploaderId++
  uploaderIds.set(uploader, id)
  return id
}

function uploadCacheKey(tex: string, uploader: FormulaUploader): string {
  return `${CACHE_VERSION}\0${uploaderId(uploader)}\0${tex}`
}

function fnv1a(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

async function uploadTeX(tex: string, uploader: FormulaUploader): Promise<UploadedFormula | null> {
  const cacheKey = uploadCacheKey(tex, uploader)
  const cached = uploadedCache.get(cacheKey)
  if (cached) return cached
  const running = uploadInflight.get(cacheKey)
  if (running) return running

  const task = (async (): Promise<UploadedFormula | null> => {
    const rendered = renderTeXToPNG(tex, DISPLAY_EM, true)
    if (!rendered) return null

    let tempDir: string | null = null
    try {
      tempDir = await mkdtemp(join(tmpdir(), 'lodestar-math-'))
      const filePath = join(tempDir, `formula-${fnv1a(tex)}.png`)
      await writeFile(filePath, rendered.png)
      const key = await uploader(filePath, {
        tex,
        width: rendered.width,
        height: rendered.height,
      })
      if (!key) {
        log('math-render: upload returned no image key')
        return null
      }
      const uploaded = { key, width: rendered.width, height: rendered.height }
      if (uploadedCache.has(cacheKey)) uploadedCache.delete(cacheKey)
      uploadedCache.set(cacheKey, uploaded)
      while (uploadedCache.size > MAX_UPLOADED_FORMULA_CACHE) {
        const oldest = uploadedCache.keys().next().value
        if (typeof oldest !== 'string') break
        uploadedCache.delete(oldest)
      }
      return uploaded
    } catch (error) {
      logError('math-render: upload failed', error)
      return null
    } finally {
      if (tempDir) {
        try {
          await rm(tempDir, { recursive: true, force: true })
        } catch (error) {
          logError('math-render: temporary file cleanup failed', error)
        }
      }
    }
  })()

  uploadInflight.set(cacheKey, task)
  try {
    return await task
  } finally {
    uploadInflight.delete(cacheKey)
  }
}

function imageBlock(uploaded: UploadedFormula, span: MathSpan, index: number): RenderedMathBlock {
  const fitsFixedWidth = uploaded.width <= MAX_FIXED_FORMULA_WIDTH
  return {
    type: 'image',
    tex: span.tex,
    index,
    element: {
      tag: 'img',
      img_key: uploaded.key,
      alt: {
        tag: 'plain_text',
        content: span.tex.replace(/\s+/g, ' ').slice(0, 80),
      },
      scale_type: fitsFixedWidth ? 'crop_center' : 'fit_horizontal',
      ...(fitsFixedWidth ? { size: `${uploaded.width}px ${uploaded.height}px` } : {}),
      preview: false,
    },
  }
}

/**
 * 一段 assistant Markdown → 原位有序 blocks。
 *
 * 例：`A $$x$$ B $$y$$ C` 返回
 * markdown(A), image(x), markdown(B), image(y), markdown(C)。
 */
export async function renderMathInText(
  text: string,
  options: RenderMathOptions = {},
): Promise<RenderMathResult> {
  const spans = findMathSpans(text)
  if (!spans.length) {
    return {
      blocks: [{ type: 'markdown', text }],
      formulaCount: 0,
      renderedImageCount: 0,
    }
  }

  const uploader = options.uploader ?? defaultUploader
  const resolved = await Promise.all(spans.map(async span => {
    if (!span.display) {
      const unicode = unicodeMathify(span.tex)
      if (unicode !== null) return { unicode, uploaded: null }
    }
    return { unicode: null, uploaded: await uploadTeX(span.tex, uploader) }
  }))
  const blocks: RenderedMathBlock[] = []
  let markdown = ''
  let last = 0
  let imageIndex = 0

  const flushMarkdown = (): void => {
    if (!markdown) return
    // 独立 image 元素已提供视觉间距；不要为公式两侧纯换行创建空元素。
    if (markdown.trim()) blocks.push({ type: 'markdown', text: markdown })
    markdown = ''
  }

  for (let spanIndex = 0; spanIndex < spans.length; spanIndex++) {
    const span = spans[spanIndex]
    const replacement = resolved[spanIndex]
    markdown += text.slice(last, span.start)
    if (replacement.unicode !== null) {
      markdown += replacement.unicode
      last = span.end
      continue
    }

    const uploaded = replacement.uploaded
    if (!uploaded) {
      markdown += span.raw
      last = span.end
      continue
    }

    flushMarkdown()
    blocks.push(imageBlock(uploaded, span, imageIndex++))
    last = span.end
  }

  markdown += text.slice(last)
  flushMarkdown()
  if (!blocks.length) blocks.push({ type: 'markdown', text })
  return {
    blocks,
    formulaCount: spans.length,
    renderedImageCount: imageIndex,
  }
}

export function hasMathSpans(text: string): boolean {
  return findMathSpans(text).length > 0
}

function resetUploadStateForTests(): void {
  uploadedCache.clear()
  uploadInflight.clear()
  uploaderIds = new WeakMap()
  nextUploaderId = 1
}

export const __test = {
  findCodeRanges: findMarkdownCodeRanges,
  findMathSpans,
  normalizeColorModels,
  renderTeXToSVG,
  renderTeXToPNG,
  unicodeMathify,
  resetUploadStateForTests,
  constants: {
    INK,
    PAPER,
    PAD_X,
    PAD_Y,
    MAX_IMAGE_WIDTH,
    MIN_CONTENT_HEIGHT,
    MAX_FIXED_FORMULA_WIDTH,
    CJK_FONT_FAMILY,
    NATIVE_TEXT_TAIL_UNITS,
  },
}
