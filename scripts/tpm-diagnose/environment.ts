import { createHash } from 'node:crypto'
import {
  accessSync, closeSync, constants, copyFileSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, readSync, realpathSync, statfsSync, statSync, utimesSync,
} from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { AGENT_PROVIDERS } from '../../src/agent-process'
import { logFileForDate } from '../../src/log'
import { CONFIG_FILE, DATA_DIR, PID_FILE, TOKEN_STATS_EVENTS_DIR, TOKEN_STATS_GROUPS_FILE,
  TOKEN_STATS_PRICES_FILE } from '../../src/paths'
import { readTpmBindings, TPM_BINDING_TTL_MS, type TpmScope } from '../../src/token-stats/group'
import { EVENT_CACHE_MAX_BYTES, EVENT_CACHE_RETENTION_MS } from '../../src/token-stats/event-cache'
import { historyRoots } from '../../src/token-stats/history'
import { failure } from './profile'

const MiB = 1024 * 1024

/** 只认命令搜索路径中的正式包。未识别的版本只读元数据，绝不执行未知脚本。 */
export function installation() {
  const choices = new Set<string>()
  for (const raw of (process.env.PATH ?? '').split(delimiter)) {
    const path = raw.replace(/^"|"$/g, '')
    if (!isAbsolute(path)) continue
    try { choices.add(resolve(dirname(realpathSync(join(path, 'lodestar'))), '..')) } catch {}
    if (process.platform === 'win32' && existsSync(join(path, 'lodestar.cmd'))) {
      choices.add(join(path, 'node_modules', '@leviyuan', 'lodestar'))
      choices.add(resolve(path, '..', '@leviyuan', 'lodestar'))
    }
  }
  const fallback = resolve(dirname(process.execPath), '..', 'lib', 'node_modules', '@leviyuan', 'lodestar')
  const onPath = choices.has(fallback)
  choices.add(fallback)
  for (const dir of choices) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (manifest.name !== '@leviyuan/lodestar' || typeof manifest.version !== 'string'
        || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(manifest.version)) continue
      const version: string = manifest.version
      const from = dir === fallback && !onPath ? 'nodePrefix' : 'path'
      const path = join(dir, 'dist', 'token-stats-worker.js')
      try {
        const stat = lstatSync(path)
        if (!stat.isFile() || stat.size > 2 * MiB) return { info: { from, version, worker: 'unexpected' } }
        const hash = createHash('sha256').update(readFileSync(path)).digest('hex')
        // 由 v0.26.21 源码按发行流程用 Bun 1.3.11 重建。只有完全匹配才执行本地副本。
        const known = version === '0.26.21' && hash === '32a4362f3c0b8361bd115a1711a9000c30b1c861f1af4c9dea7a3697583feacc'
        let pidFileOlderThanWorker: boolean | undefined
        try { pidFileOlderThanWorker = statSync(PID_FILE).mtimeMs < stat.mtimeMs } catch {}
        return { info: { from, version, worker: known ? 'recognized' : 'differentBuild', pidFileOlderThanWorker },
          path: known && !process.versions.bun ? path : undefined }
      } catch (error) { return { info: { from, version, worker: failure(error) } } }
    } catch {}
  }
  return { info: { worker: 'notLocated' } }
}

/** 接触的日志内容仅在本机作固定事件匹配。只保留近期出现过哪些原因，不推断实际故障次数。 */
function recentErrors() {
  const signals = new Set<string>()
  let readable = false, truncated = false, readFailed = false
  for (let day = 0; day < 7; day++) {
    const d = new Date()
    d.setDate(d.getDate() - day)
    let fd: number | undefined
    try {
      const path = logFileForDate(d)
      if (!lstatSync(path).isFile()) continue
      fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
      const size = fstatSync(fd).size
      const tail = Buffer.alloc(Math.min(size, MiB))
      truncated ||= tail.length < size
      const n = readSync(fd, tail, 0, tail.length, size - tail.length)
      readable = true
      for (const line of tail.toString('utf8', 0, n).split('\n')) {
        const mode = line.includes('p2p-panel: TPM read failed') ? 'device'
          : line.includes('p2p-panel: TPM still running') ? 'devicePending'
          : line.includes('p2p-panel: deferred TPM read failed') ? 'deviceLateRead'
          : line.includes('p2p-panel: deferred TPM update failed') ? 'deviceLateUpdate'
          : line.includes('session: console TPM read failed') ? 'group'
          : line.includes('group TPM: index load failed') ? 'indexRead'
          : line.includes('group TPM: index save failed') ? 'indexWrite' : null
        if (!mode) continue
        const reason = / reason=(timeout|no_data|permission|EACCES|EPERM|ENOSPC|invalid_data)\b/.exec(line)?.[1] ?? 'other'
        signals.add((day < 2 ? 'recent.' : 'older.') + mode + '.' + reason)
      }
    } catch (error) {
      if (failure(error) !== 'ENOENT') readFailed = true
    } finally { if (fd !== undefined) closeSync(fd) }
  }
  return { readable, truncated, readFailed, signals: [...signals] }
}

function groups() {
  const scopes = new Map<string, TpmScope>()
  const now = Date.now()
  let reason = 'ok', recent: string | undefined, last = -1, future = false
  try {
    const bindings = readTpmBindings(TOKEN_STATS_GROUPS_FILE)
    for (const { seen, group, id, provider, since } of bindings) {
      if (seen < now - TPM_BINDING_TTL_MS) continue
      if (seen > now) future = true
      if (seen >= last) { last = seen; recent = group }
      if (!scopes.has(group)) scopes.set(group, [])
      scopes.get(group)!.push({ id, provider, since })
    }
    if (!scopes.size) reason = bindings.length ? 'expired' : 'empty'
  } catch (error) {
    reason = failure(error)
    if (reason === 'syntax' || reason === 'other') reason = 'invalid'
  }
  const sessions = [...scopes.values()]
  const latest = recent ? scopes.get(recent) : undefined
  const largest = sessions.reduce<TpmScope | undefined>((a, b) => a && a.length >= b.length ? a : b, latest)
  return { sessions, latest, largest: largest === latest ? undefined : largest, info: { state: reason, future } }
}

function readable(path: string) {
  try { accessSync(path, constants.R_OK); return 'ok' } catch (error) { return failure(error) }
}

export async function environment() {
  let codex: string | undefined, claude: string | undefined, reclaudeConfigured = false
  let config = readable(CONFIG_FILE)
  if (config === 'ok') {
    try {
      const { config: cfg } = await import('../../src/config')
      codex = cfg.codex.env.CODEX_HOME
      claude = cfg.claude.env.CLAUDE_CONFIG_DIR
      reclaudeConfigured = !!cfg.token_sources.reclaude && cfg.token_sources.reclaude.enabled !== false
    } catch { config = 'invalid' }
  }
  const roots = historyRoots(codex, claude)
  const rootChecks = Object.fromEntries(AGENT_PROVIDERS.map(p => [p, roots[p].map(readable)]))
  const index = groups()
  const installed = installation()
  return { roots, index, worker: installed.path, info: {
    installation: installed.info, config, dataDir: readable(DATA_DIR), daemonPidFile: readable(PID_FILE),
    customConfigDir: !!(process.env.LODESTAR_CONFIG || process.env.LODESTAR_CONFIG_DIR || process.env.XDG_CONFIG_HOME),
    customDataDir: !!(process.env.LODESTAR_DATA_DIR || process.env.XDG_DATA_HOME),
    codexOverride: !!codex, claudeOverride: !!claude, reclaudeConfigured,
    priceFile: readable(TOKEN_STATS_PRICES_FILE), rootChecks, bindingIndex: index.info, log7d: recentErrors(),
  } }
}

export function space(dir: string) {
  try {
    const { bavail, bsize } = statfsSync(dir)
    return Math.floor(bavail * bsize / MiB)
  } catch { return undefined }
}

/** 只从真实缓存复制普通文件。后续硬链接仅在本次私有目录的副本之间建立。
 * EventCache 以临时文件 + rename 替换，不会改写另一个副本；保留原 mtime 以复现过期清理。 */
export function seedCaches(dirs: string[], deadline: number) {
  for (const dir of dirs) mkdirSync(dir, { mode: 0o700 })
  const report = {
    state: readable(TOKEN_STATS_EVENTS_DIR), writable: undefined as boolean | undefined, sameFilesystem: undefined as boolean | undefined,
    copied: 0, bytes: 0, failed: 0, skipped: 0, expired: 0, backups: false, limited: false,
    tooLarge: 0, timedOut: false, errors: {} as Record<string, number>,
    freeMiB: space(dirs[0]), cacheFreeMiB: space(TOKEN_STATS_EVENTS_DIR),
  }
  try {
    const dir = TOKEN_STATS_EVENTS_DIR
    report.sameFilesystem = statSync(dirs[0]).dev === statSync(dir).dev
    try { accessSync(dir, constants.W_OK); report.writable = true } catch { report.writable = false }
    const limit = Math.max(0, Math.min(1024, (report.freeMiB ?? 1024) - 128)) * MiB
    for (const name of readdirSync(dir)) {
      if (performance.now() >= deadline) { report.timedOut = true; break }
      if (name.includes('.unreadable-')) report.backups = true
      if (!/^[a-f0-9]{32}\.json$/.test(name)) continue
      try {
        const src = join(dir, name), copy = join(dirs[0], name)
        const stat = lstatSync(src)
        if (!stat.isFile()) { report.skipped++; continue }
        if (stat.size > EVENT_CACHE_MAX_BYTES) { report.tooLarge++; continue }
        if (report.bytes + stat.size > limit) { report.limited = true; continue }
        if (stat.mtimeMs < Date.now() - EVENT_CACHE_RETENTION_MS) report.expired++
        copyFileSync(src, copy, constants.COPYFILE_EXCL)
        utimesSync(copy, stat.atime, stat.mtime)
        report.copied++
        report.bytes += stat.size
        for (const other of dirs.slice(1)) {
          const dest = join(other, name)
          try { linkSync(copy, dest) } catch {
            copyFileSync(copy, dest, constants.COPYFILE_EXCL)
            utimesSync(dest, stat.atime, stat.mtime)
          }
        }
      } catch (error) {
        report.failed++
        const code = failure(error)
        report.errors[code] = (report.errors[code] ?? 0) + 1
      }
    }
  } catch (error) { report.state = failure(error) }
  return report
}
