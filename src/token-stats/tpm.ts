import type { AgentProcessEventMap, AgentProvider } from '../agent-process'

/** 按连续时长回看，与时区、自然日和夏令时无关。 */
export const TPM_MINUTES = [10, 60, 24 * 60, 7 * 24 * 60] as const
export const TPM_HISTORY_MS = TPM_MINUTES[3] * 60_000
export const SESSION_TPM_MS = TPM_MINUTES[0] * 60_000
export const DEVICE_TPM_WAIT_MS = 4_000
export const GROUP_TPM_WAIT_MS = 2_000
export type TpmRates = [number, number, number, number]

export interface TpmSnapshot {
  asOf: number
  total: TpmRates
  models: { model: string; rates: TpmRates }[]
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

/** Codex 和 DSH 的原生子任务 ID 就是各自的历史会话 ID。Claude 子记录随父目录读取，
 * agy 的 task_id 是工具调用 ID，不能当成会话 ID。 */
export function subagentSessionId(provider: AgentProvider, event: AgentProcessEventMap['bg_task_started']): string | null {
  if ((provider === 'codex' && event.task_type === 'local_agent') || (provider === 'dsh' && event.task_type === 'agent')) {
    return typeof event.task_id === 'string' && event.task_id.trim() ? event.task_id : null
  }
  return null
}

/** 面板可以先返回。读数超时只影响这一栏，后台扫描仍可供下一次刷新使用。 */
export async function tpmWithin<T>(read: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('TPM timeout')), timeoutMs)
      }),
    ])
  } finally { clearTimeout(timer) }
}

/** 键为从快照时刻向前数的分钟序号，只有实际消耗过 Token 的分钟才有记录。 */
type TokensByMinute = Map<number, number>

function activeRates(usage: TokensByMinute): TpmRates {
  const rates: TpmRates = [0, 0, 0, 0]
  for (const [i, minutes] of TPM_MINUTES.entries()) {
    let tokens = 0, active = 0
    for (const [minute, count] of usage) {
      if (minute >= minutes) continue
      tokens += count
      active++
    }
    if (active) rates[i] = tokens / active
  }
  return rates
}

/** 只收已去重的单次用量。同一模型跨账号、后端合计，按各自有用量的分钟计算均值。 */
export class TpmCounter {
  private readonly counts = new Map<string, TokensByMinute>()

  constructor(readonly asOf: number) {}

  add(at: number, model: string, tokens: number): void {
    const age = this.asOf - at
    if (!(age >= 0 && age < TPM_HISTORY_MS) || !Number.isSafeInteger(tokens) || tokens <= 0) return
    const minute = Math.floor(age / 60_000)
    let usage = this.counts.get(model)
    if (!usage) this.counts.set(model, usage = new Map())
    usage.set(minute, (usage.get(minute) ?? 0) + tokens)
  }

  snapshot(partial = false): TpmSnapshot {
    // 并发时累加所有用量，同一分钟在总计的分母里只算一次。
    const combined: TokensByMinute = new Map()
    const models = Array.from(this.counts, ([model, usage]) => {
      for (const [minute, count] of usage) combined.set(minute, (combined.get(minute) ?? 0) + count)
      return { model, rates: activeRates(usage) }
    })
    // 最近正在使用的模型在前，短窗口相同时按较长窗口排序。
    models.sort((a, b) => {
      for (let i = 0; i < TPM_MINUTES.length; i++) {
        if (a.rates[i] !== b.rates[i]) return b.rates[i] - a.rates[i]
      }
      return a.model.localeCompare(b.model)
    })
    return { asOf: this.asOf, total: activeRates(combined), models, partial }
  }
}
