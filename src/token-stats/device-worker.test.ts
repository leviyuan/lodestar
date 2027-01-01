import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { digest } from './archive'
import { DeviceTpmWorker } from './device-worker'
import { scanTpm, type HistoryRoots } from './history'
import { runScan, type TpmInput } from './scan'
import type { TpmScanResult } from './tpm'
import { TpmMemory } from './tpm-memory'

const now = Date.now() - 60_000
const pad = JSON.stringify({ type: 'user', text: 'PRIVATE-CONTENT '.repeat(70_000) }) + '\n'
const line = (id: string, at: number, output: number, interim = false) => JSON.stringify({
  type: 'assistant', timestamp: at, requestId: 'private-request-' + id, uuid: 'private-uuid-' + id,
  message: { id, model: 'private-model', stop_reason: interim ? null : 'end_turn',
    usage: { input_tokens: 2, output_tokens: output, cache_read_input_tokens: 7 } },
}) + '\n'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tpm-index-'))
  const root = join(dir, 'private-root')
  const main = join(root, 'private-session.jsonl')
  const children = join(root, 'private-session', 'subagents')
  mkdirSync(children, { recursive: true })
  const child = join(children, 'agent-private.jsonl')
  const cache = join(dir, 'cache')
  const roots: HistoryRoots = { claude: [root], agy: [], codex: [], dsh: [] }
  const scope = [{ provider: 'claude' as const, id: digest('claude:private-session'), since: 0 }]
  const input = (asOf = now): TpmInput => ({ kind: 'tpm', asOf, roots, sessions: [scope], cacheDir: cache })
  return { main, child, cache, dir, scope, input, roots, close: () => rmSync(dir, { recursive: true, force: true }) }
}

test('only a pre-upgrade host gets per-minute values when loading a new worker from disk', async () => {
  const f = fixture()
  try {
    writeFileSync(f.main, JSON.stringify({ type: 'api-request', timestamp: now - 2500, id: 'private-request-one' })
      + '\n' + line('one', now, 100))
    const legacy = await new Promise<TpmScanResult>((resolve, reject) => {
      const worker = new Worker(new URL('./worker.ts', import.meta.url), { workerData: f.input() })
      let report: TpmScanResult | undefined
      worker.once('message', response => { report = response.report })
      worker.once('error', reject)
      worker.once('exit', code => code || !report ? reject(new Error('no report')) : resolve(report))
    })
    expect(legacy.total[0]).toBe(2400)
    expect(legacy.sessions?.[0]?.rate).toBe(2400)
    expect(legacy.models[0].rates[0]).toBe(2400)
    expect(legacy.providers?.find(p => p.provider === 'claude')?.rates?.[0]).toBe(2400)
    // The cache contains raw durations and counts, never rates scaled by the old caller.
    const current = await runScan(f.input())
    expect(current?.total[0]).toBe(40)
    expect(current?.sessions?.[0]?.rate).toBe(40)
  } finally { f.close() }
})

test('device worker recalculates each cutoff on one thread; appends, late children and file resets match full scans', async () => {
  const f = fixture()
  const worker = new DeviceTpmWorker()
  const reuse: boolean[] = []
  const read = async (at: number) => {
    const result = await worker.scan(f.input(at), { start: reused => reuse.push(reused) })
    expect(result).toEqual(await scanTpm(f.roots, at, undefined, undefined, [f.scope]))
    expect(JSON.stringify(result)).not.toMatch(/private-|PRIVATE-|\.jsonl|keyDigest|settlementKey/)
    return result!
  }
  try {
    writeFileSync(f.main, pad + line('one', now - 10_000, 5, true) + line('one', now + 1000, 100))
    writeFileSync(f.child, pad + line('two', now - 60_000, 20))
    expect((await read(now)).total[0]).toBe(12.5)
    expect((await read(now + 2000)).total[0]).toBe(60)
    appendFileSync(f.child, line('extra', now + 3000, 20))
    expect((await read(now + 4000)).total[0]).toBe(140 / 3)
    appendFileSync(f.main, line('later', now + 5000, 80))
    expect((await read(now + 6000)).total[0]).toBe(220 / 4)
    expect((await read(now + 610_000)).total[0]).toBe(0)
    expect((await read(now - 1)).total[0]).toBe(25 / 2)
    writeFileSync(f.main, pad + line('replacement', now, 42))
    await read(now + 5000)
    renameSync(f.main, f.main + '.moved')
    writeFileSync(f.main, pad + line('new', now, 44))
    rmSync(f.child)
    expect((await read(now + 5000)).total[0]).toBe(44)
    expect(reuse).toEqual([false, true, true, true, true, true, true, true])
    for (const name of readdirSync(f.cache)) {
      expect(readFileSync(join(f.cache, name), 'utf8')).not.toMatch(/private-|PRIVATE-|\.jsonl/)
    }
  } finally { await worker.close(); f.close() }
})

test('concurrent requests keep their own ordering and session filters; changing roots or waiting past idle releases the old worker', async () => {
  const f = fixture()
  const worker = new DeviceTpmWorker(undefined, 40)
  const reuse: boolean[] = []
  const run = (input: TpmInput) => worker.scan(input, { start: used => reuse.push(used) })
  try {
    writeFileSync(f.main, pad + line('one', now, 36))
    const [before, current, different, missing] = await Promise.all([
      run(f.input(now - 1)), run(f.input()),
      run({ ...f.input(), scope: undefined, sessions: [[{ ...f.scope[0], since: now + 1 }]] }),
      run({ ...f.input(), roots: { ...f.roots, claude: [] } }),
    ])
    expect(before?.total[0]).toBe(0)
    expect(current?.sessions?.[0]?.rate).toBe(36)
    expect(different?.total[0]).toBe(36)
    expect(different?.sessions?.[0]?.rate).toBe(0)
    expect(missing).toBeNull()
    expect(reuse).toEqual([false, true, true, false])
    await run(f.input())
    await new Promise(resolve => setTimeout(resolve, 100))
    await run(f.input())
    expect(reuse.slice(-2)).toEqual([false, false])
    const group = await run({ kind: 'tpm', asOf: now, roots: f.roots, scope: [] }).catch(error => error)
    expect(group).toBeInstanceOf(Error)
  } finally { await worker.close(); f.close() }
})

test('a stalled or broken worker is retired, and no error payload can reach a later successful read', async () => {
  const f = fixture()
  const script = join(f.dir, 'fixture.mjs')
  writeFileSync(script, [
    "import {parentPort} from 'node:worker_threads'",
    "parentPort.on('message', input => {",
    "  if (input.asOf === 1) return",
    "  if (input.asOf === 2) throw new Error('private-worker-path')",
    "  parentPort.postMessage({report:null})",
    "})",
  ].join('\n'))
  const worker = new DeviceTpmWorker(pathToFileURL(script))
  try {
    for (const at of [1, 2]) {
      const failed = await worker.scan(f.input(at), { timeoutMs: at === 1 ? 70 : 1000 }).catch(error => error)
      expect(failed).toBeInstanceOf(Error)
      expect(String(failed)).not.toContain('private-worker-path')
    }
    let reused: boolean | undefined
    expect(await worker.scan(f.input(), { start: b => { reused = b } })).toBeNull()
    expect(reused).toBe(false)
  } finally { await worker.close(); f.close() }
})

test('worker memory evicts least recently used entries, bounds event weight, and throttles cleanup only', () => {
  const memory = new TpmMemory(3, 2)
  memory.store('a', { kind: 'indexed' })
  memory.store('b', { kind: 'indexed' })
  memory.read('a')
  memory.store('c', { kind: 'indexed' })
  expect(memory.read('b')).toBeUndefined()
  expect(memory.read('a')).toBeDefined()
  memory.store('full', { kind: 'file', data: { version: 1, stamp: digest('test'), asOf: now,
    provider: 'claude', events: [], parents: [['x','y'], ['i','j']] } })
  expect(memory.read('a')).toBeUndefined()
  expect(memory.read('c')).toBeUndefined()
  expect(memory.read('full')).toBeDefined()
  expect(memory.shouldClean(now)).toBe(true)
  expect(memory.shouldClean(now + 100)).toBe(false)
  expect(memory.shouldClean(now + 60_000)).toBe(true)
})

test('an idle device worker does not keep Node running until the memory retention deadline', async () => {
  const f = fixture()
  try {
    const result = await Bun.build({ entrypoints: [join(import.meta.dir, 'device-worker.ts')], target: 'node' })
    writeFileSync(join(f.dir, 'controller.mjs'), await result.outputs[0].text())
    writeFileSync(join(f.dir, 'worker.mjs'), [
      "import { parentPort } from 'node:worker_threads'",
      "parentPort.on('message', () => parentPort.postMessage({ report: null }))",
    ].join('\n'))
    const file = join(f.dir, 'check.mjs')
    writeFileSync(file, [
      "import { DeviceTpmWorker } from './controller.mjs'",
      "const worker = new DeviceTpmWorker(new URL('./worker.mjs', import.meta.url))",
      "await worker.scan({kind:'tpm',asOf:Date.now()})",
      "setTimeout(async () => { await worker.close(); process.exitCode = 9 }, 500).unref()",
    ].join('\n'))
    const child = spawnSync(Bun.which('node')!, [file], { cwd: f.dir, windowsHide: true, timeout: 8_000 })
    expect(child.status).toBe(0)
  } finally { f.close() }
}, 12_000)
