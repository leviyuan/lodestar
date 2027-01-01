import { expect, spyOn, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { digest } from './archive'
import { CLAUDE_PREFIX_MIN_BYTES } from './claude-prefix'
import { ClaudeSettlement } from './claude-settlement'
import { scanHistory, scanTpm, type HistoryRoots } from './history'
import { publicPriceLookup, type Catalog } from './openrouter'
import { SessionRecords } from './records'
import { summarize } from './report'
import { runScan } from './scan'
import { TpmMemory } from './tpm-memory'

const now = Date.now() - 30_000
const id = 'private-native'
const model = 'private-model'
const line = (row: object) => JSON.stringify(row) + '\n'
const padding = line({ type: 'user', text: 'private-content 统计\n'.repeat(60_000) })
const event = (key: string, at: number, output: number, extra = {}) => line({
  type: 'assistant', timestamp: at, sessionId: id, apiBlockIndex: 1,
  requestId: key && 'private-request-' + key, uuid: key && 'private-frame-' + key,
  message: { model, id: key, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: output } },
  ...extra,
})
const checkpoint = (output: number) => line({
  type: 'cost-state', sessionId: id, startTime: now - 100_000,
  modelUsage: { [model + '[1m]']: { inputTokens: 2, outputTokens: output } },
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'claude-prefix-'))
  const root = join(dir, 'projects')
  const children = join(root, id, 'subagents')
  mkdirSync(children, { recursive: true })
  const roots: HistoryRoots = { claude: [root], codex: [], dsh: [], agy: [] }
  const main = join(root, id + '.jsonl'), child = join(children, 'agent-private.jsonl')
  const cacheDir = join(dir, 'cache')
  const scope = [{ id: digest('claude:' + id), provider: 'claude' as const, since: 0 }]
  const scan = (at = now) => scanTpm(roots, at, undefined, undefined, [scope], cacheDir)
  const full = (at = now) => scanTpm(roots, at, undefined, undefined, [scope])
  return { roots, dir, main, child, cacheDir, scope, scan, full, close: () => rmSync(dir, { recursive: true, force: true }) }
}

test('a Claude request keeps its start across an append, an interim block and a delayed terminal block', async () => {
  const { main, cacheDir, scan, full, close } = setup()
  try {
    const begin = line({ type: 'api-request', id: 'private-request-timed', timestamp: now - 2500 })
    writeFileSync(main, padding + begin)
    expect((await scan())?.total[0]).toBe(0)
    appendFileSync(main, event('timed', now, 50, {
      message: { id: 'timed', model, stop_reason: null, usage: { input_tokens: 10, output_tokens: 50 } },
    }))
    expect((await scan())?.total[0]).toBe(20)
    appendFileSync(main, event('timed', now + 1500, 120, { apiBlockIndex: 2 }))
    const result = await scan(now + 1500)
    expect(result?.total[0]).toBe(30)
    expect(result?.sessions).toEqual([{ rate: 30, partial: false }])
    expect(result).toEqual(await full(now + 1500))
    for (const file of readdirSync(cacheDir)) {
      expect(readFileSync(join(cacheDir, file), 'utf8')).not.toContain('private-request-timed')
    }
  } finally { close() }
})

test('busy Claude sessions retain the complete prefix at the first future event, then replace estimates across that boundary', async () => {
  const { main, child, cacheDir, scan, full, scope, roots, close } = setup()
  const parsed = spyOn(SessionRecords.prototype, 'line')
  try {
    expect(Buffer.byteLength(padding)).toBeGreaterThan(CLAUDE_PREFIX_MIN_BYTES)
    const interim = event('live', now - 200, 0, {
      message: { id: 'live', model, stop_reason: null, usage: { input_tokens: 2, output_tokens: 1 } },
    })
    writeFileSync(main, padding + interim + event('live', now + 50, 20) + event('late', now - 150, 30))
    writeFileSync(child, padding + event('child', now - 100, 40))
    const first = await scan()
    expect(first).toEqual(await full())
    expect(first?.total[0]).toBe(71)
    expect(readdirSync(cacheDir)).toHaveLength(2)
    for (const name of readdirSync(cacheDir)) {
      const file = join(cacheDir, name)
      const content = readFileSync(file, 'utf8')
      expect(content).not.toMatch(/private-|private-content|\.jsonl|统计|agent-private/)
      expect(JSON.parse(content).kind).toBe('claude-prefix-v2')
      if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    }
    parsed.mockClear()
    expect(await scan(now + 10)).toEqual({ ...first!, asOf: now + 10 })
    // Only the future record and the out-of-order record beyond it, no large parent or child prefix.
    expect(parsed).toHaveBeenCalledTimes(2)
    appendFileSync(main, event('new', now + 60, 10))
    parsed.mockClear()
    const next = await scan(now + 100)
    expect(parsed).toHaveBeenCalledTimes(3)
    expect(next).toEqual(await full(now + 100))
    expect(next?.total[0]).toBe(100)
    expect(next?.sessions).toEqual([{ rate: 100, partial: false }])
    // A report can reuse the same records. A group's takeover time still filters the prefix.
    const report = await scanHistory(roots, now + 100, undefined, undefined, cacheDir)
    expect(summarize(report.rows)).toMatchObject({ fresh: 104, tokens: { input: 4, output: 100 } })
    const read = await runScan({ kind: 'tpm', roots, asOf: now + 100, cacheDir, scope: [{ ...scope[0], since: now }] })
    expect(read?.total[0]).toBe(30)
    expect(await scan(now - 50)).toEqual(await full(now - 50))
  } finally { parsed.mockRestore(); close() }
})

test('resuming a prefix rechecks Claude settlement, late children, unkeyed events, public prices and equal terminal block times', async () => {
  const { main, child, roots, cacheDir, dir, scan, full, close } = setup()
  try {
    const first = event('one', now - 45_000, 20)
    writeFileSync(main, padding + first + checkpoint(70))
    expect((await scan())?.total[0]).toBe(70)
    writeFileSync(child, event('child', now - 46_000, 50))
    const corrected = await scan()
    expect(corrected).toEqual(await full())
    expect(corrected?.claudeBalance).toBeUndefined()
    // Only the child file grew. The main file must keep enough metadata to settle again.
    appendFileSync(child, event('', now - 5_000, 6))
    appendFileSync(main, event('one', now - 5000, 20, { apiBlockIndex: 2 })
      + event('', now - 1000, 4) + checkpoint(70))
    const resumed = await scan()
    expect(resumed).toEqual(await full())
    appendFileSync(main, event('two', now - 500, 18))
    expect(await scan()).toEqual(await full())
    const priceFile = join(dir, 'catalog.json')
    writeFileSync(priceFile, line({ version: 1, fetched: now,
      models: [{ id: 'synthetic/' + model, pricing: { prompt: '0.01', completion: '0.02' } }] }))
    const input = { kind: 'tpm' as const, roots, asOf: now, priceFile }
    const quoted = await runScan({ ...input, cacheDir })
    expect(quoted).toEqual(await runScan(input))
    expect(quoted!.models[0].model).toBe('synthetic/' + model)
    rmSync(child)
    expect(await scan()).toEqual(await full())
  } finally { close() }
})

test('truncation, replacement, in-place edits, a torn final line and a damaged prefix do not publish stale data', async () => {
  const { main, cacheDir, scan, full, close } = setup()
  try {
    const original = event('one', now, 20)
    const second = event('two', now, 30)
    writeFileSync(main, original + padding + second.trimEnd())
    expect((await scan())?.total[0]).toBe(50)
    appendFileSync(main, '\n' + event('three', now, 40))
    expect((await scan())?.total[0]).toBe(90)
    writeFileSync(main, original + padding)
    expect((await scan())?.total[0]).toBe(20)
    writeFileSync(main, event('one', now, 80) + padding + second)
    expect((await scan())?.total[0]).toBe(110)
    writeFileSync(main + '.new', event('one', now, 50) + padding + second)
    renameSync(main + '.new', main)
    expect((await scan())?.total[0]).toBe(80)
    const prefix = readdirSync(cacheDir).find(n => JSON.parse(readFileSync(join(cacheDir, n), 'utf8')).kind)!
    writeFileSync(join(cacheDir, prefix), 'bad-json')
    appendFileSync(main, event('four', now, 18))
    expect(await scan()).toEqual(await full())
    expect(readdirSync(cacheDir).some(n => n.startsWith(prefix + '.unreadable-'))).toBe(true)
    appendFileSync(main, '{"type":"assistant","usage":')
    expect((await scan())?.partial).toBe(true)
    appendFileSync(main, 'null}\n' + event('five', now, 30))
    expect(await scan()).toEqual(await full())
    expect((await scan())?.partial).toBe(false)
  } finally { close() }
})

test('a file that grows after opening can be resumed without counting newly appended records early', async () => {
  const { main, scan, full, close } = setup()
  const original = SessionRecords.prototype.line
  const observed = spyOn(SessionRecords.prototype, 'line')
  try {
    writeFileSync(main, padding + event('first', now, 12))
    let appended = false
    observed.mockImplementation(function (this: SessionRecords, bytes, offset) {
      if (!appended) {
        appended = true
        appendFileSync(main, event('later', now, 19))
      }
      original.call(this, bytes, offset)
    })
    expect((await scan())?.total[0]).toBe(12)
    observed.mockClear()
    const second = await scan()
    expect(second?.total[0]).toBe(31)
    expect(observed).toHaveBeenCalledTimes(1)
    expect(second).toEqual(await full())
  } finally { observed.mockRestore(); close() }
})

test('a missing settlement model stays unknown after replay and cannot cause an extra balance', async () => {
  const { main, scan, full, close } = setup()
  try {
    writeFileSync(main, padding + event('unknown', now - 1000, 20, {
      message: { model: ' ', id: 'unknown', usage: { input_tokens: 19, output_tokens: 1 } },
    }))
    expect((await scan())?.total[0]).toBe(1)
    appendFileSync(main, checkpoint(70))
    const actual = await scan()
    expect(actual).toEqual(await full())
    expect(actual?.partial).toBe(true)
    expect(actual?.total[0]).toBe(1)
  } finally { close() }
})

test('unchanged groups skip file and settlement parsing but reapply the clock, catalog and session start', async () => {
  const { main, child, roots, cacheDir, scope, close } = setup()
  const memory = new TpmMemory()
  const read = (at: number, prices?: Catalog, since = 0) =>
    scanTpm(roots, at, prices, undefined, [[{ ...scope[0], since }]], cacheDir, undefined, memory)
  const resume = spyOn(SessionRecords.prototype, 'resumeClaude')
  const balance = spyOn(ClaudeSettlement.prototype, 'checkpoint')
  try {
    const at = now - 599_999
    const state = line({ type: 'cost-state', sessionId: id, startTime: at - 1200,
      modelUsage: { ['claude:' + model + '[1m]']: { inputTokens: 2, outputTokens: 70 } } })
    writeFileSync(main, padding + event('one', at, 20) + state)
    expect((await read(now))?.total[0]).toBe(70)
    expect(balance).toHaveBeenCalledTimes(1)
    const lookup = publicPriceLookup([{ id: 'lab/' + model, pricing: { prompt: 0.1, completion: 0.2 } }], now)
    const catalog = { status: { failed: false, saveFailed: false }, lookup, byKey: lookup.byKey }
    const later = await read(now + 1, catalog)
    expect(later?.total).toEqual([0, 70, 70, 70])
    expect(later?.models[0].model).toBe('lab/' + model)
    expect(later?.sessions).toEqual([{ rate: 0, partial: false }])
    expect(resume).toHaveBeenCalledTimes(1)
    expect(balance).toHaveBeenCalledTimes(1)
    writeFileSync(child, padding + event('second', at - 5, 50))
    const changed = await read(now + 2, catalog)
    expect(changed?.claudeBalance).toBeUndefined()
    expect(resume).toHaveBeenCalledTimes(3)
    expect(balance).toHaveBeenCalledTimes(1)
    expect(changed).toEqual(await scanTpm(roots, now + 2, catalog, undefined, [scope]))
    appendFileSync(main, event('recent', now, 88))
    expect((await read(now + 3))?.sessions?.[0]?.rate).toBe(88)
    expect((await read(now + 4, undefined, now + 1))?.sessions?.[0]?.rate).toBe(0)
    // 不允许在驻留索引中保存原生名字、私有型号、文件路径、消息或正文。
    const data = JSON.stringify(memory, (_, value) => value instanceof Map ? Array.from(value) : value)
    expect(data).not.toMatch(/private-|private-content|统计|\.jsonl|agent-private/)
    expect(readdirSync(cacheDir)).toHaveLength(2)
  } finally { resume.mockRestore(); balance.mockRestore(); close() }
})

test('indexed settlement preserves missing and extra usage across out-of-order appends and duplicate receipts', async () => {
  const { main, child, roots, cacheDir, scope, full, close } = setup()
  const memory = new TpmMemory()
  const compare = async (at: number) => {
    const expected = await full(at)
    for (let n = 0; n < 2; n++) {
      const result = await scanTpm(roots, at, undefined, undefined, [scope], cacheDir, undefined, memory)
      expect(result).toEqual(expected)
    }
  }
  try {
    writeFileSync(main, padding + event('x', now - 5000, 13) + checkpoint(70) + checkpoint(70)
      + event('y', now + 4000, 50) + checkpoint(110))
    await compare(now)
    await compare(now + 5000)
    writeFileSync(child, event('z', now - 6000, 57))
    await compare(now + 6000)
    appendFileSync(main, event('x', now, 13, { apiBlockIndex: 8 }) + checkpoint(180))
    await compare(now + 7000)
    await compare(now - 1000)
    rmSync(child)
    await compare(now + 8000)
  } finally { close() }
})
