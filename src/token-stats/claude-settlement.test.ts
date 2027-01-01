import { expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tokenStatsClaudeBalancesPath } from '../paths'
import { takeUnreadableStateNotices } from '../state-store'
import { digest, fileStamp } from './archive'
import { chartView, initialFilters } from './chart-model'
import { renderPage } from './chart-view'
import { scanHistory, scanTpm, type HistoryRoots } from './history'
import { chartData } from './html'
import { summarize } from './report'

const minute = 60_000
const sid = 'synthetic-conversation'
const model = 'claude-opus-5-6'
const other = 'claude-haiku-5-5'
const line = (row: object) => JSON.stringify(row) + '\n'
const response = (id: string, at: number, block: number, name = model, input = 30) => line({
  type: 'assistant', sessionId: sid, apiBlockIndex: block, uuid: 'private-block-' + id + block,
  timestamp: new Date(at).toISOString(), requestRef: 'private-request-' + id,
  message: { id, model: name, stop_reason: 'end_turn', usage: {
    input_tokens: input, cache_read_input_tokens: 500, cache_creation_input_tokens: 20,
    cache_creation: { ephemeral_5m_input_tokens: 12, ephemeral_1h_input_tokens: 8 },
    output_tokens: 10, output_tokens_details: { thinking_tokens: 7 },
  } },
})
const charge = (input: number, calls = 1) => ({
  inputTokens: input, outputTokens: 10 * calls, thinkingTokens: 7 * calls, cacheReadInputTokens: 500 * calls,
  cacheCreationInputTokens: 20 * calls, cacheCreationEphemeral1hInputTokens: 8 * calls,
})
const balance = (startTime: number, usage: object, overrides = {}) =>
  line({ type: 'cost-state', sessionId: sid, startTime, totalDuration: 1000, modelUsage: usage, ...overrides })

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'claude-settlement-'))
  const project = join(dir, 'private-project')
  mkdirSync(project)
  const roots: HistoryRoots = { claude: [project], dsh: [], codex: [], agy: [] }
  const main = join(project, sid + '.jsonl')
  const children = join(project, sid, 'subagents')
  const archive = join(dir, 'archive')
  const cache = join(dir, 'cache')
  const scope = [{ provider: 'claude' as const, id: digest('claude:' + sid), since: 0 }]
  return { dir, roots, main, children, archive, cache, scope, close: () => rmSync(dir, { recursive: true, force: true }) }
}

test('equal terminal blocks settle at the last block, without duplicating input, reasoning or TTL details', async () => {
  const { roots, main, scope, cache, close } = fixture()
  const now = Date.now(), at = now - 10 * minute + 1
  try {
    // The same message may have been copied in reverse block order.
    const bill = balance(at - 20_000, { [model + '[1m]']: charge(35) })
    writeFileSync(main, response('one', at, 1) + response('one', at - 7000, 0) + bill + bill)
    const first = await scanTpm(roots, now, undefined, scope, undefined, cache)
    expect(first).toMatchObject({ total: [10, 10, 10, 10], partial: false })
    expect(first?.claudeBalance).toBeUndefined() // Input-only adjustment
    expect((await scanTpm(roots, now + 1, undefined, scope, undefined, cache))?.total).toEqual([0, 10, 10, 10])
    const device = await scanTpm(roots, now, undefined, undefined, [scope, [{ ...scope[0], since: at - 500 }]], cache)
    expect(device?.sessions).toEqual([{ rate: 10, partial: false }, { rate: 10, partial: false }])
    const report = await scanHistory(roots, now, undefined, undefined, cache)
    expect(summarize(report.rows)).toMatchObject({
      total: 565, fresh: 65, tokens: { input: 35, read: 500, write: 20, output: 10 }, reasoning: 7, requests: 1,
    })
  } finally { close() }
})

test('a resumed cumulative snapshot adds only the next difference, at the response time, excluding future blocks', async () => {
  const { roots, main, scope, cache, close } = fixture()
  const now = Date.now(), early = now - 40 * minute
  try {
    const first = balance(early - 100, { [model]: { ...charge(37), outputTokens: 17 } })
    const second = balance(early - 100, { [model]: { ...charge(72, 2), outputTokens: 32 } })
    writeFileSync(main, response('a', early, 0) + first + first + response('b', now, 0) + second)
    const earlyScan = await scanTpm(roots, now - 1, undefined, undefined, undefined, cache)
    expect(earlyScan?.total).toEqual([0, 17, 17, 17])
    const next = await scanTpm(roots, now, undefined, undefined, [scope, [{ ...scope[0], since: early + 1 }]], cache)
    expect(next).toMatchObject({ total: [15, 16, 16, 16], claudeBalance: true })
    expect(next?.sessions).toEqual([{ rate: 15, partial: false }, { rate: 10, partial: false }])
    expect(summarize((await scanHistory(roots, now)).rows)).toMatchObject({ requests: 2, total: 1144, fresh: 144 })
  } finally { close() }
})

test('later detail supersedes the earlier gap and a copied foreign settlement is ignored', async () => {
  const { roots, main, archive, cache, close } = fixture()
  const now = Date.now()
  const scan = () => scanHistory(roots, now, archive, undefined, cache)
  try {
    const start = now - 2 * minute
    const state = balance(start, { [model]: charge(60, 2) })
    writeFileSync(main, response('a', start, 0) + state)
    expect(summarize((await scan()).rows)).toMatchObject({ requests: 1, fresh: 120 })
    appendFileSync(main, response('b', now, 0) + state + balance(start, { [model]: charge(10000) }, { sessionId: 'foreign' }))
    expect(summarize((await scan()).rows)).toMatchObject({ requests: 2, fresh: 120 })
    expect((await scanTpm(roots, now))?.total).toEqual([10, 10, 10, 10])
  } finally { close() }
})

test('Claude settlements survive legacy archive reuse, late children, deleted originals and torn cache files', async () => {
  const { roots, main, children, archive, cache, scope, close } = fixture()
  const now = Date.now()
  const scan = () => scanHistory(roots, now, archive, undefined, cache)
  const combined = { [model]: charge(30), [other]: charge(10) }
  takeUnreadableStateNotices()
  try {
    writeFileSync(main, response('first', now, 0))
    await scanHistory(roots, now, archive)
    appendFileSync(main, balance(now - 3 * minute, combined))
    const index = join(archive, 'index.json')
    const old = JSON.parse(readFileSync(index, 'utf8'))
    old.files = [fileStamp(main)] // previous versions indexed the unchanged main file by itself
    writeFileSync(index, JSON.stringify(old))
    const fixed = await scan()
    const expected = { total: 1100, fresh: 100, requests: 1 }
    expect(summarize(fixed.rows)).toMatchObject(expected)
    expect(fixed.archive?.reused).toBe(0)
    expect((await scan()).archive?.reused).toBe(1)
    const data = chartData(fixed)
    const view = chartView(data, { ...initialFilters(), scope: 'claude', model: other })
    expect(view.sum.total).toBe(540)
    expect(view.sum.requests).toBe(0)
    expect(renderPage(data, view, '')).not.toMatch(/暂无用量|0 次调用|NaN|Infinity/)
    const path = tokenStatsClaudeBalancesPath(archive)
    expect(readFileSync(path, 'utf8')).not.toMatch(/private|synthetic|jsonl/)
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    const broken = '{"version":1,"items":"broken"}'
    writeFileSync(path, broken)
    const recovered = await scan()
    expect(recovered.archive?.unreadable).toBe(true)
    expect(summarize(recovered.rows)).toMatchObject(expected)
    const backup = readdirSync(archive).find(x => x.startsWith('claude-balances.json.unreadable-'))
    expect(readFileSync(join(archive, backup!), 'utf8')).toBe(broken)
    expect(takeUnreadableStateNotices().join('')).toContain('Claude 结算差额')
    mkdirSync(children, { recursive: true })
    const child = join(children, 'agent-child.jsonl')
    writeFileSync(child, response('other', now - minute, 0, other, 10))
    expect(summarize((await scan()).rows)).toMatchObject({ ...expected, requests: 2 })
    expect((await scan()).archive?.reused).toBe(2)
    const card = await scanTpm(roots, now, undefined, scope, undefined, cache)
    expect(card?.total[0]).toBe(10)
    expect(card?.claudeBalance).toBeUndefined()
    rmSync(child)
    expect(summarize((await scan()).rows)).toMatchObject({ ...expected, requests: 2 })
    rmSync(main)
    expect(summarize((await scan()).rows)).toMatchObject({ ...expected, requests: 2 })
  } finally { close(); takeUnreadableStateNotices() }
})

test('a discrepancy cannot reclassify input as a second cache read or force a whole session into long context', async () => {
  const { roots, main, archive, cache, close } = fixture()
  const now = Date.now()
  try {
    writeFileSync(main, response('one', now, 0) + balance(now - minute, {
      [model]: { ...charge(10), cacheReadInputTokens: 520 },
      [other]: charge(200000),
    }))
    for (const dir of [undefined, archive]) {
      const r = await scanHistory(roots, now, dir, undefined, cache)
      expect(summarize(r.rows.filter(row => row.model === model)).total).toBe(560)
      expect(summarize(r.rows.filter(row => row.model === other)).unpriced).toBe(200530)
    }
  } finally { close() }
})
