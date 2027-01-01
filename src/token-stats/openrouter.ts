import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { localDayKey } from '../log'
import { networkFetch } from '../network'
import { keepUnreadableState, writeJsonStateAtomic } from '../state-store'
import { modelKey } from './archive'
import type { Price, PriceLookup } from './pricing'

export const OPENROUTER_PRICES = 'https://openrouter.ai/api/v1/models'
const VALID_MS = 24 * 60 * 60 * 1000
const slug = z.string().max(128).regex(/^[a-z0-9~._-]+\/[a-z0-9._:+-]+$/i)
const unit = z.union([z.number(), z.string().regex(/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i)])
  .refine(v => Number.isFinite(+v) && +v >= 0 && +v <= 1)
const rates = z.object({
  prompt: unit, completion: unit, input_cache_read: unit.optional(),
  input_cache_write: unit.optional(), input_cache_write_1h: unit.optional(),
})
const condition = rates.partial().extend({
  min_prompt_tokens: z.number().int().nonnegative().optional(),
  utc_days: z.array(z.string()).optional(),
  utc_start: z.number().int().nonnegative().optional(), utc_end: z.number().int().nonnegative().optional(),
}).strict()
const modelSchema = z.object({
  id: slug, canonical_slug: slug.nullish(),
  pricing: rates.extend({ overrides: z.array(condition).optional() }),
})
const cacheSchema = z.object({ version: z.literal(1), fetched: z.number().int().positive(), models: z.array(modelSchema).nonempty() })
type PublicModel = z.infer<typeof modelSchema>
type Snapshot = z.infer<typeof cacheSchema>
type Rule = z.infer<typeof condition>

export interface CatalogStatus {
  fetched?: number
  failed: boolean
  saveFailed: boolean
}
export interface Catalog {
  status: CatalogStatus
  lookup: PriceLookup
  byKey?: PriceLookup
}

/** 只保留公开标价字段。负值表示路由器没有固定价格，不能把它或缺失的价格当作零。 */
export function parsePublicModels(response: unknown): PublicModel[] {
  const data = (response as { data?: unknown })?.data
  if (!Array.isArray(data)) throw new Error('价格目录格式无效')
  const result: PublicModel[] = []
  for (const item of data) {
    const raw = item?.pricing
    if (!raw) continue
    // 未识别的条件（如分段计价 min_unit_index）不能去掉条件后整条套用。
    const overrides = Array.isArray(raw.overrides) ? raw.overrides.flatMap((row: any) => {
      if (!row || typeof row !== 'object') return []
      const { image, audio, input_audio_cache, web_search, internal_reasoning, ...rest } = row
      const checked = condition.safeParse(rest)
      return checked.success ? [checked.data] : []
    }) : undefined
    const model = modelSchema.safeParse({ id: item.id, canonical_slug: item.canonical_slug, pricing: { ...raw, overrides } })
    if (model.success) result.push(model.data)
  }
  if (!result.length) throw new Error('价格目录中没有有效单价')
  return result
}

function applies(rule: Rule, date: Date, tokens: number): boolean {
  if (rule.min_prompt_tokens != null && tokens <= rule.min_prompt_tokens) return false
  const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
  if (rule.utc_days && !rule.utc_days.includes(days[date.getUTCDay()])) return false
  const { utc_start: from, utc_end: to } = rule
  if (from == null && to == null) return true
  if (from == null || to == null) return false
  const time = date.getUTCHours() * 100 + date.getUTCMinutes()
  return from <= to ? time >= from && time < to : time >= from || time < to
}

function requestRate(model: PublicModel, at: number, prompt: number, date: string): Price {
  const base = model.pricing
  const price = { ...base }
  let tier: Rule | undefined
  let timed = false
  for (const rule of base.overrides ?? []) {
    if (!applies(rule, new Date(at), prompt)) continue
    if (rule.min_prompt_tokens != null) {
      if (!tier || rule.min_prompt_tokens > tier.min_prompt_tokens!) tier = rule
    } else {
      Object.assign(price, rule)
      timed = true
    }
  }
  if (tier) Object.assign(price, tier)
  // 目录以美元/个计，报告用美元/百万个。没有单列缓存费率时按普通输入价估算。
  const perMillion = (n: number | string) => Number((+n * 1e6).toPrecision(12))
  const input = perMillion(price.prompt)
  const write = perMillion(price.input_cache_write ?? price.prompt)
  return {
    source: 'OpenRouter', date,
    input, read: perMillion(price.input_cache_read ?? price.prompt), write,
    longWrite: price.input_cache_write_1h != null ? perMillion(price.input_cache_write_1h)
      : model.id.startsWith('openai/') && price.input_cache_write != null ? input * 2.5 : write,
    output: perMillion(price.completion),
    tier: tier ? `>${tier.min_prompt_tokens}` : timed ? '分时' : '',
  }
}

/** 精确 ID 优先，省略厂商前缀时仅匹配无歧义的短名，绝不把不同厂商的同名模型混合。 */
export function publicPriceLookup(models: PublicModel[], fetched: number): PriceLookup & { byKey: PriceLookup } {
  const byId = new Map<string, PublicModel>()
  const aliases = new Map<string, PublicModel | null>()
  const date = localDayKey(new Date(fetched))
  for (const model of models) {
    const id = model.id.toLowerCase()
    byId.set(id, model)
    if (id.includes(':') || id.startsWith('~')) continue
    for (const name of [id, model.canonical_slug?.toLowerCase()]) {
      if (!name) continue
      for (const key of [name, name.split('/')[1]]) {
        aliases.set(key, aliases.has(key) && aliases.get(key)?.id !== model.id ? null : model)
      }
    }
  }
  const lookup: PriceLookup = (raw, at, prompt) => {
    const m = byId.get(raw) ?? aliases.get(raw)
    return m ? { model: m.id.toLowerCase(), price: requestRate(m, at, prompt, date) } : null
  }
  let keys: Map<string, string> | undefined
  const byKey: PriceLookup = (key, at, prompt) => {
    if (!keys) {
      keys = new Map()
      for (const id of [...byId.keys(), ...aliases.keys()]) keys.set(modelKey(id), id)
    }
    const id = keys.get(key)
    return id ? lookup(id, at, prompt) : null
  }
  return Object.assign(lookup, { byKey })
}

function readCache(path: string): Snapshot | undefined {
  try {
    const parsed = cacheSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
    if (!parsed.success) throw new Error('价格缓存格式无效')
    return parsed.data
  } catch (error: any) {
    if (error?.code !== 'ENOENT') keepUnreadableState(path, error)
  }
}

/** 面板只认已缓存的公开模型名，不因刷新面板联网查价或写盘。 */
export function cachedCatalog(path: string): Catalog | undefined {
  const cache = readCache(path)
  if (!cache) return
  const lookup = publicPriceLookup(cache.models, cache.fetched)
  return {
    status: { fetched: cache.fetched, failed: false, saveFailed: false },
    lookup, byKey: lookup.byKey,
  }
}

export async function loadCatalog(path: string, now: number, fetchPrices = networkFetch): Promise<Catalog> {
  let cache = readCache(path)
  const status: CatalogStatus = { failed: false, saveFailed: false }
  if (!cache || now < cache.fetched || now - cache.fetched >= VALID_MS) {
    try {
      // 固定的公开目录 GET，不传凭据或任何来自本机历史的字段。
      const res = await fetchPrices(OPENROUTER_PRICES, { signal: AbortSignal.timeout(6_000) })
      if (!res.ok) throw new Error('价格目录读取失败')
      cache = { version: 1, fetched: now, models: parsePublicModels(await res.json()) }
      try { writeJsonStateAtomic(path, cache) } catch { status.saveFailed = true }
    } catch { status.failed = true }
  }
  status.fetched = cache?.fetched
  if (!cache) return { status, lookup: () => null }
  const lookup = publicPriceLookup(cache.models, cache.fetched)
  return { status, lookup, byKey: lookup.byKey }
}
