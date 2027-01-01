import { performance } from 'node:perf_hooks'
import { Worker } from 'node:worker_threads'
import { tokenStatsPanelPath } from '../../src/paths'
import { digest } from '../../src/token-stats/archive'
import { PanelTpmCache } from '../../src/token-stats/panel-cache'
import type { DeviceTpmWorker } from '../../src/token-stats/device-worker'
import { sharedTpmScan, type TpmInput } from '../../src/token-stats/scan'
import { DEVICE_TPM_WAIT_MS, GROUP_TPM_WAIT_MS, formatTps, tpmWithin, type TpmScanResult } from '../../src/token-stats/tpm'
import { failure, rounded, summary } from './profile'

export interface Run {
  name: string
  waitMs: number
  hardLimitMs: number
  outcome: 'running' | 'complete' | 'workerError' | 'hardLimit'
  panel?: string
  onlineMs?: number
  reportMs?: number
  exitMs?: number
  freshMs?: number
  workerReused?: boolean
  exitCode?: number
  progress?: { stage: string; backend?: string; cacheLookups: number; sampledPeakHeapMiB: number }
  progressAtLimit?: Run['progress']
  panelMs?: number
  snapshotReadMs?: number
  snapshotAgeMs?: number
  snapshotTps?: number[]
  sharedInFlight?: boolean
  lateReused?: boolean
  lateRefreshMs?: number
  lateRefreshStartedNewWorker?: boolean
  result?: ReturnType<typeof summary>
  profile?: unknown
  catalogLoaded?: boolean
  error?: string
}

function runWorker(input: TpmInput, row: Run, installed?: string, device?: DeviceTpmWorker) {
  const start = performance.now()
  const elapsed = () => rounded(performance.now() - start)
  if (device && !input.scope && !installed) {
    return device.scan(input, {
      timeoutMs: row.hardLimitMs,
      start: reused => { row.workerReused = reused },
      online: () => { row.onlineMs = elapsed() },
      message(message) {
        if (message.progress) {
          row.progress = message.progress
          row.profile = message.partialProfile
        } else {
          row.reportMs = elapsed()
          row.profile = message.profile
          row.catalogLoaded = message.catalogLoaded
          if (message.failed) row.error = message.category ?? 'noReport'
        }
      },
    }).then(result => {
      row.freshMs = elapsed()
      row.result = summary(result)
      row.outcome = 'complete'
      return result
    }, error => {
      row.outcome = elapsed() >= row.hardLimitMs ? 'hardLimit' : 'workerError'
      row.error ??= row.outcome
      throw error
    })
  }
  return new Promise<TpmScanResult | null>((resolve, reject) => {
    let result: TpmScanResult | null | undefined
    // 和 runScan 一样等 exit，单独记录消息先到了、线程却还没退出的时间。
    const worker = new Worker(installed ?? new URL(import.meta.url), {
      workerData: input, stdout: true, stderr: true, execArgv: [],
    })
    // Bun 的 node:worker_threads 不提供这两个流。
    worker.stdout?.resume()
    worker.stderr?.resume()
    worker.once('online', () => { row.onlineMs = elapsed() })
    worker.on('message', message => {
      if (message.progress) {
        if (!installed) {
          row.progress = message.progress
          row.profile = message.partialProfile
        }
        return
      }
      row.reportMs = elapsed()
      if (!installed) {
        row.profile = message.profile
        row.catalogLoaded = message.catalogLoaded
      }
      if (message.failed || message.report === undefined) {
        row.error = !installed && message.category || 'noReport'
        return
      }
      result = message.report
    })
    worker.once('error', error => { row.error = failure(error) })
    const timer = setTimeout(() => {
      row.outcome = 'hardLimit'
      row.error = 'hardLimit'
      // 只终止本次诊断创建的线程，与真实 daemon 进程无关。
      void worker.terminate()
    }, row.hardLimitMs)
    worker.once('exit', code => {
      clearTimeout(timer)
      row.exitMs = elapsed()
      row.freshMs = row.exitMs
      row.exitCode = code
      if (row.error || code !== 0 || result === undefined) {
        if (row.outcome !== 'hardLimit') row.outcome = 'workerError'
        row.error ??= 'noReport'
        reject(new Error('scan failed'))
        return
      }
      row.outcome = 'complete'
      row.result = summary(result, !!installed)
      resolve(result)
    })
  })
}

/** 面板快照与完整重算分开计时。即使已有快照也要用新截止时间真实计算，不能将读快照计作重算。
 * 与线上一致，本机连续查询复用同一线程；群里若命中一次性迟到结果，再读一次。 */
export async function measure(
  name: string, input: TpmInput, runs: Run[], deadline: number, save: () => void,
  installed?: string, warm = true, device?: DeviceTpmWorker,
) {
  const waitMs = input.scope ? GROUP_TPM_WAIT_MS : DEVICE_TPM_WAIT_MS
  const maxMs = input.scope ? 45_000 : 120_000
  const file = !input.scope && !installed && input.cacheDir ? tokenStatsPanelPath(input.cacheDir) : undefined
  const source = digest(JSON.stringify(input.roots))
  const scope = digest(JSON.stringify(input.sessions ?? []))
  let last: Run | undefined, next = name
  const scan = sharedTpmScan(input.scope ? waitMs : null, data => {
    const hardLimitMs = Math.max(1, Math.floor(Math.min(maxMs, deadline - performance.now())))
    const row: Run = { name: next, waitMs, hardLimitMs, outcome: 'running' }
    last = row
    runs.push(row)
    const pending = runWorker(data, row, installed, device)
    return pending.catch(error => {
      if (row.outcome === 'running') { row.outcome = 'workerError'; row.error = failure(error) }
      throw error
    })
  })
  for (let pass = 0; pass < (warm ? 2 : 1); pass++) {
    if (performance.now() >= deadline) return
    if (pass) next = name + '.warm'
    const before: Run | undefined = last
    let start = performance.now()
    // 每次重新打开磁盘快照，连同进程重启后的读取成本一起测。线上同一进程只需查内存。
    const cache = file ? new PanelTpmCache(file) : undefined
    const cached = cache?.read(source, scope, Date.now())
    const readMs = performance.now() - start
    const read = () => scan({ ...input, asOf: Date.now() })
    let job = read()
    if (before && before === last) {
      const cached = await job
      before.lateRefreshMs = rounded(performance.now() - start)
      before.lateReused = cached != null
      start = performance.now()
      job = read()
      before.lateRefreshStartedNewWorker = last !== before
    } else if (before) before.lateReused = false
    const row = last!
    row.sharedInFlight = read() === job
    if (cached) {
      row.panel = 'cached'
      row.panelMs = row.snapshotReadMs = Math.round(readMs * 1000) / 1000
      row.snapshotAgeMs = Date.now() - cached.asOf
      row.snapshotTps = summary(cached).tps10m1h1d
      console.log('  读取上次 tps 用时 ' + row.panelMs + ' ms  ' + row.snapshotTps?.map(formatTps).join(' / ') + '。后台重算单独计时。')
    } else {
      try {
        const panel = await tpmWithin(() => job, waitMs)
        row.panel = !panel ? 'MISS' : panel.partial ? 'partial' : 'ok'
      } catch (error) {
        row.panel = (error as Error).message === 'tps timeout' ? (input.scope || installed ? 'timeout' : 'pending') : 'workerError'
        row.progressAtLimit = row.progress
      }
      row.panelMs = rounded(performance.now() - start)
    }
    if (row.panel === 'timeout' || row.panel === 'pending') {
      console.log('  达到面板等待上限，继续测量后台扫描。')
      save()
    }
    const result = await job.catch(() => undefined)
    if (result) cache?.save(source, scope, result)
    save()
    console.log('  ' + row.name + '  计算新值 ' + (row.freshMs ?? '—') + ' ms  面板 ' + row.panel
      + '  最终 ' + (row.result?.status ?? row.error))
    if (row.outcome !== 'complete') break
  }
}
