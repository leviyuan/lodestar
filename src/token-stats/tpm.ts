import type { AgentProcessEventMap, AgentProvider } from '../agent-process'

/** 按连续时长回看，与时区、自然日和夏令时无关。 */
export const TPM_MINUTES = [10, 60, 24 * 60, 7 * 24 * 60] as const
const WINDOWS_MS = TPM_MINUTES.map(minutes => minutes * 60_000)
export const TPM_HISTORY_MS = TPM_MINUTES[3] * 60_000
export const SESSION_TPM_MS = TPM_MINUTES[0] * 60_000
// 已有快照直接读取。没有快照时，历史读取最多占用首屏一秒，给面板其他部分留出时间。
export const DEVICE_TPM_WAIT_MS = 1_000
export const DEVICE_TPM_FRESH_MS = 1_000
export const GROUP_TPM_WAIT_MS = 2_000
type WindowCounts = [number, number, number, number]
export type TpmRates = WindowCounts

/** 仅展示时舍入。每个数最多三位数字，进位到 1000 时改用下一档单位。 */
export function formatTps(value: number): string {
  if (!Number.isFinite(value) || value < 0) return 'MISS'
  if (value === 0) return '0'
  if (value < 0.1) return '＜0.1'
  for (const unit of ['', 'K', 'M', 'G', 'T', 'P', 'E']) {
    const rounded = value < 100 ? Math.round(value * 10) / 10 : Math.round(value)
    if (rounded < 1000) return rounded + unit
    value /= 1000
  }
  return 'MISS'
}

export interface TpmSnapshot {
  asOf: number
  total: TpmRates
  models: { model: string; rates: TpmRates }[]
  /** 按原生后端分别汇总。同名模型可跨后端，不能从模型榜推算。 */
  providers?: { provider: AgentProvider; rates: TpmRates | null; partial: boolean }[]
  /** 展示窗口包含没有逐次时间的 Claude 会话结算差额。 */
  claudeBalance?: boolean
  cacheSaveFailed?: boolean
  /** 有历史读取失败或用量格式异常，仅汇总了可读记录。 */
  partial: boolean
}

/** 活跃项目只列最近 10 分钟内的每秒输出均值，包含归属于这个会话的子 Agent。 */
export interface SessionTpm {
  rate: number
  partial: boolean
}

/** Worker 只按请求顺序返回数值。会话对象与对应关系始终留在主线程。 */
export interface TpmScanResult extends TpmSnapshot {
  sessions?: (SessionTpm | null)[]
}

export interface TpmSession {
  readonly sessionName: string
  readonly chatId: string
}

export interface PanelTpm {
  device: TpmSnapshot
  sessions: ReadonlyMap<TpmSession, SessionTpm | null>
}

export interface PanelTpmReader {
  (running: readonly TpmSession[]): Promise<PanelTpm | null>
  cached?(running: readonly TpmSession[]): PanelTpm | null
}

/** Codex 和 DSH 的原生子任务 ID 就是各自的历史会话 ID。Claude 子记录随父目录读取，
 * agy 的 task_id 是工具调用 ID，不能当成会话 ID。 */
export function subagentSessionId(provider: AgentProvider, event: AgentProcessEventMap['bg_task_started']): string | null {
  if ((provider === 'codex' && event.task_type === 'local_agent') || (provider === 'dsh' && event.task_type === 'agent')) {
    return typeof event.task_id === 'string' && event.task_id.trim() ? event.task_id : null
  }
  return null
}

/** 区分面板等不及和 Worker 本身读取失败，只有前者还会有迟到的结果。 */
export class TpmTimeout extends Error {
  constructor() { super('tps timeout') }
}

/** 面板可以先返回。读数超时只影响这一栏，后台扫描仍可供原卡补写或下一次刷新使用。 */
export async function tpmWithin<T>(read: () => Promise<T>, timeoutMs: number, background = false): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TpmTimeout()), timeoutMs)
        if (background) timer.unref()
      }),
    ])
  } finally { clearTimeout(timer) }
}

function countsFor<K>(rows: Map<K, WindowCounts>, key: K): WindowCounts {
  let counts = rows.get(key)
  if (!counts) rows.set(key, counts = [0, 0, 0, 0])
  return counts
}

/** 所有速率都用同一统计范围的活跃秒数。请求可能并发、跨窗口或由不同文件乱序上报。 */
export class TpsCounter {
  private readonly intervals: [number, number][] = []
  private measured?: WindowCounts
  private readonly total: WindowCounts = [0, 0, 0, 0]
  private readonly byModel = new Map<string, WindowCounts>()
  private readonly byProvider = new Map<AgentProvider, WindowCounts>()
  private claudeBalance = false

  constructor(readonly asOf: number) {}

  add(at: number, model: string, output: number, provider?: AgentProvider,
    startedAt?: number, adjustment = false, since = 0): void {
    const age = this.asOf - at
    if (!(age >= 0 && age < TPM_HISTORY_MS) || !Number.isSafeInteger(output) || output <= 0 || at < since) return
    // 有起止时间时保留毫秒。只有上报点的历史沿截止时刻向前分秒，同一秒只占一次。
    const timed = startedAt != null && Number.isSafeInteger(startedAt) && startedAt >= 0 && startedAt < at
    const end = timed ? at : this.asOf - Math.floor(age / 1000) * 1000
    const start = timed ? startedAt : end - 1000
    const from = timed ? Math.max(start, since) : start
    if (from >= end) return
    this.intervals.push([from, end])
    this.measured = undefined
    if (adjustment && age < WINDOWS_MS[2]) this.claudeBalance = true
    const modelTokens = countsFor(this.byModel, model)
    const providerTokens = provider && countsFor(this.byProvider, provider)
    for (let i = 0; i < WINDOWS_MS.length; i++) {
      const left = this.asOf - WINDOWS_MS[i]
      if (at <= left) continue
      // 跨过窗口左边界或群接手时间时，输出与时长一起裁剪，避免窗口里只剩几毫秒却记入整笔输出。
      const overlap = end - Math.max(from, left)
      const tokens = overlap === end - start ? output : output * (overlap / (end - start))
      this.total[i] += tokens
      modelTokens[i] += tokens
      if (providerTokens) providerTokens[i] += tokens
    }
  }

  /** 按开始时间排序后只累加尚未覆盖的区间。每次快照仅合并一次，所有行共享结果。 */
  private activeMs(): WindowCounts {
    if (this.measured) return this.measured
    const ms: WindowCounts = [0, 0, 0, 0]
    let through = this.asOf - TPM_HISTORY_MS
    this.intervals.sort((a, b) => a[0] - b[0])
    for (const [start, end] of this.intervals) {
      if (end <= through) continue
      const left = Math.max(through, start)
      for (let i = 0; i < WINDOWS_MS.length; i++) {
        ms[i] += Math.max(0, end - Math.max(left, this.asOf - WINDOWS_MS[i]))
      }
      through = end
    }
    return this.measured = ms
  }

  private ratesFor(tokens?: WindowCounts): TpmRates {
    const rates: TpmRates = [0, 0, 0, 0]
    if (!tokens) return rates
    const ms = this.activeMs()
    for (let i = 0; i < WINDOWS_MS.length; i++) {
      if (ms[i]) rates[i] = tokens[i] * 1000 / ms[i]
    }
    return rates
  }

  providerRates(provider: AgentProvider): TpmRates {
    return this.ratesFor(this.byProvider.get(provider))
  }

  snapshot(partial = false): TpmSnapshot {
    const models = Array.from(this.byModel, ([model, tokens]) => ({ model, rates: this.ratesFor(tokens) }))
    // 最近正在使用的模型在前，短窗口相同时按较长窗口排序。
    models.sort((a, b) => {
      for (let i = 0; i < TPM_MINUTES.length; i++) {
        if (a.rates[i] !== b.rates[i]) return b.rates[i] - a.rates[i]
      }
      return a.model.localeCompare(b.model)
    })
    return { asOf: this.asOf, total: this.ratesFor(this.total), models, partial,
      ...(this.claudeBalance ? { claudeBalance: true } : {}) }
  }
}
