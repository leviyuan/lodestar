import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import protobuf from 'protobufjs/minimal.js'
import { scanHistory, type HistoryRoots } from './history'
import { summarize } from './report'
import { runScan } from './scan'

function fixture() {
  const temp = mkdtempSync(join(tmpdir(), 'token-report-'))
  const dir = (path: string) => {
    const out = join(temp, path)
    mkdirSync(out, { recursive: true })
    return out
  }
  const roots: HistoryRoots = {
    codex: [dir('sessions'), dir('archived_sessions')], claude: [dir('projects')],
    dsh: [dir('dsh/sessions')], agy: [dir('antigravity-cli/conversations')],
  }
  return { temp, dir, roots, cleanup: () => rmSync(temp, { recursive: true, force: true }) }
}

// 仿照原生 SQLite 的 wire 字段建库。只提供统计所需字段，不依赖真实 agy 或历史文件。
function blob(fields: Record<number, number | string | Uint8Array>) {
  const writer = protobuf.Writer.create()
  for (const [tag, value] of Object.entries(fields)) {
    if (typeof value === 'number') writer.uint32(+tag * 8).uint32(value)
    else if (typeof value === 'string') writer.uint32(+tag * 8 + 2).string(value)
    else writer.uint32(+tag * 8 + 2).bytes(value)
  }
  return writer.finish()
}

function writeConversation(file: string, at: number) {
  const db = new Database(file, { create: true })
  try {
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
    const step = db.prepare('INSERT INTO steps VALUES (?,?)')
    const generation = db.prepare('INSERT INTO gen_metadata VALUES (?,?)')
    for (const [i, name] of ['gemini-4-carbon', 'claude-opus-5-5-high'].entries()) {
      const u = blob({ 1: i + 500, 2: 42, 3: 15, 4: 3, 5: 12, 7: 'id-' + i, 9: 8, 10: 7 })
      const metadata = blob({ 1: blob({ 1: Math.floor(at / 1000) }), 9: u, 20: blob(i === 0 ? {} : { 3: i }) })
      step.run(i, metadata)
      generation.run(i, blob({ 1: blob({ 3: i + 500, 4: u, 19: name }), 3: 'do not report metadata text' }))
    }
    step.run(2, blob({ 1: blob({ 1: Math.floor(at / 1000) }) })) // 普通用户消息，无用量
    step.finalize()
    generation.finalize()
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally { db.close(true) }
  // macOS 的 Bun 可保留空的 WAL。模拟已经没有旁文件的原生 agy 历史。
  rmSync(file + '-wal', { force: true })
  rmSync(file + '-shm', { force: true })
}

test('worker reads device history, including archives, subagents, multi-frame DSH and agy WAL databases without creating sidecars', async () => {
  const { roots, dir, cleanup } = fixture()
  const asOf = Date.now()
  const at = asOf - 60000
  const timestamp = new Date(at).toISOString()
  const json = (value: unknown) => JSON.stringify(value) + '\n'
  try {
    roots.claude.push(roots.claude[0]) // shared history
    writeFileSync(join(roots.codex[1], 'rollout-old.jsonl'),
      json({ type: 'turn_context', payload: { model: 'gpt-5.3-codex' } }) +
      json({ type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
        last_token_usage: { input_tokens: 21, cached_input_tokens: 5, output_tokens: 7 },
      } } }))
    writeFileSync(join(dir('projects/hidden/fork/subagents'), 'agent-sub.jsonl'),
      json({ type: 'assistant', timestamp, requestId: 'secret-req', message: {
        model: 'claude-sonnet-4-6', id: 'secret-msg', content: 'x'.repeat(610000), usage: { input_tokens: 83, output_tokens: 7 },
      } }).trim())
    const header = json({ type: 'request/context', data: { model: 'deepseek-flash' } })
    const event = (id: string) => json({ type: 'assistant/message', time: at,
      data: { message: { id }, usage: { inputTokens: 12, cacheReadTokens: 10, outputTokens: 4 } } })
    // A compressed frame straddles the 512 KiB I/O block boundary, and one JSON line crosses frames.
    const frames = [header, json({ type: 'user/message', hidden: randomBytes(600000).toString('base64') }),
      event('one').slice(0, 25), event('one').slice(25), event('two')]
    writeFileSync(join(dir('dsh/sessions/2026/01'), 'fork.v4.jsonl.zstd'),
      Buffer.concat(frames.map(text => Bun.zstdCompressSync(Buffer.from(text)))))
    writeFileSync(join(roots.dsh[0], 'parent.jsonl'), header + event('one'))
    const dbFile = join(roots.agy[0], 'history with space #1.db')
    writeConversation(dbFile, at)
    const before = readFileSync(dbFile)
    const progress: string[] = []
    const result = await runScan({ roots, asOf }, p => progress.push(p.provider))
    expect([...new Set(progress)]).toEqual(['codex', 'claude', 'dsh', 'agy'])
    expect(result.sources.claude.files).toBe(1)
    expect(Object.values(result.sources).every(s => s.found && !s.failed && !s.skipped)).toBe(true)
    expect(readdirSync(roots.agy[0])).toEqual(['history with space #1.db'])
    expect(readFileSync(dbFile).equals(before)).toBe(true)
    const agy = result.rows.filter(r => r.provider === 'agy')
    expect(agy.map(r => r.model)).toEqual(['gemini-4-carbon', 'claude-opus-5-5'])
    expect(summarize(agy)).toMatchObject({ total: 144, reasoning: 16, tokens: { input: 84, read: 24, write: 6, output: 30 } })
    expect(summarize(result.rows)).toMatchObject({ requests: 6, total: 314, unpriced: 0 })
    expect(JSON.stringify(result)).not.toMatch(/secret|hidden|report metadata|history with space/)
  } finally { cleanup() }
})

test('a corrupt file, a malformed usage record and a missing root are visible and do not lose valid usage', async () => {
  const { roots, cleanup } = fixture()
  try {
    const asOf = Date.now()
    const valid = { type: 'assistant', timestamp: new Date(asOf).toISOString(),
      message: { model: 'custom', id: 'id', usage: { input_tokens: 21, output_tokens: 5 } } }
    writeFileSync(join(roots.claude[0], 'history.jsonl'), '{"type":"assistant","usage":\n' + JSON.stringify(valid))
    writeFileSync(join(roots.dsh[0], 'bad.jsonl.zstd'), 'invalid')
    writeFileSync(join(roots.agy[0], 'bad.db'), 'not a SQLite database')
    roots.codex = [join(roots.codex[0], 'missing')]
    const report = await scanHistory(roots, asOf)
    expect(report.sources.codex.found).toBe(false)
    expect(report.sources.claude.skipped).toBe(1)
    expect(report.sources.dsh.failed).toBe(1)
    expect(report.sources.agy.failed).toBe(1)
    expect(summarize(report.rows)).toMatchObject({ total: 26, requests: 1, unpriced: 26, usd: null })
  } finally { cleanup() }
})

test('a completed scan releases agy statements immediately, even without worker shutdown or garbage collection', async () => {
  const { roots, cleanup } = fixture()
  try {
    const file = join(roots.agy[0], 'source.db')
    const asOf = Date.now()
    writeConversation(file, asOf - 10_000)
    for (let i = 0; i < 3; i++) {
      const report = await scanHistory(roots, asOf)
      expect(report.sources.agy).toEqual({ found: true, files: 1, failed: 0, skipped: 0 })
      expect(summarize(report.rows).total).toBe(144)
      renameSync(file, file + '.moved')
      renameSync(file + '.moved', file)
    }
    rmSync(file)
    expect(readdirSync(roots.agy[0])).toEqual([])
  } finally { cleanup() }
})
