/** 标准文本 API 的美元价快照。按请求选档，不能拿一天的总输入判断是否为长上下文。 */
export const PRICE_DATE = '2026-12-30'
export const PRICE_LINKS = {
  OpenAI: 'https://developers.openai.com/api/docs/pricing',
  Anthropic: 'https://platform.claude.com/docs/en/about-claude/pricing',
  Google: 'https://cloud.google.com/model-garden/pricing',
  DeepSeek: 'https://api-docs.deepseek.com/quick_start/pricing/',
  'Z.ai': 'https://docs.z.ai/guides/overview/pricing',
  OpenRouter: 'https://openrouter.ai/models',
}

export interface Price {
  source: '原厂' | 'OpenRouter'
  date: string
  input: number
  read: number
  write: number
  longWrite: number
  output: number
  tier: string
}

export type PriceLookup = (model: string, at: number, prompt: number) => { model: string; price: Price } | null

function rate(input: number, read: number, output: number, write = input, longWrite = write, tier = ''): Price {
  return { input, read, output, write, longWrite, tier, source: '原厂', date: PRICE_DATE }
}

const catalog = new Map<string, { normal: Price; threshold?: number; long?: Price }>()
function add(names: string, normal: Price, threshold?: number, long?: Price): void {
  for (const name of names.split(' ')) catalog.set(name, { normal, threshold, long })
}

function gpt(names: string, input: number, read: number, output: number): void {
  add(names, rate(input, read, output, input * 1.25, input * 2.5),
    272_000, rate(input * 2, read * 2, output * 1.5, input * 2.5, input * 5, '长上下文'))
}
gpt('gpt-6.3-astra gpt-6.2-astra', 8, 0.4, 40)
gpt('gpt-6.2-sol gpt-6.1-sol', 2, 0.1, 10)
gpt('gpt-6.1-terra', 1, 0.05, 5)
gpt('gpt-6-astra', 10, 1, 50)
gpt('gpt-6-sol', 2, 0.2, 10)
gpt('gpt-6-luna', 0.1, 0.01, 0.5)
gpt('gpt-5.6-sol', 5, 0.5, 30)
gpt('gpt-5.6-terra', 2, 0.2, 12)
gpt('gpt-5.6-luna', 0.2, 0.02, 1.2)
add('gpt-5.5', rate(5, 0.5, 30), 272_000, rate(10, 1, 45, 10, 10, '长上下文'))
add('gpt-5.4', rate(2.5, 0.25, 15), 272_000, rate(5, 0.5, 22.5, 5, 5, '长上下文'))
add('gpt-5.4-mini', rate(0.75, 0.075, 4.5))
add('gpt-5.4-nano', rate(0.2, 0.02, 1.25))
add('gpt-5.3-codex gpt-5.2-codex gpt-5.2', rate(1.75, 0.175, 14))
add('gpt-5.1 gpt-5.1-codex gpt-5.1-codex-max gpt-5 gpt-5-codex', rate(1.25, 0.125, 10))
add('gpt-5-mini gpt-5.1-codex-mini', rate(0.25, 0.025, 2))

add('claude-fable-5-2 claude-mythos-5-2', rate(8, 0.2, 40, 10, 16))
add('claude-fable-5-1 claude-mythos-5-1', rate(10, 0.25, 50, 12.5, 20))
add('claude-fable-5 claude-mythos-5', rate(10, 1, 50, 12.5, 20))
add('claude-opus-5-6 claude-opus-5-5', rate(4, 0.2, 20, 5, 8))
add('claude-opus-5 claude-opus-4-8 claude-opus-4-7 claude-opus-4-6 claude-opus-4-5', rate(5, 0.5, 25, 6.25, 10))
add('claude-opus-4-1 claude-opus-4', rate(15, 1.5, 75, 18.75, 30))
add('claude-sonnet-5-6 claude-sonnet-5-5', rate(2, 0.1, 10, 2.5, 4))
add('claude-sonnet-5', rate(2, 0.2, 10, 2.5, 4))
add('claude-sonnet-4-6 claude-sonnet-4-5 claude-sonnet-4', rate(3, 0.3, 15, 3.75, 6))
add('claude-haiku-4-5', rate(1, 0.1, 5, 1.25, 2))
add('claude-haiku-5-5', rate(0.1, 0.01, 0.5, 0.125, 0.2), 100_000, rate(0.5, 0.05, 2.5, 0.625, 1, '长上下文'))

add('glm-5.4 glm-5.3 glm-5.2 glm-5.1', rate(1.4, 0.26, 4.4))
add('glm-5.3-flash', rate(0.15, 0.03, 0.5))
add('glm-5.3-flashx', rate(0.37, 0.075, 1.25))
add('glm-5', rate(1, 0.2, 3.2))
add('glm-4.7 glm-4.6', rate(0.6, 0.11, 2.2))

add('gemini-4-carbon gemini-4-argon', rate(4, 0.2, 20))
add('gemini-4-neon', rate(3, 0.15, 15))
add('gemini-4-hydrogen gemini-4-helium gemini-helium', rate(1.5, 0.075, 7.5))
add('gemini-3.5-flash', rate(1.5, 0.15, 9))
add('gemini-3.5-flash-lite', rate(0.3, 0.03, 2.5))

/** 不再列在目录中的历史版本，OpenRouter 的模型页仍保留标准费率。 */
const retired = new Map([
  ['tencent/hy4-preview', rate(0.834, 0.042, 2.501)],
  ['meituan/longcat-2.0', rate(0.3, 0.006, 1.2)],
  ['xiaomi/mimo-v2.5-pro', rate(0.3045, 0.0028, 0.609)],
])

/** 不把任意中转站别名、未知 slug 或原始历史里的文本带进跨项目报告。 */
export function modelPrice(raw: unknown, at: number, promptTokens: number, lookup?: PriceLookup): { model: string; price: Price | null } {
  if (typeof raw !== 'string') return { model: 'MISS', price: null }
  const id = raw.toLowerCase().trim().replace(/\[1m\]$/, '')
  if (id.includes('/')) {
    const listing = lookup?.(id, at, promptTokens)
    if (listing) return listing
    const price = retired.get(id)
    if (price) return { model: id, price: { ...price, source: 'OpenRouter' } }
  }
  const model = id
    .replace(/^(?:anthropic|openai|google|deepseek|z-ai|zai)\//, '')
    .replace(/-\d{4}-?\d{2}-?\d{2}$/, '')
    .replace(/(?:-tiered)?-(?:low|medium|high|xhigh|max)$/, '')
    .replace(/^(claude-\w+-\d)\.(\d)$/, '$1-$2')
  if (model === 'gemini-3.8-flash' || model === 'gemini-3.7-flash') {
    const early = at < Date.UTC(2027, 0, 1)
    return { model, price: early ? rate(0.75, 0.075, 3.75, 0.75, 0.75, '限时价') : rate(1.5, 0.15, 7.5) }
  }
  if (['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4.1-flash', 'deepseek-v4-pro'].includes(model)) {
    const date = new Date(at)
    const hour = date.getUTCHours()
    const weekday = date.getUTCDay()
    // 北京时间周一至周五 09:00–12:00、14:00–18:00，这两个时段与 UTC 的星期相同。
    const peak = weekday >= 1 && weekday <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10))
    const [input, read, output] = model === 'deepseek-v4-pro' ? [0.66, 0.022, 1.98] : [0.15, 0.003, 0.6]
    const f = peak ? 2 : 1
    return { model, price: rate(input * f, read * f, output * f, input * f, input * f, peak ? '高峰' : '低谷') }
  }
  const row = catalog.get(model)
  if (!row) return lookup?.(id, at, promptTokens) ?? { model: '未收录模型', price: null }
  return { model, price: row.threshold && promptTokens > row.threshold ? row.long! : row.normal }
}
