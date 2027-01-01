import { Worker } from 'node:worker_threads'
import { TOKEN_STATS_DIR, TOKEN_STATS_PRICES_FILE } from '../paths'
import { forwardUnreadableStateNotices } from '../state-store'
import type { HistoryRoots, ScanProgress } from './history'
import type { TpmScope } from './group'
import type { TokenReport } from './report'
import type { TpmScanResult } from './tpm'

export interface ScanInput {
  kind?: 'report'
  asOf: number
  codexHome?: string
  claudeConfig?: string | string[]
  roots?: HistoryRoots
  archiveDir?: string
  cacheDir?: string
  priceFile?: string
}
export type TpmInput = Omit<ScanInput, 'kind' | 'archiveDir'> & { kind: 'tpm' } & (
  | { scope: TpmScope; sessions?: never }
  | { scope?: never; sessions?: TpmScope[] }
)

type Listener = (progress: ScanProgress) => void
export type Scan = (asOf: number, progress: Listener) => Promise<TokenReport>

export function runScan(input: TpmInput): Promise<TpmScanResult | null>
export function runScan(input: ScanInput, onProgress: Listener): Promise<TokenReport>
export function runScan(input: ScanInput | TpmInput, onProgress?: Listener): Promise<TokenReport | TpmScanResult | null> {
  return new Promise((resolve, reject) => {
    const url = new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './token-stats-worker.js', import.meta.url)
    const worker = new Worker(url, { workerData: input })
    let report: TokenReport | TpmScanResult | null | undefined
    const fail = () => reject(new Error('历史统计线程未返回报告'))
    worker.on('message', message => {
      if (message.notices?.length) forwardUnreadableStateNotices(message.notices)
      if (message.progress) onProgress?.(message.progress)
      else if (message.report || (input.kind === 'tpm' && message.report === null)) report = message.report
      else fail()
    })
    worker.once('error', fail)
    // Worker 交出报告后还要释放原生资源，退出才是本次扫描真正完成的边界。
    worker.once('exit', code => {
      if (code === 0 && report !== undefined) resolve(report)
      else fail()
    })
  })
}

/** 同一范围共用在途扫描。慢于面板等待期限的结果留给下一次刷新，避免大目录每次都只见 MISS。
 * 只复用一次且保留原统计时刻。正常读完的结果不缓存，刷新能立即反映新用量。 */
export function sharedTpmScan(waitMs: number, scan: (input: TpmInput) => Promise<TpmScanResult | null> = runScan) {
  let scopeKey: string | undefined
  let pending: Promise<TpmScanResult | null> | undefined
  let late: { result: TpmScanResult; until: number } | undefined
  return (input: TpmInput): Promise<TpmScanResult | null> => {
    const key = JSON.stringify([input.scope, input.sessions, input.codexHome, input.claudeConfig, input.roots, input.priceFile, input.cacheDir])
    if (scopeKey !== key) {
      scopeKey = key
      pending = undefined
      late = undefined
    }
    if (pending) return pending
    const now = Date.now()
    const previous = late
    late = undefined
    if (previous && now <= previous.until && now >= previous.result.asOf) return Promise.resolve(previous.result)
    const job = scan(input).then(result => {
      if (pending === job && result && Date.now() - now >= waitMs) late = { result, until: Date.now() + 60_000 }
      return result
    }).finally(() => { if (pending === job) pending = undefined })
    return pending = job
  }
}

/** 多人同时点击只扫一遍，由唯一的工作线程更新归档。投递彼此独立，不持久化 HTML。 */
export function deviceScan(codexHome?: string, claudeConfig?: string | (() => string[])): Scan {
  const listeners = new Set<Listener>()
  let pending: Promise<TokenReport> | undefined
  return async (asOf, progress) => {
    listeners.add(progress)
    try {
      pending ??= runScan({ asOf, codexHome, claudeConfig: typeof claudeConfig === 'function' ? claudeConfig() : claudeConfig,
        archiveDir: TOKEN_STATS_DIR, priceFile: TOKEN_STATS_PRICES_FILE }, p => {
        for (const listener of listeners) listener(p)
      }).finally(() => { pending = undefined })
      return await pending
    } finally { listeners.delete(progress) }
  }
}
