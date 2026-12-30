import { Worker } from 'node:worker_threads'
import { TOKEN_STATS_DIR, TOKEN_STATS_PRICES_FILE } from '../paths'
import { forwardUnreadableStateNotices } from '../state-store'
import type { HistoryRoots, ScanProgress } from './history'
import type { TokenReport } from './report'

export interface ScanInput {
  asOf: number
  codexHome?: string
  claudeConfig?: string
  roots?: HistoryRoots
  archiveDir?: string
  priceFile?: string
}

type Listener = (progress: ScanProgress) => void
export type Scan = (asOf: number, progress: Listener) => Promise<TokenReport>

export function runScan(input: ScanInput, onProgress: Listener): Promise<TokenReport> {
  return new Promise((resolve, reject) => {
    const url = new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './token-stats-worker.js', import.meta.url)
    const worker = new Worker(url, { workerData: input })
    let report: TokenReport | undefined
    const fail = () => reject(new Error('历史统计线程未返回报告'))
    worker.on('message', message => {
      if (message.notices?.length) forwardUnreadableStateNotices(message.notices)
      if (message.progress) onProgress(message.progress)
      else if (message.report) report = message.report
      else fail()
    })
    worker.once('error', fail)
    // Worker 交出报告后还要释放原生资源，退出才是本次扫描真正完成的边界。
    worker.once('exit', code => {
      if (code === 0 && report) resolve(report)
      else fail()
    })
  })
}

/** 多人同时点击只扫一遍，由唯一的工作线程更新归档。投递彼此独立，不持久化 HTML。 */
export function deviceScan(codexHome?: string, claudeConfig?: string): Scan {
  const listeners = new Set<Listener>()
  let pending: Promise<TokenReport> | undefined
  return async (asOf, progress) => {
    listeners.add(progress)
    try {
      pending ??= runScan({ asOf, codexHome, claudeConfig, archiveDir: TOKEN_STATS_DIR, priceFile: TOKEN_STATS_PRICES_FILE }, p => {
        for (const listener of listeners) listener(p)
      }).finally(() => { pending = undefined })
      return await pending
    } finally { listeners.delete(progress) }
  }
}
