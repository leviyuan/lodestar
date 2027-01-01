import { digest } from './archive'
import { modelPrice } from './pricing'
import { eventDigests, totalTokens, validTokens, type TokenEvent, type Tokens } from './report'

const fields = ['input', 'read', 'write', 'output'] as const
type Usage = Tokens & { model: string; catalogKey?: string }
export interface ClaudeCheckpoint {
  at: number
  start: number
  through: number
  totals: Map<string, Usage>
}

interface Gap {
  at: number
  from: number
  amount: Usage
}

function modelName(model: unknown): string {
  return typeof model === 'string' ? model.trim().toLowerCase().replace(/^claude:/, '').replace(/\[1m\]$/, '') : ''
}

/** 前缀缓存不保存原生型号，和原件用同一套规范化规则比较。 */
export function settlementKey(event: TokenEvent): string | undefined {
  if (event.settlementKey !== undefined) return event.settlementKey ?? undefined
  const name = modelName(event.model)
  return name ? digest(name) : undefined
}

function empty(model: string): Usage {
  return { model, input: 0, read: 0, write: 0, longWrite: 0, output: 0, reasoning: null }
}

function accumulate(rows: Map<string, Usage>, model: string, usage: Tokens): void {
  const row = rows.get(model) ?? empty(model)
  for (const k of fields) row[k] += usage[k]
  row.longWrite += usage.longWrite
  if (usage.reasoning != null && Number.isSafeInteger(usage.reasoning) && usage.reasoning >= 0
    && usage.reasoning <= usage.output) row.reasoning = (row.reasoning ?? 0) + usage.reasoning
  rows.set(model, row)
}

/** 逐分量核对。不同来源若对缓存的拆分不一致，不能只取正差，造成一次输入算两遍。 */
function difference(total: Usage, known: Usage): Usage | undefined {
  const rest = empty(total.model)
  if (total.catalogKey) rest.catalogKey = total.catalogKey
  for (const k of fields) {
    rest[k] = total[k] - known[k]
    if (rest[k] < 0) return
  }
  rest.longWrite = Math.min(rest.write, Math.max(0, total.longWrite - known.longWrite))
  if (total.reasoning != null) {
    const n = total.reasoning - (known.reasoning ?? 0)
    if (n >= 0 && n <= rest.output) rest.reasoning = n
  }
  return rest
}

/** Claude 的 cost-state 是主会话连同子代理的累计值。一个原生会话的所有文件都读完，
 * 才能判断还有哪些用量没有出现在 assistant 明细里。只在 Worker 内保留原生标识。 */
export class ClaudeSettlement {
  private readonly checkpoints: ClaudeCheckpoint[] = []
  private readonly names = new Map<string, { id: string; model: string; catalogKey?: string }>()
  private readonly details = new Map<string, { event: TokenEvent; child: boolean }>()
  private readonly frames = new Set<string>()
  private uncertain = false

  constructor(private readonly session: string, readonly indexed = false) {}

  detail(event: TokenEvent, child: boolean): void {
    if (!validTokens(event) || !Number.isFinite(event.at)) { this.uncertain = true; return }
    const { keyDigest: key, frameDigest: frame } = eventDigests('claude', event)
    const old = this.details.get(key)?.event
    if (old && (!old.interim || event.interim && totalTokens(event) <= totalTokens(old))) return
    if (frame && this.frames.has(frame)) return
    if (!event.interim && frame) this.frames.add(frame)
    this.details.set(key, { event, child })
  }

  /** 仅单聊 Worker 复用解析过的检查点。型号按原生名称的指纹对应，显示只用公开名。
   * 原件会话标识在第一次解析时已经核对，不交给跨次读取的内存索引。 */
  restore(checkpoints: readonly ClaudeCheckpoint[]): void {
    for (const point of checkpoints) this.checkpoints.push(point)
  }

  checkpoint(entry: Record<string, any>, lastResponse: number | undefined, asOf: number): ClaudeCheckpoint | undefined {
    // fork 可能带着父会话的结算记录，不能交给新的会话再补一遍。
    if (entry.sessionId !== this.session || !entry.modelUsage || typeof entry.modelUsage !== 'object') return
    const start = entry.startTime
    const timestamp = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : entry.timestamp
    // totalDuration 在 resume 后可以扣除离线时间，startTime + totalDuration 不能当作实际调用时刻。
    const at = Number.isSafeInteger(timestamp) ? timestamp : lastResponse
    if (at == null || !Number.isSafeInteger(at) || at > asOf || !Number.isSafeInteger(start) || start < 0 || start > at) return
    const totals = new Map<string, Usage>()
    for (const [name, value] of Object.entries(entry.modelUsage)) {
      const u = value as Record<string, number> | null
      const model = modelName(name)
      if (!model || !u) { this.uncertain = true; return }
      const longWrite = u.cacheCreationEphemeral1hInputTokens ?? 0
      const usage = {
        input: u.inputTokens, read: u.cacheReadInputTokens ?? 0,
        write: u.cacheCreationInputTokens ?? longWrite + (u.cacheCreationEphemeral5mInputTokens ?? 0),
        longWrite, output: u.outputTokens,
        reasoning: u.thinkingTokens ?? u.reasoningOutputTokens ?? null,
      }
      if (!validTokens(usage)) { this.uncertain = true; return }
      if (this.indexed) {
        let name = this.names.get(model)
        if (!name) {
          const id = digest(model)
          const direct = modelPrice(model, at, usage.input + usage.read + usage.write)
          name = { id, model: direct.model, catalogKey: !direct.price || model.includes('/') ? id : undefined }
          this.names.set(model, name)
        }
        accumulate(totals, name.id, usage)
        const row = totals.get(name.id)!
        row.model = name.model
        row.catalogKey = name.catalogKey
      } else accumulate(totals, model, usage)
    }
    if (!totals.size) return
    // 主线程最后一条回复之后子代理仍可能在跑。时长只用于扩大核对范围，不新增活跃分钟。
    const end = start + entry.totalDuration
    const through = Number.isSafeInteger(end) ? Math.max(at, end) : at
    const point = { start, at, through, totals }
    this.checkpoints.push(point)
    return this.indexed ? point : undefined
  }

  get hasCheckpoints(): boolean { return this.checkpoints.length > 0 }
  get incomplete(): boolean { return this.uncertain }

  /** 按累计差分段，重复落盘的累计快照不再增加用量。 */
  adjustments(): TokenEvent[] {
    if (this.uncertain || !this.checkpoints.length) return []
    const main: TokenEvent[] = [], children: TokenEvent[] = []
    for (const { event, child } of this.details.values()) (child ? children : main).push(event)
    for (const rows of [main, children]) rows.sort((a, b) => a.at - b.at)
    const observed = new Map<string, Usage>()
    const pending = new Set<string>()
    const gaps = new Map<string, Gap[]>()
    const result: TokenEvent[] = []
    const consume = (rows: TokenEvent[], until: number, pos: number) => {
      while (pos < rows.length && rows[pos].at <= until) {
        const event = rows[pos++]
        const model = settlementKey(event)
        if (!model) { this.uncertain = true; continue }
        if (event.interim) pending.add(model)
        accumulate(observed, model, event)
      }
      return pos
    }
    let mainPos = 0, childPos = 0, previous = 0
    for (const { at, start, through, totals } of this.checkpoints.sort((a, b) => a.at - b.at)) {
      mainPos = consume(main, at, mainPos)
      childPos = consume(children, through, childPos)
      if (this.uncertain) return []
      for (const [model, total] of totals) {
        const key = this.indexed ? model : digest(model)
        if (pending.has(key)) continue
        const gap = difference(total, observed.get(key) ?? empty(model))
        if (!gap) continue
        const history = gaps.get(model) ?? []
        history.push({ at, from: Math.max(start, previous), amount: gap })
        gaps.set(model, history)
      }
      previous = at
    }
    // 明细可能比第一次结算更晚落盘。后来的累计值已能对齐时撤回旧差额，
    // 不能把每次读出的正差简单相加，也不能拿不同计量分量互相抵扣。
    for (const [model, history] of gaps) {
      const consistent: Gap[] = []
      for (const gap of history.reverse()) {
        const later = consistent.at(-1)
        if (!later || difference(later.amount, gap.amount)) consistent.push(gap)
      }
      let prior = empty(model)
      for (const { at, from, amount } of consistent.reverse()) {
        const delta = difference(amount, prior)
        if (!delta || !totalTokens(delta)) continue
        prior = amount
        result.push({ ...delta, at, adjustmentFrom: from,
          key: JSON.stringify(['claude-balance', this.session, model, fields.map(k => amount[k])]) })
      }
    }
    return result
  }
}
