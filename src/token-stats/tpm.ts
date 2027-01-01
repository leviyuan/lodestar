import type { AgentProcessEventMap, AgentProvider } from '../agent-process'

/** 按连续时长回看，与时区、自然日和夏令时无关。 */
export const TPM_MINUTES = [10, 60, 24 * 60, 7 * 24 * 60] as const
export const TPM_HISTORY_MS = TPM_MINUTES[3] * 60_000
export const SESSION_TPM_MS = TPM_MINUTES[0] * 60_000
// 已有快照直接读取。没有快照时，历史读取最多占用首屏一秒，给面板其他部分留出时间。
export const DEVICE_TPM_WAIT_MS = 1_000
export const DEVICE_TPM_FRESH_MS = 1_000
export const GROUP_TPM_WAIT_MS = 2_000
type WindowCounts = [number, number, number, number]
export type TpmRates = WindowCounts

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

/** 活跃项目只列最近 10 分钟内的活跃分钟均值，包含归属于这个会话的子 Agent。 */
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
  constructor() { super('TPM timeout') }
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

/** 一个计数器只对应一个统计范围。总计、模型和后端明细共用该范围内各窗口的活跃分钟数。 */
export class TpmCounter {
  private readonly seenMinutes = new Set<number>()
  private readonly activeMinutes: WindowCounts = [0, 0, 0, 0]
  private readonly total: WindowCounts = [0, 0, 0, 0]
  private readonly byModel = new Map<string, WindowCounts>()
  private readonly byProvider = new Map<AgentProvider, WindowCounts>()
  private claudeBalance = false

  constructor(readonly asOf: number) {}

  add(at: number, model: string, tokens: number, provider?: AgentProvider, adjustment = false): void {
    const age = this.asOf - at
    if (!(age >= 0 && age < TPM_HISTORY_MS) || !Number.isSafeInteger(tokens) || tokens <= 0) return
    const minute = Math.floor(age / 60_000)
    if (adjustment && minute < TPM_MINUTES[2]) this.claudeBalance = true
    // asOf 固定，首次遇到该分钟时就能确定它属于哪些窗口。并发请求只累加用量。
    const first = !this.seenMinutes.has(minute)
    if (first) this.seenMinutes.add(minute)
    const modelTokens = countsFor(this.byModel, model)
    const providerTokens = provider && countsFor(this.byProvider, provider)
    for (let i = 0; i < TPM_MINUTES.length; i++) {
      if (minute >= TPM_MINUTES[i]) continue
      if (first) this.activeMinutes[i]++
      this.total[i] += tokens
      modelTokens[i] += tokens
      if (providerTokens) providerTokens[i] += tokens
    }
  }

  private ratesFor(tokens?: WindowCounts): TpmRates {
    const rates: TpmRates = [0, 0, 0, 0]
    if (!tokens) return rates
    for (let i = 0; i < TPM_MINUTES.length; i++) {
      if (this.activeMinutes[i]) rates[i] = tokens[i] / this.activeMinutes[i]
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
