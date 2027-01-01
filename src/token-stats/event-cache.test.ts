import { expect, spyOn, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tpmContent, tpmElement } from '../cards/tpm'
import { statsResultText } from '../cards/token-stats'
import { digest } from './archive'
import { expireEventCache } from './event-cache'
import { scanHistory, scanTpm, type HistoryRoots } from './history'
import { SessionRecords } from './records'
import { summarize } from './report'
import { runScan } from './scan'

const line = (data: object) => JSON.stringify(data) + '\n'
const minute = 60_000
const asOf = Date.now() - 2 * minute
const main = 'private-main', child = 'private-child'
const session = (id: string, parent?: string) => line({
  type: 'session', id, origin: parent ? 'subagent' : 'main', parentSession: parent,
}) + line({ type: 'request/context', data: { model: 'deepseek-flash' } })
const message = (id: string, at: number, read: number, input = 23, output = 17, write = 10) => {
  const usage = { inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write,
    reasoningTokens: Math.min(5, output), totalTokens: input + read + output + write }
  return line({ type: 'assistant/message', time: at, data: {
    message: { id, content: 'private-content' }, usage, stream: [{ chunk: { usage } }],
  } })
}
const claude = (id: string, at: number, model: string) => line({
  type: 'assistant', timestamp: at, requestId: 'private-request-' + id, uuid: 'private-frame-' + id,
  message: { model, id, stop_reason: 'end_turn', usage: { input_tokens: 12, output_tokens: 8, cache_read_input_tokens: 450,
    cache_creation_input_tokens: 80, cache_creation: { ephemeral_1h_input_tokens: 60, ephemeral_5m_input_tokens: 20 } } },
})

function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'history-cache-'))
  function dir(name: string) {
    const path = join(tmp, name)
    mkdirSync(path, { recursive: true })
    return path
  }
  const cc = dir('private-claude'), dsh = dir('private-dsh')
  const roots: HistoryRoots = { claude: [cc], dsh: [dsh], codex: [join(tmp, 'absent')], agy: [] }
  const primary = join(dir('private-dsh/' + main), 'session.v4.jsonl.zstd')
  const sub = join(dir('private-dsh/' + child), 'session.v4.jsonl.zstd')
  const path = join(cc, 'private-thread.jsonl')
  const cacheDir = join(tmp, 'cache'), archiveDir = join(tmp, 'archive')
  const scope = [{ provider: 'dsh' as const, id: digest('dsh:' + main), since: 0 }]
  return { tmp, primary, sub, path, roots, cacheDir, archiveDir, scope, close: () => rmSync(tmp, { recursive: true, force: true }) }
}

test('the report warms tps without Codex, preserving child attribution and advancing each window without reparsing', async () => {
  const { primary, sub, path, roots, cacheDir, archiveDir, scope, close } = fixture()
  const zip = (s: string) => Bun.zstdCompressSync(Buffer.from(s))
  const history = spyOn(SessionRecords.prototype, 'line')
  try {
    writeFileSync(primary, Buffer.concat([zip(session(main)), zip(message('private-a', asOf - 9 * minute, 10000))]))
    writeFileSync(sub, zip(session(child, main) + message('private-b', asOf, 70000)))
    writeFileSync(path, claude('private-cc', asOf, 'claude-opus-5-6'))
    const report = await runScan({ roots, asOf, archiveDir, cacheDir })
    expect(summarize(report.rows)).toMatchObject({ total: 80650, fresh: 200, requests: 3 })
    expect(statsResultText(report)).toContain('输入 158 · 输出 42 · 缓存 80,450')
    expect(statsResultText(report)).not.toMatch(/普通输入|缓存写入 100|缓存读取 80/)
    expect(statsResultText(report)).not.toContain('部分历史 MISS')
    expect(readdirSync(cacheDir)).toHaveLength(3)
    const content = readdirSync(cacheDir).map(name => readFileSync(join(cacheDir, name), 'utf8')).join('')
    expect(content).not.toMatch(/private-|session\.v4|jsonl|agent-/)
    if (process.platform !== 'win32') {
      expect(statSync(cacheDir).mode & 0o777).toBe(0o700)
      for (const name of readdirSync(cacheDir)) expect(statSync(join(cacheDir, name)).mode & 0o777).toBe(0o600)
    }
    const scan = (time: number) => scanTpm(roots, time, undefined, undefined, [scope], cacheDir)
    const first = await scan(asOf)
    expect(first?.total[0]).toBe(42 / 2)
    expect(first?.sessions).toEqual([{ rate: 17, partial: false }])
    expect(tpmContent(first!)).toContain("**Codex**　<font color='grey'>无历史目录</font>")
    expect(JSON.stringify(tpmElement('本机', first!))).not.toContain('MISS')
    const later = await scan(asOf + minute)
    expect(later?.total).toEqual([25, 21, 21, 21])
    expect(later?.sessions?.[0]?.rate).toBe(17)
    expect(history).not.toHaveBeenCalled()
    // Both child events are in minute 1, with the first event exactly on its boundary.
    appendFileSync(sub, zip(message('private-c', asOf - 1, 50)))
    expect((await scan(asOf + minute))?.sessions?.[0]?.rate).toBe(34)
    expect(history).toHaveBeenCalledTimes(4)
    history.mockClear()
    rmSync(sub)
    expect((await scan(asOf + minute))?.sessions?.[0]?.rate).toBe(0)
    expect(history).not.toHaveBeenCalled()
    expect((await scanHistory(roots, asOf + minute, archiveDir, undefined, cacheDir)).archive?.reused).toBe(2)
  } finally { history.mockRestore(); close() }
})

test('a group can warm a complete file for the next device scan without leaking the previous owner or changing the bill', async () => {
  const { roots, cacheDir, path, close } = fixture()
  const stamp = { id: digest('claude:private-thread'), provider: 'claude' as const }
  const parse = spyOn(SessionRecords.prototype, 'line')
  try {
    writeFileSync(path, claude('private-one', asOf - minute, 'glm-5.3') + claude('private-two', asOf, 'glm-5.3'))
    const partial = await scanTpm(roots, asOf, undefined, [{ ...stamp, since: asOf }], undefined, cacheDir)
    expect(partial?.total[0]).toBe(8)
    parse.mockClear()
    const report = await scanHistory(roots, asOf, undefined, undefined, cacheDir)
    expect(summarize(report.rows)).toMatchObject({ total: 1100, fresh: 200, requests: 2 })
    expect(parse).not.toHaveBeenCalled()
    const next = await scanTpm(roots, asOf, undefined, undefined, [[{ ...stamp, since: asOf + 1 }]], cacheDir)
    expect(next?.sessions?.[0]).toEqual({ rate: 0, partial: false })
    expect(parse).not.toHaveBeenCalled()
  } finally { parse.mockRestore(); close() }
})

test('only output makes a minute active, even when inputs and cache writes are present in a shared cache', async () => {
  const { roots, primary, scope, cacheDir, close } = fixture()
  try {
    writeFileSync(primary, Bun.zstdCompressSync(Buffer.from(session(main) +
      message('private-a', asOf, 3000) + message('private-b', asOf - minute, 4000, 0, 0, 0) +
      message('input-only', asOf - 2 * minute, 0, 8000, 0, 0) + message('write-only', asOf - 3 * minute, 0, 0, 0, 5000))))
    const tpm = await runScan({ kind: 'tpm', roots, asOf, cacheDir, sessions: [scope] })
    expect(tpm?.total).toEqual([17, 17, 17, 17])
    expect(tpm?.sessions).toEqual([{ rate: 17, partial: false }])
    const group = await runScan({ kind: 'tpm', roots, asOf, cacheDir, scope })
    expect(group?.total).toEqual(tpm!.total)
    const idle = await runScan({ kind: 'tpm', roots, asOf: asOf - 1, cacheDir, scope })
    expect(idle).toMatchObject({ total: [0, 0, 0, 0], models: [], partial: false })
    const report = await runScan({ roots, asOf, cacheDir })
    expect(summarize(report.rows)).toMatchObject({ total: 20050, fresh: 13050, requests: 4, reasoning: 5 })
  } finally { close() }
})

test('a warm cache re-resolves prices by fingerprint, separates private names, and retains direct model grouping', async () => {
  const { tmp, roots, cacheDir, path, archiveDir, close } = fixture()
  try {
    writeFileSync(path, ['private-a', 'private-b', 'openai/gpt-5.4', 'gpt-5.4', 'lab/new-model'].map((model, i) =>
      claude('private-' + i, asOf, model)).join(''))
    const first = await runScan({ kind: 'tpm', asOf, roots, cacheDir })
    expect(first?.models).toHaveLength(4)
    const cache = readFileSync(join(cacheDir, readdirSync(cacheDir)[0]), 'utf8')
    expect(cache).not.toMatch(/private-|lab\/new-model|openai\//)
    const priceFile = join(tmp, 'prices.json')
    writeFileSync(priceFile, JSON.stringify({ version: 1, fetched: asOf,
      models: ['openai/gpt-5.4', 'lab/new-model'].map(id => ({ id, pricing: { prompt: '0.00005', completion: '0.0001' } })) }))
    const priced = await runScan({ kind: 'tpm', asOf, roots, cacheDir, priceFile })
    expect(priced?.models.map(r => r.model)).toEqual(['gpt-5.4', 'lab/new-model', '未收录模型 1', '未收录模型 2'])
    expect(priced).toEqual(await runScan({ kind: 'tpm', asOf, roots, priceFile }))
    const report = await runScan({ roots, asOf, cacheDir, archiveDir, priceFile })
    expect(report.rows.some(r => r.model === 'openai/gpt-5.4' && r.price?.source === 'OpenRouter')).toBe(true)
    expect(report.rows.some(r => r.model === 'gpt-5.4' && r.price?.source === '原厂')).toBe(true)
    expect(summarize(report.rows).unpriced).toBe(1100)
  } finally { close() }
})

test('corrupt caches are backed up, failed writes retain usage and future records prevent stale replay', async () => {
  const { roots, cacheDir, path, close, tmp } = fixture()
  try {
    writeFileSync(path, claude('private-one', asOf, 'glm-5.3') + claude('private-next', asOf + 10, 'glm-5.3'))
    const scan = (at: number, dir = cacheDir) => scanTpm(roots, at, undefined, undefined, undefined, dir)
    expect((await scan(asOf))?.total[0]).toBe(8)
    expect((await scan(asOf + 10))?.total[0]).toBe(16)
    const cached = join(cacheDir, readdirSync(cacheDir)[0])
    const corrupted = 'invalid JSON'
    writeFileSync(cached, corrupted)
    expect((await scan(asOf + 10))?.total[0]).toBe(16)
    const copy = readdirSync(cacheDir).find(n => n.includes('.unreadable-'))!
    expect(readFileSync(join(cacheDir, copy), 'utf8')).toBe(corrupted)
    const blocked = join(tmp, 'blocked')
    writeFileSync(blocked, 'not a directory')
    expect(await scan(asOf + 10, blocked)).toMatchObject({ cacheSaveFailed: true, total: [16, 16, 16, 16] })
  } finally { close() }
})

test('an existing monthly archive backfills the shared cache once, retaining unrelated and backup files', async () => {
  const { roots, path, cacheDir, archiveDir, close } = fixture()
  try {
    writeFileSync(path, claude('private-one', asOf, 'glm-5.3'))
    await scanHistory(roots, asOf, archiveDir)
    const upgraded = await scanHistory(roots, asOf, archiveDir, undefined, cacheDir)
    expect(summarize(upgraded.rows)).toMatchObject({ total: 550, fresh: 100, requests: 1 })
    const cached = join(cacheDir, readdirSync(cacheDir)[0])
    expect((await scanHistory(roots, asOf, archiveDir, undefined, cacheDir)).archive?.reused).toBe(1)
    const old = new Date(Date.now() - 9 * 86_400_000)
    const backup = cached + '.unreadable-sample'
    writeFileSync(backup, 'backup')
    utimesSync(backup, old, old)
    utimesSync(cached, old, old)
    expireEventCache(cacheDir, Date.now())
    expect(existsSync(cached)).toBe(false)
    expect(readFileSync(backup, 'utf8')).toBe('backup')
    expect(existsSync(path)).toBe(true)
    expect(summarize((await scanHistory(roots, asOf, archiveDir)).rows).total).toBe(550)
  } finally { close() }
})
