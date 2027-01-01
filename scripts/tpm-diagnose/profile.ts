import { performance } from 'node:perf_hooks'
import { parentPort } from 'node:worker_threads'
import { AGENT_PROVIDERS, type AgentProvider } from '../../src/agent-process'
import { scanTpm, type TpmProbe } from '../../src/token-stats/history'
import { cachedCatalog } from '../../src/token-stats/openrouter'
import type { TpmInput } from '../../src/token-stats/scan'
import type { SourceStatus } from '../../src/token-stats/report'
import type { TpmScanResult } from '../../src/token-stats/tpm'
import type { TpmMemory } from '../../src/token-stats/tpm-memory'

// 文件名、错误消息、绝对路径以及用户/群/会话标识均不进入报告。包括 catch 里的 code。
const safeCodes = new Set([
  'ENOENT', 'EACCES', 'EPERM', 'EIO', 'EISDIR', 'ENOTDIR', 'ELOOP', 'ENOMEM', 'ENOSPC', 'EROFS',
  'EDQUOT', 'EMFILE', 'ENFILE', 'EFBIG', 'EBUSY', 'ETIMEDOUT', 'ERR_STRING_TOO_LONG', 'ERR_BUFFER_TOO_LARGE',
  'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_UNKNOWN_BUILTIN_MODULE', 'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_WORKER_OUT_OF_MEMORY', 'ERR_WORKER_INIT_FAILED', 'ERR_SQLITE_ERROR', 'Z_DATA_ERROR', 'Z_BUF_ERROR',
])
export function safeCode(code: unknown): string {
  return typeof code === 'string' && safeCodes.has(code) ? code : 'other'
}
export function failure(error: unknown): string {
  if (error instanceof SyntaxError) return 'syntax'
  if (error instanceof RangeError) return 'range'
  if (error instanceof TypeError) return 'type'
  return safeCode((error as NodeJS.ErrnoException | null)?.code)
}

export function summary(result: TpmScanResult | null, legacy = false) {
  if (!result) return { status: 'MISS' }
  const rates = result.total.slice(0, 3)
  return {
    status: result.partial ? 'partial' : 'ok', tps10m1h1d: legacy ? undefined : rates,
    hasUsage7d: result.total[3] > 0, cacheSaveFailed: !!result.cacheSaveFailed,
    hasMissingSession: result.sessions?.some(x => !x), hasPartialSession: result.sessions?.some(x => x?.partial),
    backends: Object.fromEntries(AGENT_PROVIDERS.map(p => {
      const row = result.providers?.find(r => r.provider === p)
      return [p, !row?.rates ? 'MISS' : row.partial ? 'partial' : row.rates[3] > 0 ? 'usage' : 'zero']
    })),
  }
}

const newStats = () => ({
  candidates: 0, recentFiles: 0, recentBytes: 0, largestRecentBytes: 0, missingBindings: 0,
  timesMs: {} as Record<string, number>, slowestParseMs: 0, slowestCacheReadMs: 0,
  cache: {} as Record<string, number>, reusedEvents: 0, savedEvents: 0,
  prefix: {} as Record<string, number>, resumedBytes: 0,
  errors: {} as Record<string, number>, source: undefined as SourceStatus | undefined,
})
function increment(counts: Record<string, number>, key: string, amount = 1) {
  counts[key] = (counts[key] ?? 0) + amount
}
export const rounded = (ms: number) => Math.round(ms * 10) / 10

/** 同一线程各阶段互斥。只在切换时计时，避免逐行观测影响大文件结果。 */
function profiler() {
  const byProvider = Object.fromEntries(AGENT_PROVIDERS.map(p => [p, newStats()])) as Record<AgentProvider, ReturnType<typeof newStats>>
  const globalMs: Record<string, number> = {}
  let current = byProvider.codex
  let stage = 'catalog', backend: AgentProvider | undefined
  let started = performance.now(), lastProgress = started, done = 0
  const first = new Set<string>()
  let peakHeapMiB = 0
  const progress = () => {
    peakHeapMiB = Math.max(peakHeapMiB, Math.round(process.memoryUsage().heapUsed / 1024 / 1024))
    return { stage, backend, cacheLookups: done, sampledPeakHeapMiB: peakHeapMiB }
  }
  const phase = (name: string, provider?: AgentProvider) => {
    const now = performance.now(), ms = now - started
    increment(backend ? current.timesMs : globalMs, stage, ms)
    if (stage === 'parse') current.slowestParseMs = Math.max(ms, current.slowestParseMs)
    if (stage === 'load') current.slowestCacheReadMs = Math.max(ms, current.slowestCacheReadMs)
    const changed = backend !== provider
    stage = name
    backend = provider
    if (provider) current = byProvider[provider]
    const key = provider + '.' + name
    if (changed || now - lastProgress >= 1000 || !first.has(key)) {
      first.add(key)
      // 即使某一步超过诊断的硬上限，也有最后一份已完成阶段的计数。
      parentPort!.postMessage({ progress: progress(), partialProfile: { globalMs, byProvider } })
      lastProgress = now
    }
    started = now
  }
  const probe: TpmProbe = {
    phase,
    candidate(bytes, old) {
      current.candidates++
      if (!old) {
        current.recentFiles++
        current.recentBytes += bytes
        current.largestRecentBytes = Math.max(current.largestRecentBytes, bytes)
      }
    },
    missingBindings(count) { current.missingBindings = count },
    cache(outcome, events = 0) {
      if (stage === 'load') done++
      increment(current.cache, outcome)
      if (outcome === 'hit' || outcome === 'batchHit' || outcome === 'memoryHit') current.reusedEvents += events
      if (outcome === 'saved') current.savedEvents += events
    },
    skip(outcome) { increment(current.cache, outcome) },
    prefix(outcome, bytes) {
      increment(current.prefix, outcome)
      if (outcome === 'hit' || outcome === 'memoryHit') current.resumedBytes += bytes
    },
    failure(code) { increment(current.errors, safeCode(code)) },
    sources(sources) {
      for (const p of AGENT_PROVIDERS) byProvider[p].source = sources[p]
    },
  }
  return {
    probe,
    end() {
      phase('done')
      for (const s of Object.values(byProvider)) {
        for (const k of Object.keys(s.timesMs)) s.timesMs[k] = rounded(s.timesMs[k])
        s.slowestParseMs = rounded(s.slowestParseMs)
        s.slowestCacheReadMs = rounded(s.slowestCacheReadMs)
      }
      for (const k of Object.keys(globalMs)) globalMs[k] = rounded(globalMs[k])
      return { globalMs, byProvider }
    },
  }
}

export async function profileWorker(input: TpmInput, memory?: TpmMemory) {
  const port = parentPort!
  const trace = profiler()
  try {
    const catalog = input.priceFile ? cachedCatalog(input.priceFile) : undefined
    const report = await scanTpm(input.roots!, input.asOf, catalog, input.scope, input.sessions, input.cacheDir, trace.probe, memory)
    port.postMessage({ report, profile: trace.end(), catalogLoaded: !!catalog })
  } catch (error) {
    port.postMessage({ failed: true, category: failure(error), profile: trace.end() })
  } finally { if (!memory) port.close() }
}
