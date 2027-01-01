import { Worker } from 'node:worker_threads'
import { forwardUnreadableStateNotices } from '../state-store'
import type { TpmInput } from './scan'
import type { TpmScanResult } from './tpm'

interface Measure {
  timeoutMs?: number
  start?(reused: boolean): void
  online?(): void
  message?(message: any): void
}

/** 仅本机 tps 的连续查询复用线程。每笔重新发现历史、核对文件并计算到新的截止时刻。
 * 请求串行，返回时数据库和文件均已关闭。空闲释放，不轮询，不影响宿主退出。 */
export class DeviceTpmWorker {
  private worker?: Worker
  private timer?: ReturnType<typeof setTimeout>
  private tail: Promise<void> = Promise.resolve()
  private source?: string

  constructor(
    private readonly url = new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './token-stats-worker.js', import.meta.url),
    private readonly idleMs = 10 * 60_000,
  ) {}

  scan(input: TpmInput, measure?: Measure): Promise<TpmScanResult | null> {
    if (input.scope) return Promise.reject(new Error('group scan requires a separate worker'))
    const run = this.tail.then(() => this.request(input, measure))
    this.tail = run.then(() => {}, () => {})
    return run
  }

  private async request(input: TpmInput, measure?: Measure): Promise<TpmScanResult | null> {
    const source = JSON.stringify([input.codexHome, input.claudeConfig, input.roots, input.cacheDir, input.priceFile,
      process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR, process.env.DSH_HOME, process.env.HOME, process.env.USERPROFILE,
      process.env.LODESTAR_DATA_DIR, process.env.XDG_DATA_HOME])
    if (this.worker && source !== this.source) await this.close()
    clearTimeout(this.timer)
    measure?.start?.(!!this.worker)
    if (!this.worker) {
      // 线程只通过 postMessage 返回结果。不要 resume 这两个流，Node 会给内部通信端口
      // 再持有引用，导致下面的 unref 无法让空闲进程正常退出。
      const created = new Worker(this.url, { workerData: { kind: 'device-tpm', rateUnit: 'tps' }, stdout: true, stderr: true })
      this.worker = created
      this.source = source
      const retired = () => {
        if (this.worker !== created) return
        this.worker = undefined
        clearTimeout(this.timer)
      }
      created.once('error', retired)
      created.once('exit', retired)
      if (measure?.online) created.once('online', measure.online)
    }
    const worker = this.worker
    worker.ref()
    try {
      return await new Promise<TpmScanResult | null>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timeout)
          worker.off('message', receive)
          worker.off('error', fail)
          worker.off('exit', fail)
        }
        const fail = () => {
          cleanup()
          reject(new Error('本机 tps 线程未返回结果'))
        }
        const receive = (message: any) => {
          measure?.message?.(message)
          if (message.progress) return
          if (message.notices?.length) forwardUnreadableStateNotices(message.notices)
          if (message.failed || message.report === undefined) { fail(); return }
          cleanup()
          resolve(message.report)
        }
        const timeout = setTimeout(() => {
          cleanup()
          reject(new Error('device tps worker timeout'))
        }, measure?.timeoutMs ?? 5 * 60_000)
        worker.on('message', receive)
        worker.once('error', fail)
        worker.once('exit', fail)
        try { worker.postMessage(input) } catch { fail() }
      })
    } catch (error) {
      if (this.worker === worker) await this.close()
      throw error
    } finally {
      if (this.worker === worker) {
        worker.unref()
        this.timer = setTimeout(() => { void this.close() }, this.idleMs)
        this.timer.unref()
      }
    }
  }

  async close(): Promise<void> {
    clearTimeout(this.timer)
    const worker = this.worker
    this.worker = undefined
    this.source = undefined
    if (worker) await worker.terminate()
  }
}
