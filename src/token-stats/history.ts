import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { AGENT_PROVIDERS, type AgentProvider } from '../agent-process'
import { DSH_HOME_DIR } from '../paths'
import { readAgyHistory } from './antigravity'
import { digest, fileStamp, TokenArchive } from './archive'
import { CLAUDE_PREFIX_MIN_BYTES, ClaudePrefix, type PrefixObserver } from './claude-prefix'
import { ClaudeSettlement } from './claude-settlement'
import { AgyEventBatch, EventCache, expireEventCache, type CachedFile, type CacheObserver } from './event-cache'
import type { TpmScope } from './group'
import type { Catalog } from './openrouter'
import { SessionRecords } from './records'
import { TokenCollector, type SourceStatus, type TokenEvent, type TokenReport, type TokenSink } from './report'
import { SessionTpmBatch, type HistorySession } from './session-tpm'
import { TPM_HISTORY_MS, TpsCounter, type TpmScanResult } from './tpm'
import type { TpmMemory } from './tpm-memory'
import { decompressFrames } from './zstd'

export type HistoryRoots = Record<AgentProvider, string[]>
/** 单文件离线探针的观测点。正常扫描不采样，不回传路径、会话、事件或错误原文。 */
export interface TpmProbe {
  phase(name: 'expire' | 'walk' | 'stamp' | 'load' | 'replay' | 'parse' | 'save' | 'finish', provider?: AgentProvider): void
  candidate(bytes: number, old: boolean): void
  missingBindings(count: number): void
  cache: CacheObserver
  prefix?: PrefixObserver
  skip(reason: 'futureEvent' | 'sourceErrors' | 'changedDuringRead'): void
  failure(code: unknown): void
  sources(status: TokenReport['sources']): void
}

export function historyRoots(codexHome?: string, claudeConfig?: string | string[]): HistoryRoots {
  const home = homedir()
  const claude = Array.isArray(claudeConfig) ? claudeConfig : [claudeConfig]
  const homes = (...paths: (string | undefined)[]) => [...new Set(paths.filter((p): p is string => !!p))]
  // Lodestar 的备注账号共享原生历史。额外配置与设备默认目录并读，在 realpath 后去重。
  return {
    codex: homes(codexHome, process.env.CODEX_HOME, join(home, '.codex'))
      .flatMap(p => [join(p, 'sessions'), join(p, 'archived_sessions')]),
    claude: homes(...claude, process.env.CLAUDE_CONFIG_DIR, join(home, '.claude')).map(p => join(p, 'projects')),
    dsh: homes(DSH_HOME_DIR, process.env.DSH_HOME, join(home, '.dsh')).map(p => join(p, 'sessions')),
    agy: [join(home, '.gemini', 'antigravity-cli', 'conversations')],
  }
}

/** 原生会话的目录和文件名由各后端生成。先按完整标识筛选，再打开文件。 */
function historyOwner(provider: AgentProvider, path: string): string | undefined {
  const name = basename(path)
  switch (provider) {
    case 'codex': return /^rollout-(?:\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-)?(.+)\.jsonl$/.exec(name)?.[1]
    case 'claude': return basename(dirname(path)) === 'subagents' ? basename(dirname(dirname(path))) : basename(name, '.jsonl')
    case 'dsh': return basename(dirname(path)).replace(/~([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    case 'agy': return basename(name, '.db')
  }
}

interface HistoryFile {
  path: string
  since: number
  owner?: HistorySession
  older?: boolean
  size?: number
}

function historyFiles(roots: string[], provider: AgentProvider, start: number, status: SourceStatus,
  scope?: TpmScope, batch?: SessionTpmBatch, probe?: TpmProbe): HistoryFile[] {
  const allowed = scope && new Map(scope.filter(s => s.provider === provider).map(s => [s.id, s.since]))
  if (allowed?.size === 0) return []
  const missing = allowed && new Set(allowed.keys())
  const visited = new Set<string>()
  const files: HistoryFile[] = []
  function walk(dir: string): void {
    if (visited.has(dir)) return
    visited.add(dir)
    const entries = readdirSync(dir, { withFileTypes: true })
    status.found = true
    for (const e of entries) {
      const path = join(dir, e.name)
      let owner: HistorySession | undefined
      try {
        if (e.isDirectory()) {
          if (provider !== 'agy') walk(path)
          continue
        }
        if (!e.isFile()) continue
        if (provider === 'agy' ? !e.name.endsWith('.db')
          : provider === 'dsh' ? !/\.jsonl(?:\.zstd)?$/.test(e.name) : !e.name.endsWith('.jsonl')) continue
        let since = 0
        if (allowed || batch) {
          const name = historyOwner(provider, path)
          const id = name ? digest(provider + ':' + name) : ''
          if (allowed) {
            const from = allowed.get(id)
            if (from === undefined) continue
            missing!.delete(id)
            since = from
          } else owner = batch?.file(provider, id)
        }
        // 只跳过窗口开始前已停止写入的文件；旧会话跨月续接仍按每条请求的日期统计。
        const stat = start ? statSync(path) : undefined
        if (stat) probe?.candidate(stat.size, stat.mtimeMs < start)
        if (stat && stat.mtimeMs < start) {
          // 近期仍有活动的 Claude 主会话可能包含很早以前的子代理累计用量。
          // 先留下路径，分组后只补读需要核对的文件，过期用量仍不进入窗口。
          if (provider === 'claude') { files.push({ path, since, owner, older: true, size: stat.size }); continue }
          if (provider !== 'agy') continue
          // SQLite 可能仅更新了 WAL，主库的 mtime 仍在窗口外。
          const wal = statSync(path + '-wal', { throwIfNoEntry: false })
          if (!wal || wal.mtimeMs < start) continue
        }
        files.push({ path, since, owner, size: stat?.size })
      } catch (error: any) {
        probe?.failure(error?.code)
        status.failed++
        if (owner) owner.partial = true
      }
    }
  }
  for (const root of roots) {
    try { walk(realpathSync(root)) } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        probe?.failure(error?.code)
        status.failed++
      }
    }
  }
  // 能找到历史目录不等于本群记录还在。只有文件仍在且已过窗口才可以判定为零。
  if (missing) {
    status.failed += missing.size
    probe?.missingBindings(missing.size)
  }
  return files
}

/** 同一个 Claude 会话的主文件和子代理必须一同复查。任何一个文件改变都会使整组缓存失效。 */
function historyGroups(provider: AgentProvider, files: HistoryFile[]): HistoryFile[][] {
  if (provider !== 'claude') return files.map(file => [file])
  const groups = new Map<string, HistoryFile[]>()
  for (const file of files) {
    const id = historyOwner(provider, file.path)!
    const group = groups.get(id) ?? []
    group.push(file)
    groups.set(id, group)
  }
  return [...groups.values()].filter(group => group.some(file => !file.older))
}

function groupStamp(provider: AgentProvider, files: HistoryFile[]): string {
  if (provider !== 'claude') return fileStamp(files[0].path)
  // 与旧版单文件索引隔离。首次升级重新核对 Claude，原有月汇总继续按请求指纹去重。
  return digest('claude-settlement-v1:' + files.map(file => fileStamp(file.path)).sort().join(':'))
}

const BLOCK = 512 * 1024
const MAX_RECORD_BYTES = 32 * 1024 * 1024

/** 固定读取打开时的文件长度，避免追着仍在写入的会话跑。只在统计 Worker 内同步读。 */
function* blocks(fd: number, size: number, offset = 0) {
  while (offset < size) {
    const block = Buffer.allocUnsafe(Math.min(BLOCK, size - offset))
    const count = readSync(fd, block, 0, block.length, offset)
    if (!count) throw new Error('history truncated')
    offset += count
    yield block.subarray(0, count)
  }
}

function readJsonl(path: string, provider: Exclude<AgentProvider, 'agy'>, collector: TokenSink,
  settlement?: ClaudeSettlement, cacheDir?: string, observe?: PrefixObserver, memory?: TpmMemory): void {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error('invalid history file')
    const status = collector.report.sources[provider]
    const skipped = status.skipped
    const prefix = provider === 'claude' && cacheDir && stat.size >= CLAUDE_PREFIX_MIN_BYTES
      ? new ClaudePrefix(cacheDir, path, fd, collector, observe, memory) : undefined
    const parser = new SessionRecords(provider, collector, settlement, basename(dirname(path)) === 'subagents', prefix)
    const offset = prefix ? parser.resumeClaude(stat.size) : 0
    const bytes = blocks(fd, stat.size, offset)
    const chunks = path.endsWith('.zstd') ? decompressFrames(bytes, MAX_RECORD_BYTES) : bytes
    try {
      readLines(chunks, parser, offset, status)
    } finally { parser.finish() }
    if (prefix && skipped === status.skipped && !settlement?.incomplete) prefix.save()
  } finally { closeSync(fd) }
}

/** 断点位于最后一个换行符之后。无换行的末行本轮照常解析，但断点不能跨过它。 */
function readLines(chunks: Iterable<Buffer>, parser: SessionRecords, offset: number, status: SourceStatus): void {
  let parts: Buffer[] = []
  let length = 0
  for (const chunk of chunks) {
    let pos = 0
    while (pos < chunk.length) {
      const end = chunk.indexOf(10, pos)
      const piece = chunk.subarray(pos, end < 0 ? chunk.length : end)
      length += piece.length
      if (length <= MAX_RECORD_BYTES) {
        if (end >= 0 && !parts.length) parser.line(piece, offset)
        else parts.push(piece)
      }
      if (end < 0) break
      if (length > MAX_RECORD_BYTES) status.skipped++
      else if (parts.length) parser.line(Buffer.concat(parts, length), offset)
      offset += length + 1
      parts = []
      length = 0
      pos = end + 1
    }
  }
  parser.sealClaude(offset)
  if (length > MAX_RECORD_BYTES) status.skipped++
  else if (parts.length) parser.line(Buffer.concat(parts, length), offset)
}

export async function scanHistory(
  roots: HistoryRoots, asOf: number, archiveDir?: string, prices?: Catalog, cacheDir?: string,
): Promise<TokenReport> {
  const archive = archiveDir ? new TokenArchive(archiveDir) : undefined
  const collector = new TokenCollector(asOf, archive, prices)
  return collectHistory(roots, collector, { archive, cacheDir })
}

/** 单聊同时统计本机和各会话。每个文件只读一次，归属只影响会话计数，不缩小本机范围。 */
export async function scanTpm(roots: HistoryRoots, asOf: number, prices?: Catalog, scope?: TpmScope,
  sessions?: TpmScope[], cacheDir?: string, probe?: TpmProbe, memory?: TpmMemory): Promise<TpmScanResult | null> {
  const tpm = new TpsCounter(asOf)
  const batch = sessions?.length ? new SessionTpmBatch(sessions, asOf, prices) : undefined
  const report = await collectHistory(roots, new TokenCollector(asOf, tpm, prices, scope ? undefined : memory?.keys.fresh()),
    { scope, batch, cacheDir, probe, memory: scope ? undefined : memory })
  probe?.sources(report.sources)
  const sources = Object.values(report.sources)
  if (!sources.some(s => s.found)) return null
  const snapshot = tpm.snapshot(sources.some(s => s.failed || s.skipped))
  if (snapshot.partial && !snapshot.models.length) return null
  if (report.cacheSaveFailed) snapshot.cacheSaveFailed = true
  snapshot.providers = AGENT_PROVIDERS.map(provider => {
    const source = report.sources[provider]
    const partial = source.failed > 0 || source.skipped > 0
    const rates = tpm.providerRates(provider)
    // 本群没绑定过该后端时用量为零。应当读取却找不到历史或只读到坏记录时显示 MISS。
    const missing = !source.found && (!scope || scope.some(s => s.provider === provider))
    return { provider, rates: missing || (partial && !rates[3]) ? null : rates, partial }
  })
  return batch ? { ...snapshot, sessions: batch.results() } : snapshot
}

async function collectHistory(
  roots: HistoryRoots, collector: TokenCollector,
  { archive, scope, batch, cacheDir, probe, memory }: {
    archive?: TokenArchive; scope?: TpmScope; batch?: SessionTpmBatch; cacheDir?: string
    probe?: TpmProbe
    memory?: TpmMemory
  },
): Promise<TokenReport> {
  if (cacheDir && !scope && (!memory || memory.shouldClean(Date.now()))) {
    probe?.phase('expire')
    expireEventCache(cacheDir, Date.now())
  }
  const jobs = AGENT_PROVIDERS.flatMap(provider => {
    probe?.phase('walk', provider)
    const files = historyFiles(roots[provider], provider, collector.start, collector.report.sources[provider], scope, batch, probe)
    return historyGroups(provider, files).map(group => ({ provider, group }))
  })
  const useAgyBatch = cacheDir && !scope && collector.start === collector.report.asOf - TPM_HISTORY_MS
    && jobs.filter(job => job.provider === 'agy').length >= 128
  let agyBatch: AgyEventBatch | undefined
  for (const { provider, group } of jobs) {
    const { since, owner } = group[0]
    const status = collector.report.sources[provider]
    const errors = status.failed + status.skipped
    try {
      probe?.phase('stamp', provider)
      const stamp = (archive || cacheDir) ? groupStamp(provider, group) : undefined
      const session = provider === 'claude' ? historyOwner(provider, group[0].path) : undefined
      const perFile = !!memory && !!session && group.some(f => (f.size ?? 0) >= CLAUDE_PREFIX_MIN_BYTES)
      // 长期历史仍由日归档复用。只为面板可能请求的近期原件建立共享事件缓存。
      const recent = collector.report.asOf - TPM_HISTORY_MS
      const cache = cacheDir && stamp && (collector.start === recent || provider === 'agy'
        || group.some(file => statSync(file.path).mtimeMs >= recent))
        ? new EventCache(cacheDir, provider, session ?? group[0].path, stamp, perFile) : undefined
      // 升级前只有日汇总的近期文件需要补建一次事件缓存，才能供下一次 hi 使用。
      if (archive && stamp && (!cache || cache.exists()) && archive.reuse(stamp, provider, group.length)) {
        status.files += group.length
        continue
      }
      collector.deferred = false
      collector.fileStart = since
      const sink: TokenSink = batch && owner ? batch.sink(collector, owner) : collector
      probe?.phase('load', provider)
      if (provider === 'agy' && useAgyBatch) agyBatch ??= new AgyEventBatch(cacheDir!, memory?.agy)
      const packed = provider === 'agy' ? agyBatch : undefined
      const key = memory && cache && session ? digest('claude:' + session) : undefined
      const previous = key ? memory?.read(key) : undefined
      // 已有整组缓存仍可复用。大组进入逐文件续读后，无需在每次追加后再拼一份
      // 数万条的扁平 JSON。首次或换源时仍检查现有磁盘缓存，以兼容升级和日报预热。
      const resident = previous && previous.kind === 'file' ? previous.data : undefined
      let saved: CachedFile | undefined
      if (resident && resident.stamp === stamp && resident.asOf <= collector.report.asOf) {
        saved = resident
        probe?.cache('memoryHit', saved.events.length)
      } else if (!perFile || !previous) {
        saved = (stamp && packed?.load(stamp, collector.report.asOf, probe?.cache))
          || cache?.load(collector.report.asOf, probe?.cache)
        if (saved && key) memory?.store(key, { kind: 'file', data: saved })
      }
      let adjustments: TokenEvent[] | undefined
      if (saved) {
        packed?.retain(saved)
        probe?.phase('replay', provider)
        for (const [child, parent] of saved.parents) sink.subagent?.(child, parent)
        for (const event of saved.events) sink.add(provider, event)
        adjustments = saved.adjustments
        status.files += group.length
        if (archive) archive.status.reused += group.length
      } else {
        probe?.phase('parse', provider)
        if (perFile && key && previous?.kind !== 'indexed') memory?.store(key, { kind: 'indexed' })
        const reader = cache?.capture(sink) ?? sink
        const settlement = session ? new ClaudeSettlement(session, perFile) : undefined
        for (const { path } of group) {
          try {
            if (provider === 'agy') await readAgyHistory(path, reader)
            else readJsonl(path, provider, reader, settlement, cache ? cacheDir : undefined, probe?.prefix, memory)
            status.files++
          } catch (error: any) {
            probe?.failure(error?.code)
            status.failed++
          }
        }
        if (settlement?.hasCheckpoints) adjustments = settlement.adjustments()
        if (settlement?.incomplete && status.failed + status.skipped === errors) status.skipped++
      }
      if (session && adjustments && status.failed + status.skipped === errors) {
        const children = group.filter(f => basename(dirname(f.path)) === 'subagents').map(f => digest(basename(f.path)))
        collector.settleClaude(session, children.sort(), adjustments, sink)
      }
      if (stamp && (archive || !saved)) {
        probe?.phase('save', provider)
        if (collector.deferred) probe?.skip('futureEvent')
        else if (status.failed + status.skipped !== errors) probe?.skip('sourceErrors')
        else if (groupStamp(provider, group) !== stamp) probe?.skip('changedDuringRead')
        else {
          archive?.complete(stamp)
          if (!saved) {
            const created = cache?.save(sink, adjustments, probe?.cache)
            packed?.retain(created)
            if (created && key) memory?.store(key, { kind: 'file', data: created })
          }
        }
      }
    } catch (error: any) {
      probe?.failure(error?.code)
      status.failed++
    }
    if (owner && status.failed + status.skipped !== errors) owner.partial = true
  }
  if (agyBatch) {
    probe?.phase('save', 'agy')
    const items = agyBatch.save(collector)
    if (memory) memory.agy = items
  }
  probe?.phase('finish')
  return collector.finish()
}
