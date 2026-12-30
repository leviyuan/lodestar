import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadCatalog, OPENROUTER_PRICES, parsePublicModels, publicPriceLookup } from './openrouter'
import { modelPrice } from './pricing'
import { TokenCollector, summarize } from './report'
import { renderTokenReport } from './html'

const at = Date.UTC(2026, 11, 28, 3, 59) // Monday
const raw = {
  data: [
    { id: 'lab/demo', canonical_slug: 'lab/demo-20260101', description: 'not needed', pricing: {
      prompt: '0.000001', completion: '0.000004', input_cache_read: '0.0000001',
      input_cache_write: '0.00000125', input_cache_write_1h: '0.000002',
      overrides: [
        { min_prompt_tokens: 300, prompt: '0.000003', completion: '0.000012' },
        { min_prompt_tokens: 100, prompt: '0.000002', completion: '0.000008', input_cache_read: '0.0000002' },
        { min_unit_index: 10, prompt: '0.01' },
        { unknown_condition: true, prompt: '0.002' },
      ],
    } },
    { id: 'lab/clock', pricing: { prompt: '0.000002', completion: '0.000005',
      overrides: [{ utc_days: ['monday'], utc_start: 100, utc_end: 400, prompt: '0.000003' },
        { utc_start: 2300, utc_end: 30, prompt: '0.0000005' }] } },
    { id: 'b/shared', pricing: { prompt: '0.00005', completion: '0.00002' } },
    { id: 'c/shared', pricing: { prompt: '0.00004', completion: '0.00003' } },
    { id: 'lab/zero', pricing: { prompt: '0', completion: '0' } },
    { id: 'lab/auto', pricing: { prompt: '-1', completion: '-1' } },
    { id: 'lab/bad', pricing: { prompt: '', completion: null } },
    { id: 'lab/price<script>', pricing: { prompt: '0', completion: '0' } },
    { id: 'z-ai/glm-5.3-flash', pricing: { prompt: '0.000001', completion: '0.000002' } },
  ],
}

test('matches exact model IDs and calculates per-million rates including short/long cache creation and thresholds', () => {
  const models = parsePublicModels(raw)
  expect(models).toHaveLength(6)
  const lookup = publicPriceLookup(models, at)
  expect(lookup('lab/demo', at, 100)?.price).toMatchObject({
    input: 1, read: 0.1, write: 1.25, longWrite: 2, output: 4, source: 'OpenRouter',
  })
  expect(lookup('demo', at, 101)?.price).toMatchObject({ input: 2, read: 0.2, output: 8 })
  expect(lookup('lab/demo-20260101', at, 301)?.price).toMatchObject({ input: 3, output: 12, read: 0.1 })
  expect(lookup('shared', at, 10)).toBeNull()
  expect(lookup('b/shared', at, 10)?.price).toMatchObject({ input: 50, read: 50, write: 50 })
  expect(lookup('lab/zero', at, 10)?.price.output).toBe(0)
  expect(lookup('lab/auto', at, 10)).toBeNull()
  expect(modelPrice('GLM-5.3-Flash', at, 5, lookup).price).toMatchObject({ input: 0.15, source: '原厂' })
  expect(modelPrice('z-ai/glm-5.3-flash', at, 5, lookup).price).toMatchObject({ input: 1, source: 'OpenRouter' })
  expect(modelPrice('other/demo', at, 5, lookup).price).toBeNull()
})

test('matches UTC day and time windows, including windows spanning midnight', () => {
  const lookup = publicPriceLookup(parsePublicModels(raw), at)
  expect(lookup('clock', at, 10)?.price.input).toBe(3)
  expect(lookup('clock', at + 60000, 10)?.price.input).toBe(2)
  expect(lookup('clock', at + 86400000, 10)?.price.input).toBe(2)
  expect(lookup('clock', Date.UTC(2026, 11, 28, 0, 29), 10)?.price.input).toBe(0.5)
  expect(lookup('clock', Date.UTC(2026, 11, 28, 0, 30), 10)?.price.input).toBe(2)
  expect(lookup('clock', Date.UTC(2026, 11, 28, 23, 20), 10)?.price.input).toBe(0.5)
})

test('anonymous fixed URL only, one catalog per day, failed refresh reports previous snapshot, no-cache failure stays unpriced', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-prices-'))
  try {
    const file = join(root, 'prices.json')
    const calls: unknown[] = []
    const first = await loadCatalog(file, at, async (url, init) => {
      calls.push([url, Object.keys(init ?? {})])
      return Response.json(raw)
    })
    expect(calls).toEqual([[OPENROUTER_PRICES, ['signal']]])
    expect(first.status).toEqual({ failed: false, fetched: at, saveFailed: false })
    expect(readFileSync(file, 'utf8')).not.toContain('not needed')
    const offline = async () => { calls.push('fetch'); return new Response('unavailable', { status: 503 }) }
    const today = await loadCatalog(file, at + 86399999, offline)
    expect(calls).toHaveLength(1)
    expect(today.status.failed).toBe(false)
    const previous = await loadCatalog(file, at + 86400000, offline)
    expect(calls).toHaveLength(2)
    expect(previous.status).toMatchObject({ failed: true, fetched: at })
    const c = new TokenCollector(at, undefined, previous)
    c.add('dsh', { model: 'lab/demo', at, input: 50, read: 51, write: 0, longWrite: 0, output: 5, reasoning: null })
    expect(summarize(c.report.rows).usd).toBeCloseTo((100 + 51 * 0.2 + 40) / 1e6, 12)
    expect(renderTokenReport(c.report)).toContain('OpenRouter 更新失败 · 缓存')
    writeFileSync(file, 'broken')
    const missing = await loadCatalog(file, at, offline)
    expect(missing.status.failed).toBe(true)
    expect(missing.lookup('lab/demo', at, 1)).toBeNull()
    await loadCatalog(file, at, async () => Response.json(raw))
    const backup = readdirSync(root).find(f => f.startsWith('prices.json.unreadable-'))
    expect(readFileSync(join(root, backup!), 'utf8')).toBe('broken')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
