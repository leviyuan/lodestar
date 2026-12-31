import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runScan, sharedTpmScan, type TpmInput } from './scan'
import { TpmCounter, TPM_HISTORY_MS, tpmWithin, type TpmSnapshot } from './tpm'

const minute = 60_000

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
  const result = new TpmCounter(input.asOf).snapshot()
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

test('rolling TPM uses the whole window, excludes the left boundary and counts the right endpoint once', () => {
  const now = Date.UTC(2026, 10, 1, 6, 2, 37, 123)
  const tpm = new TpmCounter(now)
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
  expect(snapshot.total).toEqual([15, 210 / 60, 390 / 1440, 10471 / 10080])
  expect(snapshot.models).toEqual([
    { model: 'a', rates: [15, 2.5, 150 / 1440, 150 / 10080] },
    { model: 'b', rates: [0, 1, 240 / 1440, 240 / 10080] },
    { model: 'c', rates: [0, 0, 0, 1] },
    { model: 'd', rates: [0, 0, 0, 1 / 10080] },
  ])
  expect(tpm.snapshot()).toEqual(snapshot)
})

test('the read-only TPM worker merges providers, uses a pre-window Codex baseline and settles Claude across files', async () => {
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
      asOf, partial: false, total: [5, 70 / 60, 100 / 1440, 100 / 10080],
      models: [
        { model: 'gpt-5.4', rates: [5, 50 / 60, 50 / 1440, 50 / 10080] },
        { model: '未收录模型 1', rates: [0, 20 / 60, 20 / 1440, 20 / 10080] },
        { model: 'claude-opus-5-5', rates: [0, 0, 30 / 1440, 30 / 10080] },
      ],
    })
    expect(readdirSync(dir)).toEqual(files)
    writeFileSync(join(dir, 'invalid.jsonl'), '{"type":"assistant","usage":')
    expect(await scan()).toEqual({ ...result!, partial: true })
  } finally { rmSync(dir, { recursive: true, force: true }) }
  expect(await scan()).toBeNull()
})

test('a cached public catalog adds names without splitting direct calls and is never refreshed by the TPM worker', async () => {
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
      .toEqual({ 'gpt-5.4': 8, 'vendor/public-name': 4, '未收录模型 1': 8, '未收录模型 2': 4 })
    expect(JSON.stringify(result)).not.toMatch(/private/i)
    expect(readFileSync(priceFile, 'utf8')).toBe(original)
    expect(readdirSync(dir).sort()).toEqual(['cache.json', 'data.jsonl'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
