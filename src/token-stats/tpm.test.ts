import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runScan, sharedTpmScan, type TpmInput } from './scan'
import { TpsCounter, TPM_HISTORY_MS, tpmWithin, type TpmSnapshot } from './tpm'

const minute = 60_000

test('output uses fractional seconds, merges overlapping intervals and excludes input-only and idle time', () => {
  const now = Date.now()
  const c = new TpsCounter(now)
  c.add(now, 'b', 25, 'claude', now - 250)
  expect(c.snapshot().total).toEqual([100, 100, 100, 100])
  // Three tasks share the last 2.5 s, then add a separate 0.5 s of work, in arbitrary order.
  c.add(now - minute - 500, 'a', 20, 'codex', now - minute - 1000)
  c.add(now - 100, 'a', 69, 'codex', now - 2500)
  c.add(now - 150, 'b', 6, 'claude', now - 800)
  c.add(now - 2500, 'input-only', 0, 'dsh', now - 60_000)
  expect(c.snapshot().total).toEqual([40, 40, 40, 40])
  expect(c.snapshot().models.map(m => [m.model, m.rates[0]])).toEqual([['a', 89 / 3], ['b', 31 / 3]])
  expect(c.providerRates('codex')[0]).toBe(89 / 3)
  expect(c.providerRates('claude')[0]).toBe(31 / 3)
  expect(c.providerRates('dsh')[0]).toBe(0)
})

test('clip output and active time together at a rolling boundary or a new group binding', () => {
  const now = Date.now(), edge = now - 10 * minute
  const c = new TpsCounter(now)
  c.add(edge + 250, 'old', 400, 'codex', edge - 3750)
  c.add(edge, 'expired', 150, 'claude', edge - 3000)
  c.add(now, 'new', 60, 'dsh', now - 750)
  const result = c.snapshot()
  expect(result.total[0]).toBe(85) // (400 × 0.25 / 4 + 60) / (0.25 + 0.75)
  expect(result.total[1]).toBe(610 / 4.75)
  expect(c.providerRates('codex')[0]).toBe(25)
  expect(c.providerRates('claude')[0]).toBe(0)
  const group = new TpsCounter(now)
  group.add(now, 'one', 90, 'codex', now - 1500, false, now - 500)
  group.add(now, 'two', 10, 'claude', now - 500)
  expect(group.snapshot().total[0]).toBe(80)
})

test('a slow scan is shared, returned on the next refresh once, and never reused for a different scope', async () => {
  const input: TpmInput = { kind: 'tpm', asOf: Date.now(), scope: [{ id: 'a', provider: 'claude', since: 0 }] }
  let runs = 0
  let finish!: (value: TpmSnapshot) => void
  const scan = sharedTpmScan(1, () => {
    runs++
    return new Promise(resolve => { finish = resolve })
  })
  const first = scan(input)
  expect(scan({ ...input, asOf: input.asOf + 1 })).toBe(first)
  expect(runs).toBe(1)
  const error = await tpmWithin(() => first, 5).then(() => null, (err: Error) => err)
  expect(error?.message).toContain('timeout')
  const result = new TpsCounter(input.asOf).snapshot()
  finish(result)
  expect(await first).toEqual(result)
  expect(await scan(input)).toEqual(result)
  expect(runs).toBe(1)
  const second = scan(input)
  expect(runs).toBe(2)
  await tpmWithin(() => second, 5).catch(() => {})
  finish(result)
  await second
  const changed = scan({ ...input, scope: [] })
  expect(runs).toBe(3)
  finish({ ...result, partial: true })
  expect((await changed)?.partial).toBe(true)
})

test('rolling tps excludes idle seconds and keeps the left boundary open and the right endpoint closed', () => {
  const now = Date.UTC(2026, 10, 1, 6, 2, 37, 123)
  const tpm = new TpsCounter(now)
  expect(tpm.snapshot()).toEqual({ asOf: now, total: [0, 0, 0, 0], models: [], partial: false })
  tpm.add(now + 1, 'future', 99)
  tpm.add(now - TPM_HISTORY_MS, 'expired', 99)
  tpm.add(now, 'a', 100)
  tpm.add(now - 10 * minute + 1, 'a', 50)
  tpm.add(now - 10 * minute, 'b', 60)
  tpm.add(now - 60 * minute, 'b', 180)
  tpm.add(now - 1440 * minute, 'c', 10080)
  tpm.add(now - TPM_HISTORY_MS + 1, 'd', 1)
  const snapshot = tpm.snapshot()
  expect(snapshot.total).toEqual([150 / 2, 210 / 3, 390 / 4, 10471 / 6])
  expect(snapshot.models).toEqual([
    { model: 'a', rates: [150 / 2, 150 / 3, 150 / 4, 150 / 6] },
    { model: 'b', rates: [0, 60 / 3, 240 / 4, 240 / 6] },
    { model: 'c', rates: [0, 0, 0, 10080 / 6] },
    { model: 'd', rates: [0, 0, 0, 1 / 6] },
  ])
  for (const [i, total] of snapshot.total.entries()) {
    expect(snapshot.models.reduce((sum, row) => sum + row.rates[i], 0)).toBeCloseTo(total, 10)
  }
  expect(tpm.snapshot()).toEqual(snapshot)
})

test('disjoint main and child activity shares the same denominator across models and backends', () => {
  const now = Date.now()
  const tpm = new TpsCounter(now)
  for (let i = 0; i < 5; i++) {
    tpm.add(now - i * minute, 'main', 1000, 'codex')
    tpm.add(now - (5 + i) * minute, 'child', 600, 'claude')
  }
  expect(tpm.snapshot().total).toEqual([800, 800, 800, 800])
  expect(tpm.snapshot().models).toEqual([
    { model: 'main', rates: [500, 500, 500, 500] },
    { model: 'child', rates: [300, 300, 300, 300] },
  ])
  expect(tpm.providerRates('codex')).toEqual([500, 500, 500, 500])
  expect(tpm.providerRates('claude')).toEqual([300, 300, 300, 300])
  // A second agent on the same minute contributes tokens, never another minute.
  tpm.add(now, 'child', 400, 'claude')
  expect(tpm.snapshot().total[0]).toBe(840)
  expect(tpm.snapshot().models[1].rates[0]).toBe(340)
})

test('records without a start share active seconds, including concurrent usage, excluding idle seconds', () => {
  const now = Date.UTC(2026, 10, 1, 6, 2, 37, 123)
  const tpm = new TpsCounter(now)
  // The last second crosses a wall-clock second. Count all three calls but only one second.
  tpm.add(now - 8 * minute, 'a', 4000)
  tpm.add(now - 999, 'a', 1000)
  tpm.add(now, 'b', 3000)
  tpm.add(now - 1, 'a', 2000)
  for (const invalid of [0, -1, NaN, 0.5]) tpm.add(now - 3 * minute, 'a', invalid)
  expect(tpm.snapshot()).toEqual({
    asOf: now, partial: false, total: [5000, 5000, 5000, 5000],
    models: [
      { model: 'a', rates: [3500, 3500, 3500, 3500] },
      { model: 'b', rates: [1500, 1500, 1500, 1500] },
    ],
  })
  // Exactly a second ago starts a distinct interval. A snapshot must not mutate the raw counts.
  tpm.add(now - 1000, 'b', 6000)
  const snapshot = tpm.snapshot()
  expect(snapshot.total[0]).toBe(16000 / 3)
  expect(snapshot.models.map(row => [row.model, row.rates[0]])).toEqual([['b', 9000 / 3], ['a', 7000 / 3]])
})

test('ranking uses each model’s contribution, even when one call is larger than any other call', () => {
  const now = Date.now()
  const tpm = new TpsCounter(now)
  tpm.add(now, 'burst', 900, 'claude')
  const before = tpm.snapshot()
  for (const age of [0, 3, 8]) tpm.add(now - age * minute, 'steady', 400, 'codex')
  const snapshot = tpm.snapshot()
  expect(before.models[0].rates[0]).toBe(900)
  expect(snapshot.models.map(row => [row.model, row.rates[0]])).toEqual([['steady', 400], ['burst', 300]])
  expect(snapshot.total[0]).toBe(700)
  expect(tpm.providerRates('claude')[0] + tpm.providerRates('codex')[0]).toBe(snapshot.total[0])
})

test('a continuously active window retains its original average, including all seven days', () => {
  const now = Date.now()
  const tpm = new TpsCounter(now)
  for (let age = 0; age < TPM_HISTORY_MS; age += minute) tpm.add(now - age, 'busy', 123 * 60, 'codex', now - age - minute)
  const snapshot = tpm.snapshot()
  expect(snapshot.total).toEqual([123, 123, 123, 123])
  expect(snapshot.models[0].rates).toEqual(snapshot.total)
})

test('the read-only tps worker merges providers, uses a pre-window Codex baseline and settles Claude across files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-tpm-'))
  const asOf = Date.now()
  const write = (name: string, rows: object[]) => writeFileSync(join(dir, name), rows.map(x => JSON.stringify(x)).join('\n'))
  const roots = { claude: [dir], codex: [dir], dsh: [], agy: [] }
  const priceFile = join(dir, 'missing-prices.json')
  const scan = () => runScan({ kind: 'tpm', asOf, roots, priceFile })
  const codex = (age: number, input: number, output: number) => ({
    type: 'event_msg', timestamp: asOf - age,
    payload: { type: 'token_count', info: { model: 'gpt-5.4', total_token_usage: {
      input_tokens: input, cached_input_tokens: 65, output_tokens: output,
    } } },
  })
  const claude = (age: number, id: string, model: string, done: boolean, output: number) => ({
    type: 'assistant', timestamp: asOf - age, requestId: 'private-request-' + id,
    message: { model, id, stop_reason: done ? 'end_turn' : null, usage: {
      input_tokens: 4, cache_read_input_tokens: 8, cache_creation_input_tokens: 3, output_tokens: output,
    } },
  })
  try {
    expect((await scan())?.total).toEqual([0, 0, 0, 0])
    write('codex.jsonl', [codex(TPM_HISTORY_MS + 1, 100, 30), codex(0, 120, 40), codex(0, 120, 40)])
    write('claude.jsonl', [
      claude(11 * minute, 'one', 'gpt-5.4', false, 200),
      claude(85 * minute, 'two', 'claude-opus-5-5', false, 15),
      claude(12 * minute, 'three', 'private-model', true, 5),
    ])
    write('settled.jsonl', [claude(5 * minute, 'one', 'gpt-5.4', true, 5)])
    const files = readdirSync(dir)
    const result = await scan()
    expect(result).toEqual({
      asOf, partial: false, total: [15 / 2, 20 / 3, 35 / 4, 35 / 4],
      providers: [
        { provider: 'codex', rates: [10 / 2, 10 / 3, 10 / 4, 10 / 4], partial: false },
        // The settled GPT call and the unpriced call both ran through Claude Code.
        // The open Claude block contributes exactly once to the longer windows.
        { provider: 'claude', rates: [5 / 2, 10 / 3, 25 / 4, 25 / 4], partial: false },
        { provider: 'dsh', rates: null, partial: false },
        { provider: 'agy', rates: null, partial: false },
      ],
      models: [
        { model: 'gpt-5.4', rates: [15 / 2, 15 / 3, 15 / 4, 15 / 4] },
        { model: '未收录模型 1', rates: [0, 5 / 3, 5 / 4, 5 / 4] },
        { model: 'claude-opus-5-5', rates: [0, 0, 15 / 4, 15 / 4] },
      ],
    })
    expect(readdirSync(dir)).toEqual(files)
    writeFileSync(join(dir, 'invalid.jsonl'), '{"type":"assistant","usage":')
    expect(await scan()).toEqual({ ...result!, partial: true,
      providers: result!.providers!.map(row => ({ ...row, partial: row.provider === 'claude' })),
    })
  } finally { rmSync(dir, { recursive: true, force: true }) }
  expect(await scan()).toBeNull()
})

test('a cached public catalog adds names without splitting direct calls and is never refreshed by the tps worker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-tpm-prices-'))
  const asOf = Date.now()
  const priceFile = join(dir, 'cache.json')
  const models = ['openai/gpt-5.4', 'vendor/public-name']
  const original = JSON.stringify({
    version: 1, fetched: asOf - TPM_HISTORY_MS,
    models: models.map(id => ({ id, pricing: { prompt: '0.000001', completion: '0.000002' } })),
  })
  try {
    writeFileSync(priceFile, original)
    const data = [...models, 'gpt-5.4', 'private-x', 'Private-X[1m]', 'private-y'].map((model, index) => JSON.stringify({
      type: 'assistant', timestamp: asOf - 500, message: {
        id: 'message-' + index, model, usage: { input_tokens: 30, output_tokens: 10 },
      },
    })).join('\n')
    writeFileSync(join(dir, 'data.jsonl'), data)
    const roots = { claude: [dir], codex: [], agy: [], dsh: [] }
    const result = await runScan({ kind: 'tpm', asOf, roots, priceFile })
    expect(Object.fromEntries(result!.models.map(row => [row.model, row.rates[0]])))
      .toEqual({ 'gpt-5.4': 20, 'vendor/public-name': 10, '未收录模型 1': 20, '未收录模型 2': 10 })
    expect(JSON.stringify(result)).not.toMatch(/private/i)
    expect(readFileSync(priceFile, 'utf8')).toBe(original)
    expect(readdirSync(dir).sort()).toEqual(['cache.json', 'data.jsonl'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
