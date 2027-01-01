import { Database } from 'bun:sqlite'
import { expect, spyOn, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import protobuf from 'protobufjs/minimal.js'
import { historyRoots, scanHistory, scanTpm, type HistoryRoots } from './history'
import { EventCache } from './event-cache'
import { digest } from './archive'
import { GroupTpmIndex } from './group'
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

test('device scans include separate configured Claude histories once and re-read a changed binding', async () => {
  const { dir, temp, cleanup } = fixture()
  try {
    const shared = dir('shared')
    const own = dir('separate')
    const roots = historyRoots(undefined, [shared, shared, own])
    expect(roots.claude.slice(0, 2)).toEqual([join(shared, 'projects'), join(own, 'projects')])
    expect(roots.claude.filter(x => x === join(shared, 'projects'))).toHaveLength(1)
    let configured = [shared, own]
    const received: unknown[] = []
    const panel = new GroupTpmIndex(join(temp, 'groups.json'), async input => {
      received.push(input.claudeConfig)
      return null
    }).panelReader(undefined, () => configured)
    await panel([])
    configured = [shared]
    await panel([])
    expect(received).toEqual([[shared, own], [shared]])
  } finally { cleanup() }
})

test('group tps follows the same Claude stores as device statistics after switching backend', async () => {
  const { dir, temp, cleanup } = fixture()
  const asOf = Date.now()
  const shared = dir('shared'), launcher = dir('launcher')
  const main = dir('shared/projects/project'), own = dir('launcher/projects/project')
  const line = (id: string, output: number, at = asOf - 1000) => JSON.stringify({
    type: 'assistant', timestamp: at, requestId: id, message: {
      id, model: 'claude-opus-5-5', stop_reason: 'end_turn',
      usage: { input_tokens: 25, cache_read_input_tokens: 500, cache_creation_input_tokens: 3, output_tokens: output },
    },
  }) + '\n'
  try {
    writeFileSync(join(main, 'shared.jsonl'), line('shared', 40))
    writeFileSync(join(own, 'separate.jsonl'), line('old', 1000, asOf - 90_000) + line('main', 60))
    writeFileSync(join(dir('launcher/projects/project/separate/subagents'), 'agent-child.jsonl'), line('child', 20))
    writeFileSync(join(own, 'other.jsonl'), line('other', 500))
    writeFileSync(join(own, 'unrelated.jsonl'), '{"type":"assistant","usage":')
    const codex = dir('codex/sessions')
    writeFileSync(join(codex, 'rollout-current.jsonl'), JSON.stringify({
      type: 'event_msg', timestamp: asOf - 1000, payload: { type: 'token_count', info: {
        model: 'gpt-5.4', last_token_usage: { input_tokens: 28, output_tokens: 30 },
      } },
    }))
    let dirs = [shared]
    const index = new GroupTpmIndex(join(temp, 'groups.json'), input => {
      // Restrict the worker to this fixture, never the machine's default histories.
      const claude = historyRoots(undefined, input.claudeConfig ?? shared).claude
        .filter(path => path === join(shared, 'projects') || path === join(launcher, 'projects'))
      return runScan({ ...input, roots: { claude, codex: [codex], dsh: [], agy: [] }, asOf, priceFile: undefined })
    })
    const group = index.group('project', 'chat', undefined, () => dirs)
    group.remember('claude', 'shared', 0)
    group.remember('claude', 'separate', asOf - 60_000)
    group.remember('codex', 'current', 0)
    const incomplete = await group.read()
    expect(incomplete).toMatchObject({ total: [70, 70, 70, 70], partial: true })
    expect(incomplete?.providers?.find(row => row.provider === 'claude')).toEqual({
      provider: 'claude', rates: [40, 40, 40, 40], partial: true,
    })
    dirs = [shared, launcher, shared]
    expect(await group.read()).toMatchObject({
      total: [150, 150, 150, 150], partial: false,
      providers: [
        { provider: 'codex', rates: [30, 30, 30, 30], partial: false },
        { provider: 'claude', rates: [120, 120, 120, 120], partial: false },
        { provider: 'dsh', rates: [0, 0, 0, 0], partial: false },
        { provider: 'agy', rates: [0, 0, 0, 0], partial: false },
      ],
      models: [
        { model: 'claude-opus-5-5', rates: [120, 120, 120, 120] },
        { model: 'gpt-5.4', rates: [30, 30, 30, 30] },
      ],
    })
    // An inaccessible Claude binding must not be reported as an idle backend when Codex is readable.
    rmSync(join(main, 'shared.jsonl'))
    dirs = [shared]
    const unavailable = await group.read()
    expect(unavailable?.total).toEqual([30, 30, 30, 30])
    expect(unavailable?.providers?.find(row => row.provider === 'claude')).toEqual({
      provider: 'claude', rates: null, partial: true,
    })
  } finally { cleanup() }
})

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

function writeConversation(file: string, at: number, durationMs?: number) {
  const db = new Database(file, { create: true })
  try {
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
    const step = db.prepare('INSERT INTO steps VALUES (?,?)')
    const generation = db.prepare('INSERT INTO gen_metadata VALUES (?,?)')
    const stamp = (ms: number) => blob({ 1: Math.floor(ms / 1000), 2: (ms % 1000) * 1e6 })
    for (const [i, name] of ['gemini-4-carbon', 'claude-opus-5-5-high'].entries()) {
      const u = blob({ 1: i + 500, 2: 42, 3: 15, 4: 3, 5: 12, 7: 'id-' + i, 9: 8, 10: 7 })
      const metadata: Record<number, Uint8Array> = { 1: stamp(at), 9: u, 20: blob(i === 0 ? {} : { 3: i }) }
      if (durationMs) metadata[7] = stamp(at + durationMs)
      step.run(i, blob(metadata))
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

test('all backends share millisecond timing across native reads, cached device, sessions and group scans', async () => {
  const { roots, dir, cleanup } = fixture()
  const now = Date.now()
  const cache = dir('events')
  const line = (value: object) => JSON.stringify(value) + '\n'
  const usage = (output: number) => ({ input_tokens: 50_000, cached_input_tokens: 30_000,
    output_tokens: output, reasoning_output_tokens: 10 })
  const count = (at: number, output: number) => line({ type: 'event_msg', timestamp: at, payload: {
    type: 'token_count', info: { model: 'gpt-5.4', last_token_usage: usage(output) },
  } })
  try {
    // Codex generates for 2.5s, waits 10s for a tool, then generates for 0.5s.
    writeFileSync(join(roots.codex[0], 'rollout-sample.jsonl'),
      line({ type: 'turn_context', timestamp: now - 13000, payload: { turn_id: 'first' } }) +
      line({ type: 'token_usage_record', timestamp: now - 10500, payload: { usage: usage(100) } }) +
      line({ type: 'response_item', timestamp: now - 500, payload: { type: 'custom_tool_call_output' } }) +
      count(now - 499, 100) + count(now, 20))
    const claude = (age: number, index: number) => line({
      type: 'assistant', timestamp: now - age, requestRef: 'req', apiBlockIndex: index,
      message: { id: 'm', model: 'claude-opus-5-5', stop_reason: 'end_turn',
        usage: { input_tokens: 1500, output_tokens: 80, cache_creation_input_tokens: 500 } },
    })
    writeFileSync(join(roots.claude[0], 'sample.jsonl'),
      line({ type: 'api-request', id: 'req', timestamp: now - 10000 }) + claude(9000, 0) + claude(8000, 1))
    writeFileSync(join(dir('dsh/sessions/sample'), 'session.v4.jsonl'),
      line({ type: 'step/start', time: now - 9000, data: { turn: 1, step: 2 } }) +
      line({ type: 'assistant/message', time: now - 8500, data: { turn: 1, step: 2, model: 'deepseek-flash',
        message: { id: 'dsh' }, usage: { inputTokens: 1000, outputTokens: 20, reasoningTokens: 4 } } }))
    // Two parallel steps (15 tokens each) inside the same Claude interval.
    writeConversation(join(roots.agy[0], 'sample.db'), now - 10000, 750)
    const scope = (['codex', 'claude', 'dsh', 'agy'] as const)
      .map(provider => ({ provider, id: digest(provider + ':sample'), since: 0 }))
    const sessions = scope.map(binding => [binding])
    const cold = await scanTpm(roots, now, undefined, undefined, sessions, cache)
    expect(cold?.partial).toBe(false)
    expect(cold?.sessions).toEqual(sessions.map(() => ({ rate: 40, partial: false })))
    expect(cold?.total).toEqual([50, 50, 50, 50]) // 250 tokens / 5s of activity
    expect(cold?.providers?.map(row => row.rates?.[0])).toEqual([24, 16, 4, 6])
    expect(await scanTpm(roots, now, undefined, undefined, sessions, cache)).toEqual(cold)
    const group = await runScan({ kind: 'tpm', asOf: now, scope, roots, cacheDir: cache })
    expect(group?.total).toEqual(cold!.total)
    expect(group?.models).toEqual(cold!.models)
    const report = await scanHistory(roots, now, undefined, undefined, cache)
    expect(summarize(report.rows).tokens.output).toBe(250)
    expect(summarize(report.rows).requests).toBe(6)
  } finally { cleanup() }
})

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
    const result = await runScan({ roots, asOf })
    expect(Object.values(result.sources).every(source => source.files > 0)).toBe(true)
    expect(result.sources.claude.files).toBe(1)
    expect(Object.values(result.sources).every(s => s.found && !s.failed && !s.skipped)).toBe(true)
    expect(readdirSync(roots.agy[0])).toEqual(['history with space #1.db'])
    expect(readFileSync(dbFile).equals(before)).toBe(true)
    const agy = result.rows.filter(r => r.provider === 'agy')
    expect(agy.map(r => r.model)).toEqual(['gemini-4-carbon', 'claude-opus-5-5'])
    expect(summarize(agy)).toMatchObject({ total: 144, reasoning: 16, tokens: { input: 84, read: 24, write: 6, output: 30 } })
    expect(summarize(result.rows)).toMatchObject({ requests: 6, total: 314, unpriced: 0 })
    // One active minute. Each backend contributes exactly its reported output, including reasoning once.
    const tpm = await runScan({ kind: 'tpm', roots, asOf })
    expect(tpm?.total[0]).toBe(52)
    expect(tpm?.total[0]).toBe(summarize(result.rows).tokens.output)
    expect(tpm?.providers).toHaveLength(4)
    for (const { provider, rates } of tpm!.providers!) {
      expect(rates?.[0]).toBe(summarize(result.rows.filter(row => row.provider === provider)).tokens.output)
    }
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

test('group tps selects native files by complete provider and session identity, even in a shared directory', async () => {
  const { roots, dir, temp, cleanup } = fixture()
  const asOf = Date.now()
  const timestamp = asOf - 30_000
  const json = (value: unknown) => JSON.stringify(value) + '\n'
  try {
    const codex = (output: number) => json({ type: 'event_msg', timestamp, payload: {
      type: 'token_count', info: { model: 'gpt-5.4', last_token_usage: { input_tokens: 27, output_tokens: output } },
    } })
    writeFileSync(join(roots.codex[1], 'rollout-2026-12-29T15-52-59-own.jsonl'), codex(3))
    writeFileSync(join(roots.codex[0], 'rollout-not-own.jsonl'), codex(700))
    // A Claude transcript copied across a fork still contains messages from before the new binding.
    const usage = (id: string, at: number) => json({ type: 'assistant', timestamp: at, message: {
      id, model: 'claude-sonnet-4-6', usage: { input_tokens: 40, output_tokens: 5 },
    } })
    writeFileSync(join(roots.claude[0], 'same-dir.jsonl'), usage('pre-fork', asOf - 90_000) + usage('main', timestamp))
    writeFileSync(join(dir('projects/same-dir/subagents'), 'agent-t.jsonl'), usage('sub', timestamp))
    writeFileSync(join(roots.claude[0], 'own.jsonl'), usage('wrong-provider', timestamp))
    writeFileSync(join(roots.claude[0], 'foreign.jsonl'), '{"type":"assistant","usage":')
    const dsh = json({ type: 'assistant/message', time: timestamp, data: {
      model: 'deepseek-flash', message: { id: 'dsh-message' }, usage: { inputTokens: 8, cacheReadTokens: 7, outputTokens: 5 },
    } })
    writeFileSync(join(dir('dsh/sessions/test/dsh~003Athread'), 'session.v4.jsonl.zstd'), Bun.zstdCompressSync(Buffer.from(dsh)))
    writeFileSync(join(dir('dsh/sessions/test/other'), 'session.v4.jsonl.zstd'), 'invalid')
    writeConversation(join(roots.agy[0], 'session.db'), timestamp)
    writeFileSync(join(roots.agy[0], 'other.db'), 'invalid')
    const index = new GroupTpmIndex(join(temp, 'groups.json'), input => runScan({ ...input, priceFile: undefined, roots, asOf }))
    const group = index.group('test', 'chat')
    group.remember('codex', 'own', 0)
    group.remember('claude', 'same-dir', asOf - 60_000)
    group.remember('dsh', 'dsh:thread', 0)
    group.remember('agy', 'session', 0)
    const result = await group.read()
    expect(result?.partial).toBe(false)
    // All four backends produced output during the same minute after binding.
    expect(result?.total).toEqual([48, 48, 48, 48])
    // Antigravity's Opus calls belong to agy, not the Claude Code backend.
    expect(result?.providers).toEqual([
      { provider: 'codex', rates: [3, 3, 3, 3], partial: false },
      { provider: 'claude', rates: [10, 10, 10, 10], partial: false },
      { provider: 'dsh', rates: [5, 5, 5, 5], partial: false },
      { provider: 'agy', rates: [30, 30, 30, 30], partial: false },
    ])
    expect(result?.models.map(m => m.model)).toEqual(['claude-opus-5-5', 'gemini-4-carbon', 'claude-sonnet-4-6', 'deepseek-flash', 'gpt-5.4'])
    expect(JSON.stringify(result)).not.toMatch(/own|same-dir|thread|message|pre-fork|chat|foreign/)
    // An empty group filter must never turn into a whole-device query.
    expect(await runScan({ kind: 'tpm', roots, asOf, scope: [] })).toBeNull()
    expect(JSON.stringify(result)).not.toContain(digest('codex:own'))
    const missing = index.group('lost', 'private')
    missing.remember('claude', 'missing', 0)
    expect(await missing.read()).toBeNull()
    group.remember('codex', 'deleted', 0)
    expect(await group.read()).toEqual({ ...result!, partial: true,
      providers: result!.providers!.map(row => ({ ...row, partial: row.provider === 'codex' })),
    })
  } finally { cleanup() }
})

test('one device scan gives each session only its own ten-minute total, including nested and completed agents', async () => {
  const { roots, temp, dir, cleanup } = fixture()
  const asOf = Date.now()
  const timestamp = asOf - 30_000
  const line = (entry: object) => JSON.stringify(entry) + '\n'
  const codex = (id: string, output: number, parent?: string, extra = {}, age = 15_000) => {
    const meta = { id, ...extra, ...(parent ? {
      parent_thread_id: parent, source: { subagent: { thread_spawn: { parent_thread_id: parent } } },
    } : {}) }
    writeFileSync(join(roots.codex[0], `rollout-${id}.jsonl`),
      line({ type: 'session_meta', payload: meta }) +
      line({ type: 'event_msg', timestamp: asOf - age, payload: { type: 'token_count', info: {
        model: 'gpt-5.4', last_token_usage: { input_tokens: 80, output_tokens: output },
      } } }))
  }
  const claude = (id: string, output: number, final = true) => line({
    type: 'assistant', timestamp, requestId: id, message: {
      id, model: 'claude-sonnet-4-6', stop_reason: final ? 'end_turn' : null,
      usage: { input_tokens: 50, output_tokens: output },
    },
  })
  const dsh = (id: string, output: number, parentSession?: string) => {
    const header = line({ type: 'session', id, origin: parentSession ? 'subagent' : 'main', parentSession })
    const usage = line({ type: 'assistant/message', time: timestamp, data: {
      model: 'deepseek-flash', message: { id }, usage: { inputTokens: 30, outputTokens: output },
    } })
    writeFileSync(join(dir('dsh/sessions/test/' + id), 'session.v4.jsonl.zstd'), Bun.zstdCompressSync(Buffer.from(header + usage)))
  }
  try {
    // The grandchild comes before either ancestor and an ordinary fork is not a child agent.
    codex('a-grandchild', 300, 'b-child', {}, 4 * 60_000)
    codex('b-child', 200, 'z-main')
    codex('z-main', 100)
    codex('fork', 700, undefined, { forked_from_id: 'z-main' })
    codex('temp', 90, 'z-main') // An explicit binding always wins.
    codex('expired', 80, 'z-main', {}, 600_000)
    codex('pending', 40, 'z-main', {}, -1)
    writeFileSync(join(roots.claude[0], 'worktree.jsonl'), claude('main', 80) + claude('sub', 75, false))
    writeFileSync(join(dir('projects/worktree/subagents'), 'agent-sub.jsonl'), claude('sub', 20))
    writeFileSync(join(roots.claude[0], 'copy.jsonl'), claude('sub', 20))
    dsh('dsh-main', 50)
    dsh('dsh-child', 20, 'dsh-main')
    writeConversation(join(roots.agy[0], 'agy-group.db'), timestamp)
    const running = ['proj*temp', 'proj[wt]', 'new', 'proj', 'other', 'agy', 'lost'].map(sessionName =>
      ({ sessionName, chatId: 'private-chat-' + sessionName }))
    const indexFile = join(temp, 'groups.json')
    const initial = new GroupTpmIndex(indexFile)
    const bind = (i: number) => initial.group(running[i].sessionName, running[i].chatId)
    bind(0).remember('codex', 'temp', 0)
    bind(1).remember('claude', 'worktree', 0)
    bind(3).remember('codex', 'z-main', 0)
    bind(4).remember('dsh', 'dsh-main', 0)
    bind(5).remember('agy', 'agy-group', 0)
    bind(6).remember('codex', 'missing', 0)
    let scans = 0
    const read = new GroupTpmIndex(indexFile, input => {
      scans++
      expect(JSON.stringify(input.sessions)).not.toMatch(/private-chat|worktree|z-main|dsh-main|proj/)
      return runScan({ ...input, roots, asOf, priceFile: undefined })
    }).panelReader()
    const [a, b] = await Promise.all([read(running), read(running)])
    expect(scans).toBe(1)
    expect(a?.device).toEqual(b?.device)
    // Calls at 15s, 30s and 240s occupy three distinct seconds. The ten-minute boundary only counts in longer windows.
    expect(a?.device.total).toEqual([1590 / 3, 1670 / 4, 1670 / 4, 1670 / 4])
    expect(a?.device.providers).toEqual([
      { provider: 'codex', rates: [1390 / 3, 1470 / 4, 1470 / 4, 1470 / 4], partial: false },
      { provider: 'claude', rates: [100 / 3, 100 / 4, 100 / 4, 100 / 4], partial: false },
      { provider: 'dsh', rates: [70 / 3, 70 / 4, 70 / 4, 70 / 4], partial: false },
      { provider: 'agy', rates: [30 / 3, 30 / 4, 30 / 4, 30 / 4], partial: false },
    ])
    expect(a?.device.partial).toBe(false)
    expect('sessions' in a!.device).toBe(false)
    expect(running.map(s => a?.sessions.get(s))).toEqual([
      { rate: 90, partial: false }, { rate: 100, partial: false }, { rate: 0, partial: false },
      { rate: 600 / 2, partial: false }, { rate: 70, partial: false }, { rate: 30, partial: false }, null,
    ])
    // A malformed child only makes its own session partial, and a missing child never becomes zero.
    writeFileSync(join(dir('projects/worktree/subagents'), 'agent-bad.jsonl'), '{"type":"assistant","usage":')
    const next = await read([...running].reverse())
    expect(scans).toBe(2)
    expect(next?.device.partial).toBe(true)
    expect(next?.sessions.get(running[1])).toEqual({ rate: 100, partial: true })
    expect(next?.sessions.get(running[3])).toEqual({ rate: 600 / 2, partial: false })
  } finally { cleanup() }
})

test('device reads many small agy caches in one batch, rechecking every stamp, ignoring deleted files and isolating groups', async () => {
  const { roots, dir, cleanup } = fixture()
  const asOf = Date.now()
  const path = (name: string) => join(roots.agy[0], name + '.db')
  const cache = dir('events')
  const load = spyOn(EventCache.prototype, 'load')
  try {
    writeConversation(path('first'), asOf - 1_000)
    for (let i = 1; i <= 128; i++) copyFileSync(path('first'), path('private-' + i))
    const device = () => scanTpm(roots, asOf, undefined, undefined, undefined, cache)
    const first = await device()
    expect(first?.total[0]).toBe(30)
    expect(load).toHaveBeenCalledTimes(129)
    const packed = readdirSync(cache).find(name => JSON.parse(readFileSync(join(cache, name), 'utf8')).kind === 'agy-batch-v2')!
    expect(readFileSync(join(cache, packed), 'utf8')).not.toMatch(/\.db|private-|do not report/)
    load.mockClear()
    expect(await device()).toEqual(first)
    expect(load).not.toHaveBeenCalled()
    const earlier = new Date(asOf - 30_000)
    utimesSync(path('first'), earlier, earlier)
    expect(await device()).toEqual(first)
    expect(load).toHaveBeenCalledTimes(1)
    const scope = [{ provider: 'agy' as const, id: digest('agy:first'), since: 0 }]
    expect((await scanTpm(roots, asOf, undefined, scope, undefined, cache))?.total[0]).toBe(30)
    expect(load).toHaveBeenCalledTimes(2)
    rmSync(path('first'))
    expect(await scanTpm(roots, asOf, undefined, scope, undefined, cache)).toBeNull()
    writeFileSync(join(cache, packed), 'bad json')
    expect(await device()).toEqual(first)
    expect(readdirSync(cache).some(name => name.startsWith(packed + '.unreadable-'))).toBe(true)
  } finally { load.mockRestore(); cleanup() }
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
