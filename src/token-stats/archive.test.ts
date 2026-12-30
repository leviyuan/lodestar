import { expect, test } from 'bun:test'
import {
  appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { takeUnreadableStateNotices } from '../state-store'
import { scanHistory, type HistoryRoots } from './history'
import { chartData, renderTokenReport } from './html'
import { chartView, initialFilters } from './chart-model'
import { renderPage } from './chart-view'
import { loadCatalog } from './openrouter'
import { summarize, type TokenReport } from './report'
import { runScan } from './scan'

const asOf = new Date(2026, 11, 31, 14).getTime()
const old = new Date(2025, 9, 2, 11).getTime()
const recent = new Date(2026, 11, 28, 15).getTime()
const total = (r: TokenReport) => summarize([...r.rows, ...r.earlier ?? []])

function layout() {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-stats-test-'))
  const archive = join(dir, 'archive')
  const claude = join(dir, 'private-project')
  mkdirSync(claude)
  const path = join(claude, 'private-session.jsonl')
  const roots: HistoryRoots = { claude: [claude], codex: [], agy: [], dsh: [] }
  const scan = (time = asOf) => scanHistory(roots, time, undefined, archive)
  return { dir, path, archive, roots, scan, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function usage(id: string, time: number, n = 10): string {
  return JSON.stringify({ type: 'assistant', timestamp: new Date(time).toISOString(), sessionId: 'secret-session',
    message: { model: 'claude-sonnet-4-6', id: 'private-message-' + id, content: 'secret words',
      usage: { input_tokens: n, output_tokens: n } } }) + '\n'
}

test('unchanged files are skipped, old snapshots survive deletion, and a late day is backfilled once', async () => {
  const { path, archive, scan, cleanup } = layout()
  try {
    writeFileSync(path, usage('oct', old) + usage('dec', recent))
    const first = await scan()
    expect(first.archive).toEqual({ reused: 0, saveFailed: false, unreadable: false })
    expect(total(first).total).toBe(40)
    expect(summarize(first.rows).total).toBe(20)
    expect(first.earlier?.[0].day).toBe('2025-10-02')
    const month = join(archive, '2025-10.json')
    const index = join(archive, 'index.json')
    const original = statSync(month, { bigint: true })
    const firstIndex = statSync(index, { bigint: true })
    const again = await scan()
    expect(again.archive?.reused).toBe(1)
    expect(statSync(index, { bigint: true }).ino).toBe(firstIndex.ino)
    expect(again.rows).toEqual(first.rows)
    expect(total(again)).toEqual(total(first))
    appendFileSync(path, usage('late', recent - 86400000) + usage('now', asOf))
    const changed = await scan()
    expect(total(changed).total).toBe(80)
    expect(changed.archive?.reused).toBe(0)
    expect(statSync(month, { bigint: true }).ino).toBe(original.ino)
    expect(statSync(month, { bigint: true }).mtimeNs).toBe(original.mtimeNs)
    if (process.platform !== 'win32') {
      expect(statSync(archive).mode & 0o777).toBe(0o700)
      expect(statSync(month).mode & 0o777).toBe(0o600)
    }
    const state = readdirSync(archive).map(name => readFileSync(join(archive, name), 'utf8')).join('')
    expect(state).not.toMatch(/private|secret|\.jsonl/)
    renameSync(path, path + '.other.jsonl')
    expect(total(await scan()).total).toBe(80)
    rmSync(path + '.other.jsonl')
    const archivedOnly = await scan(new Date(2027, 3, 1).getTime())
    expect(archivedOnly.rows).toHaveLength(0)
    expect(total(archivedOnly).total).toBe(80)
    const html = renderTokenReport(changed)
    expect(html).toContain('近 30 天')
    expect(html).toContain('近 90 天')
    expect(html).toContain('近一年')
    expect(html).toContain('全部历史')
    const data = chartData(changed)
    const period = (period: string) => renderPage(data, chartView(data, { ...initialFilters(), period }), '')
    const history = period('history')
    expect(history).toContain('2025.10.02 — 2026.12.31')
    expect(history).toContain('每月明细')
    expect(period('quarter')).toContain('每周趋势')
    expect(history).toContain('80 Tokens')
    expect(html).toContain('60 Tokens')
    expect(html).not.toMatch(/private|secret|undefined|NaN/)
    const ids = [...history.matchAll(/ id="([^"]+)"/g)].map(m => m[1])
    expect(new Set(ids).size).toBe(ids.length)
  } finally { cleanup() }
})

test('a record after the cutoff or a failed parse prevents a file becoming permanently cached', async () => {
  const { path, scan, cleanup } = layout()
  try {
    writeFileSync(path, usage('present', asOf) + usage('later', asOf + 100))
    expect(total(await scan()).total).toBe(20)
    const second = await scan(asOf + 100)
    expect(second.archive?.reused).toBe(0)
    expect(total(second).total).toBe(40)
    expect((await scan(asOf + 200)).archive?.reused).toBe(1)
    appendFileSync(path, '{"type":"assistant","usage":\n')
    expect((await scan(asOf + 200)).sources.claude.skipped).toBe(1)
    expect((await scan(asOf + 200)).archive?.reused).toBe(0)
    writeFileSync(path, usage('present', asOf) + usage('new', recent))
    expect(total(await scan(asOf + 200)).total).toBe(60)
  } finally { cleanup() }
})

test('corrupt monthly state is kept aside, recovered from originals, and the Worker forwards only a safe notice', async () => {
  const { path, archive, scan, roots, cleanup } = layout()
  takeUnreadableStateNotices()
  try {
    writeFileSync(path, usage('old', old) + usage('recent', recent))
    await scan()
    const corrupt = '{"private":"broken state"'
    writeFileSync(join(archive, '2025-10.json'), corrupt)
    const result = await runScan({ roots, asOf, archiveDir: archive }, () => {})
    expect(result.archive?.unreadable).toBe(true)
    expect(total(result).total).toBe(40)
    const notices = takeUnreadableStateNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('Token 历史汇总')
    expect(notices[0]).not.toContain('private')
    const kept = readdirSync(archive).find(name => name.startsWith('2025-10.json.unreadable-'))
    expect(readFileSync(join(archive, kept!), 'utf8')).toBe(corrupt)
    writeFileSync(join(archive, 'index.json'), '{}')
    const rebuilt = await scan()
    expect(total(rebuilt).total).toBe(40)
    expect(rebuilt.archive?.reused).toBe(0)
    expect(readdirSync(archive).some(name => name.startsWith('index.json.unreadable-'))).toBe(true)
    expect(takeUnreadableStateNotices()).toEqual([])
  } finally { cleanup(); takeUnreadableStateNotices() }
})

test('an inaccessible archive never prevents an in-memory report or pretends to have saved the results', async () => {
  const { path, archive, scan, cleanup } = layout()
  try {
    writeFileSync(archive, 'unrelated')
    writeFileSync(path, usage('present', recent))
    const report = await scan()
    expect(total(report).total).toBe(20)
    expect(report.archive?.saveFailed).toBe(true)
    expect(renderTokenReport(report)).toContain('归档写入失败')
    expect(readFileSync(archive, 'utf8')).toBe('unrelated')
  } finally { cleanup() }
})

test('a later catalog can price offline usage at the original per-request tiers even after the transcripts disappear', async () => {
  const { path, archive, roots, dir, cleanup } = layout()
  try {
    const priceFile = join(dir, 'prices.json')
    const model = 'lab/future'
    writeFileSync(path, (usage('one', recent, 25) + usage('two', recent, 150)).replaceAll('claude-sonnet-4-6', model))
    const offline = await loadCatalog(priceFile, asOf, async () => { throw new Error('network') })
    const unpriced = await scanHistory(roots, asOf, undefined, archive, offline)
    expect(total(unpriced)).toMatchObject({ requests: 2, total: 350, unpriced: 350, usd: null })
    expect(unpriced.rows).toHaveLength(1)
    expect(JSON.stringify(unpriced)).not.toMatch(/future|modelKey|minute/)
    const month = join(archive, '2026-12.json')
    expect(readFileSync(month, 'utf8')).not.toContain(model)
    rmSync(path)
    const online = await loadCatalog(priceFile, asOf, async () => Response.json({ data: [{
      id: model, pricing: { prompt: '0.000001', completion: '0.000002',
        overrides: [{ min_prompt_tokens: 100, prompt: '0.000005', completion: '0.000007' }] },
    }] }))
    const priced = await scanHistory(roots, asOf, undefined, archive, online)
    expect(total(priced)).toMatchObject({ requests: 2, total: 350, unpriced: 0 })
    expect(total(priced).usd).toBeCloseTo((3 * 25 + 12 * 150) / 1e6, 12)
    expect(priced.rows).toHaveLength(2)
    expect(JSON.parse(readFileSync(month, 'utf8')).pending).toEqual([])
    const reread = await scanHistory(roots, asOf, undefined, archive, offline)
    expect(total(reread)).toEqual(total(priced))
  } finally { cleanup() }
})
