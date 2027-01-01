import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { digest } from '../../src/token-stats/archive'
import { scanTpm } from '../../src/token-stats/history'
import { buildProbe } from './build'

const secret = 'PRIVATE-DIAGNOSTIC-FIXTURE'
const json = (x: unknown) => JSON.stringify(x) + '\n'

/** 从没有 node_modules 的目录，用真实 Node 运行单文件。只提供合成数据。 */
test('portable TPM probe distinguishes cache outcomes, validates group scope, never modifies real input or exports identifiers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tpm-probe-'))
  try {
    function make(name: string) {
      const path = join(dir, name)
      mkdirSync(path, { recursive: true })
      return path
    }
    const home = make('user-' + secret), data = make('state'), output = make('output'), temp = make('tmp')
    const config = join(home, 'config.toml')
    const codexHome = make('fixture with spaces'), sources = join(codexHome, 'sessions')
    mkdirSync(sources)
    const stats = make('state/token-stats'), cache = make('state/token-stats/events-v1')
    writeFileSync(config, '[feishu]\napp_id="synthetic"\napp_secret="' + secret + '"\n[codex.env]\nCODEX_HOME=' + JSON.stringify(codexHome) + '\n')
    const now = Date.now()
    const row = (id: string, at = now - 5000) => json({ type: 'session_meta', payload: { id, model: secret } })
      + json({ type: 'event_msg', timestamp: at, payload: { type: 'token_count', info: {
        last_token_usage: { input_tokens: 101, cached_input_tokens: 90, output_tokens: 9 },
      } } })
    const add = (id: string, at?: number) => writeFileSync(join(sources, 'rollout-' + id + '.jsonl'), row(id, at))
    add(secret)
    add('changed')
    const roots = { codex: [sources], claude: [], dsh: [], agy: [] }
    await scanTpm(roots, now, undefined, undefined, undefined, cache)
    writeFileSync(join(sources, 'rollout-changed.jsonl'), row('changed') + '\n')
    add('new')
    add('future', now + 86_400_000)
    const old = join(cache, digest('expired') + '.json')
    writeFileSync(old, secret)
    utimesSync(old, 0, 0)
    const groupFile = join(stats, 'groups.json')
    const id = digest('codex:' + secret)
    const binding = { group: digest(secret), provider: 'codex', id, seen: now, since: 0 }
    writeFileSync(groupFile, json({ version: 1, bindings: [binding] }))
    const file = join(output, 'single file.mjs')
    await buildProbe(file)
    const snapshot = () => readdirSync(cache).sort().map(name => {
      const path = join(cache, name)
      return [name, statSync(path).mtimeMs, readFileSync(path, 'utf8')]
    })
    function run(full = true) {
      const before = snapshot()
      const existing = new Set(readdirSync(output))
      const node = Bun.which('node')!
      const result = spawnSync(node, full ? [file, '--full'] : [file], { cwd: output, encoding: 'utf8', timeout: 30_000, windowsHide: true,
        env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, PATH: temp, TMPDIR: temp, TEMP: temp, TMP: temp,
          LODESTAR_CONFIG: config, LODESTAR_DATA_DIR: data },
      })
      expect(result.status).toBe(0)
      expect(result.stderr).toBe('')
      const fresh = readdirSync(output).filter(name => !existing.has(name))
      expect(fresh).toHaveLength(1)
      const path = join(output, fresh[0])
      if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
      const text = readFileSync(path, 'utf8')
      expect(text).not.toContain(secret)
      expect(text).not.toContain(dir)
      expect(text).not.toMatch(/[0-9a-f]{32}|\.jsonl|app_secret|rollout-/)
      expect(snapshot()).toEqual(before)
      expect(readdirSync(temp).filter(n => n.startsWith('lodestar-tpm-'))).toEqual([])
      const report = JSON.parse(text)
      expect(report.phase).toBe('finished')
      expect(report.cleanup).toBe('ok')
      return { report, rows: Object.fromEntries(report.runs.map((row: any) => [row.name, row])) }
    }
    const { report, rows } = run()
    expect(report.cache).toMatchObject({ copied: 3, expired: 1 })
    expect(rows['device.current'].result.tpm10m1h1d).toEqual([60, 60, 60])
    expect(rows['device.current'].profile.byProvider.codex.cache).toMatchObject({
      hit: 1, changed: 1, absent: 2, saved: 2, futureEvent: 1,
    })
    expect(rows['device.current.warm'].profile.byProvider.codex.cache).toMatchObject({ hit: 3, futureEvent: 1 })
    expect(rows['device.current.warm'].panel).toBe('cached')
    expect(rows['device.current'].workerReused).toBe(false)
    expect(rows['device.current.warm'].workerReused).toBe(true)
    expect(rows['device.current.warm'].freshMs).toBeGreaterThanOrEqual(rows['device.current.warm'].reportMs)
    expect(rows['device.cold'].workerReused).toBe(false)
    expect(rows['device.current.warm'].snapshotReadMs).toBeLessThan(1000)
    expect(rows['device.current.warm'].snapshotTpm).toEqual(rows['device.current'].result.tpm10m1h1d)
    expect(rows['device.cold'].profile.byProvider.codex.cache).toMatchObject({ absent: 4, saved: 3 })
    expect(rows['group.current'].result.tpm10m1h1d).toEqual([20, 20, 20])
    expect(rows['group.current'].sharedInFlight).toBe(true)
    expect(rows['group.current.warm'].profile.byProvider.codex.cache).toEqual({ hit: 1 })
    expect(rows['group.current'].reportMs).toBeLessThanOrEqual(rows['group.current'].exitMs)
    writeFileSync(groupFile, json({ version: 1, bindings: [binding, binding] }))
    const invalid = run(false)
    expect(invalid.report.mode).toBe('verify')
    expect(invalid.rows['device.recheck'].profile.byProvider.codex.cache.hit).toBe(3)
    expect(invalid.rows['device.recheck5'].workerReused).toBe(true)
    expect(invalid.rows['device.recheck5'].result.tpm10m1h1d).toEqual([60, 60, 60])
    expect(invalid.rows['device.cold']).toBeUndefined()
    expect(invalid.rows['installed.current']).toBeUndefined()
    expect(invalid.report.environment.bindingIndex.state).toBe('invalid')
    expect(invalid.rows['group.current']).toBeUndefined()
    expect(invalid.rows['device.current'].result.status).toBe('ok')
    expect(JSON.parse(readFileSync(groupFile, 'utf8')).bindings).toHaveLength(2)
  } finally { rmSync(dir, { force: true, recursive: true }) }
}, 60_000)
