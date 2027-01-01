import { Worker } from 'node:worker_threads'
import { TOKEN_STATS_DIR, TOKEN_STATS_PRICES_FILE } from '../paths'
import { forwardUnreadableStateNotices } from '../state-store'
import type { HistoryRoots } from './history'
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

export type Scan = (asOf: number) => Promise<TokenReport>

export function runScan(input: TpmInput): Promise<TpmScanResult | null>
export function runScan(input: ScanInput): Promise<TokenReport>
export function runScan(input: ScanInput | TpmInput): Promise<TokenReport | TpmScanResult | null> {
  return new Promise((resolve, reject) => {
    const url = new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './token-stats-worker.js', import.meta.url)
    const worker = new Worker(url, { workerData: input.kind === 'tpm' ? { ...input, rateUnit: 'tps' } : input })
    let report: TokenReport | TpmScanResult | null | undefined
    const fail = () => reject(new Error('历史统计线程未返回报告'))
    worker.on('message', message => {
      if (message.notices?.length) forwardUnreadableStateNotices(message.notices)
      if (message.report || (input.kind === 'tpm' && message.report === null)) report = message.report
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

/** 同一范围共用在途扫描。群里把迟到结果留给下一次 hi，保留原统计时刻，只用一次。
 * 单聊已单独保存可展示的读数，传 null 防止后台刷新又取到上次结果。 */
export function sharedTpmScan(waitMs: number | null, scan: (input: TpmInput) => Promise<TpmScanResult | null> = runScan) {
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
      if (pending === job && result && waitMs !== null && Date.now() - now >= waitMs) late = { result, until: Date.now() + 60_000 }
      return result
    }).finally(() => { if (pending === job) pending = undefined })
    return pending = job
  }
}

/** 多人同时点击只扫一遍，由唯一的工作线程更新归档。投递彼此独立，不持久化 HTML。 */
export function deviceScan(codexHome?: string, claudeConfig?: string | (() => string[])): Scan {
  let pending: Promise<TokenReport> | undefined
  return asOf => pending ??= runScan({
    asOf, codexHome, claudeConfig: typeof claudeConfig === 'function' ? claudeConfig() : claudeConfig,
    archiveDir: TOKEN_STATS_DIR, priceFile: TOKEN_STATS_PRICES_FILE,
  }).finally(() => { pending = undefined })
}
