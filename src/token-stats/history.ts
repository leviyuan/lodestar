import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { AGENT_PROVIDERS, type AgentProvider } from '../agent-process'
import { DSH_HOME_DIR } from '../paths'
import { readAgyHistory } from './antigravity'
import { fileStamp, TokenArchive } from './archive'
import type { Catalog } from './openrouter'
import { SessionRecords } from './records'
import { TokenCollector, type SourceStatus, type TokenReport } from './report'

export type HistoryRoots = Record<AgentProvider, string[]>
export interface ScanProgress {
  provider: AgentProvider
  done: number
  total: number
  reused?: number
}

export function historyRoots(codexHome?: string, claudeConfig?: string): HistoryRoots {
  const home = homedir()
  const homes = (...paths: (string | undefined)[]) => [...new Set(paths.filter((p): p is string => !!p))]
  // Lodestar 的备注账号共享原生历史。额外配置与设备默认目录并读，在 realpath 后去重。
  return {
    codex: homes(codexHome, process.env.CODEX_HOME, join(home, '.codex'))
      .flatMap(p => [join(p, 'sessions'), join(p, 'archived_sessions')]),
    claude: homes(claudeConfig, process.env.CLAUDE_CONFIG_DIR, join(home, '.claude')).map(p => join(p, 'projects')),
    dsh: homes(DSH_HOME_DIR, process.env.DSH_HOME, join(home, '.dsh')).map(p => join(p, 'sessions')),
    agy: [join(home, '.gemini', 'antigravity-cli', 'conversations')],
  }
}

function historyFiles(roots: string[], provider: AgentProvider, start: number, status: SourceStatus): string[] {
  const visited = new Set<string>()
  const files: string[] = []
  function walk(dir: string): void {
    if (visited.has(dir)) return
    visited.add(dir)
    const entries = readdirSync(dir, { withFileTypes: true })
    status.found = true
    for (const e of entries) {
      const path = join(dir, e.name)
      try {
        if (e.isDirectory()) {
          if (provider !== 'agy') walk(path)
          continue
        }
        if (!e.isFile()) continue
        if (provider === 'agy' ? !e.name.endsWith('.db')
          : provider === 'dsh' ? !/\.jsonl(?:\.zstd)?$/.test(e.name) : !e.name.endsWith('.jsonl')) continue
        // 只跳过窗口开始前已停止写入的文件；旧会话跨月续接仍按每条请求的日期统计。
        if (provider !== 'agy' && statSync(path).mtimeMs < start) continue
        files.push(path)
      } catch { status.failed++ }
    }
  }
  for (const root of roots) {
    try { walk(realpathSync(root)) } catch (error: any) {
      if (error?.code !== 'ENOENT') status.failed++
    }
  }
  return files
}

const BLOCK = 512 * 1024
const MAX_RECORD_BYTES = 32 * 1024 * 1024

/** 固定读取打开时的文件长度，避免追着仍在写入的会话跑。只在统计 Worker 内同步读。 */
function* blocks(fd: number, size: number) {
  while (size > 0) {
    const block = Buffer.allocUnsafe(Math.min(BLOCK, size))
    const count = readSync(fd, block, 0, block.length, null)
    if (!count) throw new Error('history truncated')
    size -= count
    yield block.subarray(0, count)
  }
}

// Node 22.19+ 和 Bun 的 node:zlib 在第一帧末尾就结束。info 返回本帧实际消费的压缩字节数。
// 当前 @types/node 尚无这个方法。不要按 magic 字节切割，压缩数据本身也可能包含相同字节。
const { zstdDecompressSync } = zlib as unknown as {
  zstdDecompressSync(input: Buffer, opts: { info: true; maxOutputLength: number }): {
    buffer: Buffer; engine: { bytesWritten: number }
  }
}

function* decompress(fd: number, size: number) {
  let tail: Buffer | undefined
  for (const block of blocks(fd, size)) {
    size -= block.length
    let rest = tail?.length ? Buffer.concat([tail, block]) : block
    while (rest.length) {
      const { buffer, engine } = zstdDecompressSync(rest, { info: true, maxOutputLength: MAX_RECORD_BYTES })
      const consumed = engine.bytesWritten
      if (!consumed || consumed > rest.length) throw new Error('invalid zstd frame')
      // 输入块可能在一帧中间结束。先保留这一帧，下个块接齐后再提交，避免重复计数。
      if (consumed === rest.length && size > 0) {
        if (rest.length > MAX_RECORD_BYTES) throw new Error('oversized zstd frame')
        break
      }
      if (buffer.length) yield buffer
      rest = rest.subarray(consumed)
    }
    tail = rest
  }
}

function readJsonl(path: string, provider: Exclude<AgentProvider, 'agy'>, collector: TokenCollector): void {
  const parser = new SessionRecords(provider, collector)
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error('invalid history file')
    const chunks = path.endsWith('.zstd') ? decompress(fd, stat.size) : blocks(fd, stat.size)
    let parts: Buffer[] = []
    let length = 0
    for (const chunk of chunks) {
      let pos = 0
      while (pos < chunk.length) {
        const end = chunk.indexOf(10, pos)
        const piece = chunk.subarray(pos, end < 0 ? chunk.length : end)
        length += piece.length
        if (length <= MAX_RECORD_BYTES) {
          if (end >= 0 && !parts.length) parser.line(piece)
          else parts.push(piece)
        }
        if (end < 0) break
        if (length > MAX_RECORD_BYTES) collector.report.sources[provider].skipped++
        else if (parts.length) parser.line(Buffer.concat(parts, length))
        parts = []
        length = 0
        pos = end + 1
      }
    }
    if (length > MAX_RECORD_BYTES) collector.report.sources[provider].skipped++
    else if (parts.length) parser.line(Buffer.concat(parts, length))
  } finally {
    closeSync(fd)
    parser.finish()
  }
}

export async function scanHistory(
  roots: HistoryRoots, asOf: number, progress?: (p: ScanProgress) => void, archiveDir?: string, prices?: Catalog,
): Promise<TokenReport> {
  const archive = archiveDir ? new TokenArchive(archiveDir) : undefined
  const collector = new TokenCollector(asOf, archive, prices)
  const jobs = AGENT_PROVIDERS.flatMap(provider =>
    historyFiles(roots[provider], provider, collector.start, collector.report.sources[provider])
      .map(path => ({ provider, path })))
  let lastUpdate = 0
  for (const [done, { provider, path }] of jobs.entries()) {
    if (provider !== jobs[done - 1]?.provider || Date.now() - lastUpdate >= 750) {
      progress?.({ provider, done, total: jobs.length, reused: archive?.status.reused })
      lastUpdate = Date.now()
    }
    const status = collector.report.sources[provider]
    try {
      const stamp = archive && fileStamp(path)
      if (stamp && archive!.reuse(stamp, provider)) {
        status.files++
        continue
      }
      collector.deferred = false
      const errors = status.failed + status.skipped
      if (provider === 'agy') await readAgyHistory(path, collector)
      else readJsonl(path, provider, collector)
      status.files++
      if (stamp && !collector.deferred && status.failed + status.skipped === errors && fileStamp(path) === stamp) {
        archive!.complete(stamp)
      }
    } catch { status.failed++ }
  }
  return collector.finish()
}
