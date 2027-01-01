import type { AgentProvider } from '../agent-process'
import { digest } from './archive'
import type { ClaudePrefix } from './claude-prefix'
import type { ClaudeSettlement } from './claude-settlement'
import { totalTokens, type TokenSink, type TokenEvent, type Tokens } from './report'

type RecordValue = Record<string, any>
type TextProvider = Exclude<AgentProvider, 'agy'>
export interface ClaudeRecord extends TokenEvent {
  final: boolean
  block?: number
  /** null 表示分步明细不完整，保留顶层用量并在报告中提示。 */
  extra?: TokenEvent[] | null
}

function time(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN
}

function before(start: number | undefined, end: number): number | undefined {
  return start != null && Number.isSafeInteger(start) && start >= 0 && start < end ? start : undefined
}

function id(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined
}

function codexTokens(u: RecordValue): Tokens {
  const read = u.cached_input_tokens ?? u.input_tokens_details?.cached_tokens ?? 0
  const split = u.cache_write_input_tokens_details ?? u.input_tokens_details?.cache_write_tokens_details
  const longWrite = split?.ttl_12h_tokens ?? 0
  const write = u.cache_write_input_tokens ?? u.input_tokens_details?.cache_write_tokens
    ?? longWrite + (split?.ttl_30m_tokens ?? 0)
  return {
    input: Number.isSafeInteger(u.input_tokens) ? u.input_tokens - read - write : NaN,
    read, write, longWrite,
    output: u.output_tokens,
    reasoning: u.reasoning_output_tokens ?? u.output_tokens_details?.reasoning_tokens ?? null,
  }
}

function increment(a: Tokens, b: Tokens): Tokens {
  return {
    input: a.input - b.input, read: a.read - b.read, write: a.write - b.write,
    output: a.output - b.output, longWrite: a.longWrite - b.longWrite,
    reasoning: a.reasoning === null || b.reasoning === null ? null : a.reasoning - b.reasoning,
  }
}

function claudeTokens(u: RecordValue): Tokens {
  const longWrite = u.cache_creation?.ephemeral_1h_input_tokens ?? 0
  return {
    input: u.input_tokens, read: u.cache_read_input_tokens ?? 0,
    write: u.cache_creation_input_tokens ?? longWrite + (u.cache_creation?.ephemeral_5m_input_tokens ?? 0),
    longWrite, output: u.output_tokens,
    reasoning: u.output_tokens_details?.thinking_tokens ?? u.reasoning_output_tokens ?? null,
  }
}

// 顶层通常已含所有 message 步骤。只有核对过其余分量后才补独立计费的压缩和顾问调用。
// 每次调用按自己的模型和输入档位计价，不能把压缩前后的输入相加再套用长上下文费率。
function separateCalls(event: ClaudeRecord, iterations: unknown): ClaudeRecord['extra'] {
  if (!Array.isArray(iterations) || !iterations.some(i => i?.type === 'compaction' || i?.type === 'advisor_message')) return
  const extra: TokenEvent[] = []
  const fields = ['input', 'read', 'write', 'longWrite', 'output'] as const
  const main = { input: 0, read: 0, write: 0, longWrite: 0, output: 0 }
  for (const part of iterations) {
    if (!part || typeof part !== 'object') return null
    const tokens = claudeTokens(part)
    if (fields.some(k => !Number.isSafeInteger(tokens[k]) || tokens[k] < 0) || tokens.longWrite > tokens.write) return null
    if (part.type === 'message') {
      for (const k of fields) main[k] += tokens[k]
    } else if (part.type === 'compaction' || part.type === 'advisor_message') {
      const model = part.type === 'advisor_message' ? part.model : event.model
      const index = extra.length
      extra.push({
        ...tokens, at: event.at, startedAt: event.startedAt, model,
        key: JSON.stringify(['iteration', event.key ?? [event.at, event.input, event.read, event.write, event.output], index]),
        frame: event.frame && JSON.stringify([event.frame, index]),
      })
    } else return null
  }
  if (fields.every(k => main[k] === event[k])) return extra
  // 兼容接口可能已经把全部步骤计入顶层，不能在此再加一次。
  for (const part of extra) for (const k of fields) main[k] += part[k]
  return fields.every(k => main[k] === event[k]) ? undefined : null
}

function preferClaudeRecord(next: ClaudeRecord, old: ClaudeRecord): boolean {
  if (next.final !== old.final) return next.final
  const difference = totalTokens(next) - totalTokens(old)
  if (difference !== 0) return difference > 0
  const extra = (next.extra?.length ?? 0) - (old.extra?.length ?? 0)
  if (extra !== 0) return extra > 0
  // Claude 在同一个请求的思考、文字、工具块上可重复写入完全相同的终态用量。
  // 此时按原生块序选最后一条，避免提前退出时间窗口。复制同一块不推进时间。
  return next.final && next.block != null && old.block != null && next.block > old.block
}

/** 每个文件独立维护模型和累计基线。先更新基线，再由 collector 按事件时间过滤跨月文件。 */
export class SessionRecords {
  private model: unknown
  private turn?: string
  private session?: string
  private forkedAt?: number
  private previous?: Tokens
  private codexStart?: number
  private codexEnd?: { start?: number; at: number; total?: number; output?: number }
  private step?: { turn: unknown; step: unknown; at: number }
  private readonly messages = new Map<string, ClaudeRecord>()
  private readonly requests = new Map<string, number>()
  private lastClaudeResponse?: number

  constructor(private readonly provider: TextProvider, private readonly collector: TokenSink,
    private readonly settlement?: ClaudeSettlement, private readonly child = false, private readonly prefix?: ClaudePrefix) {}

  /** 断点里的请求先回到合并表。尾部新到的终态、相同用量的更晚块仍可替换旧记录。 */
  resumeClaude(size: number): number {
    const saved = this.prefix?.load(this.settlement)
    if (!saved) return 0
    this.lastClaudeResponse = saved.lastResponse
    for (const [key, at] of saved.requests) this.requests.set(key, at)
    for (const event of saved.unkeyed) this.emitClaude(event)
    if (saved.end === size) {
      // 没有尾行能替换这些请求，直接提交，不必先复制到合并表再逐条取出。
      for (const event of saved.messages) this.emitClaude(event)
    } else {
      for (const event of saved.messages) this.messages.set(event.keyDigest, event)
    }
    return saved.end
  }

  sealClaude(end: number): void {
    this.prefix?.seal(end, this.messages.values(), this.lastClaudeResponse, this.requests)
  }

  line(bytes: Buffer, offset = 0): void {
    if (!bytes.length) return
    // 视频、工具输出和对话正文可能很长。先在字节中筛选，普通内容无需转为 JS 字符串。
    if (this.provider === 'codex') {
      if (!bytes.includes('"token_count"') && !bytes.includes('"turn_context"')
        && !bytes.includes('"session_meta"') && !bytes.includes('"model_rerouted"')
        && !bytes.includes('"token_usage_record"') && !bytes.includes('"task_started"')
        && !bytes.includes('"task_complete"') && !bytes.includes('"turn_aborted"')
        && !bytes.includes('"custom_tool_call_output"') && !bytes.includes('"function_call_output"')
        && !bytes.includes('"custom_tool_call"') && !bytes.includes('"function_call"')
        && !bytes.includes('"user"')) return
    } else if (this.provider === 'claude') {
      if ((!bytes.includes('"usage"') || !bytes.includes('"assistant"'))
        && !bytes.includes('"api-request"')
        && !(this.settlement && !this.child && bytes.includes('"cost-state"'))) return
    } else if (!bytes.includes('"assistant/message"') && !bytes.includes('"request/context"')
      && !bytes.includes('"step/start"') && !bytes.includes('"step/end"')
      && !bytes.includes('"request/header"') && !bytes.includes('"session"')) return
    let entry: RecordValue
    try { entry = JSON.parse(bytes.toString('utf8')) } catch {
      this.collector.report.sources[this.provider].skipped++
      return
    }
    switch (this.provider) {
      case 'codex': this.codex(entry); break
      case 'claude': this.claude(entry, offset, bytes.length); break
      case 'dsh': this.dsh(entry); break
    }
  }

  private codex(entry: RecordValue): void {
    const p = entry.payload
    if (!p) return
    if (entry.type === 'session_meta') {
      this.session = id(p.id) ?? id(p.session_id)
      // 普通 fork 也可能有 forked_from_id，只认原生子代理的父线程字段。
      const parent = id(p.source?.subagent?.thread_spawn?.parent_thread_id)
      if (this.session && parent && (p.parent_thread_id == null || p.parent_thread_id === parent)) {
        this.collector.subagent?.(digest('codex:' + this.session), digest('codex:' + parent))
      }
      this.model = p.model
      if (p.forked_from_id) this.forkedAt = time(p.timestamp ?? entry.timestamp)
      return
    }
    if (entry.type === 'turn_context') {
      this.model = p.model ?? this.model
      this.turn = id(p.turn_id)
      const at = time(entry.timestamp)
      if (Number.isSafeInteger(at)) this.codexStart = at
      this.codexEnd = undefined
      return
    }
    // Codex 通常先写生成结束记录，再等待工具并上报 token_count。保留两个边界，
    // 不能把工具等待算在上次请求上，也不能拿刚返回的时间当上次请求的起点。
    if (entry.type === 'response_item') {
      const at = time(entry.timestamp)
      if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output'
        || (p.type === 'message' && p.role === 'user')) this.codexStart = at
      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        this.codexEnd = { start: this.codexStart, at }
      }
      return
    }
    if (entry.type === 'token_usage_record') {
      const at = time(entry.timestamp)
      if (Number.isSafeInteger(at) && p.usage) {
        this.codexEnd = { start: this.codexStart, at,
          total: p.usage.input_tokens + p.usage.output_tokens, output: p.usage.output_tokens }
      }
      return
    }
    if (entry.type !== 'event_msg') return
    if (p.type === 'task_started' || p.type === 'task_complete' || p.type === 'turn_aborted') {
      this.codexStart = p.type === 'task_started' ? time(entry.timestamp) : undefined
      this.codexEnd = undefined
      return
    }
    if (p.type === 'model_rerouted') this.model = p.to_model ?? p.toModel ?? this.model
    if (p.type !== 'token_count' || !p.info) return
    const at = time(entry.timestamp)
    const { total_token_usage: cumulative, last_token_usage: last } = p.info
    let usage = last ? codexTokens(last) : undefined
    let key: string | undefined
    if (cumulative && Number.isSafeInteger(cumulative.input_tokens) && Number.isSafeInteger(cumulative.output_tokens)) {
      const current = codexTokens(cumulative)
      const old = this.previous
      this.previous = current
      if (old) {
        const delta = increment(current, old)
        // 额度更新会复述上次调用；累计回退（恢复/重置）只计新基线里的本次调用。
        if (totalTokens(delta) === 0 && current.output === old.output) return
        if (delta.input >= 0 && delta.output >= 0 && delta.read >= 0 && delta.write >= 0) usage = delta
      }
      usage ??= current
      key = `${this.turn ?? this.session ?? at}:${totalTokens(current)}:${current.output}`
    } else if (usage) {
      key = `${this.turn ?? this.session ?? ''}:${at}:${totalTokens(usage)}:${usage.output}`
    }
    if (this.forkedAt && at < this.forkedAt) return
    if (!usage) { this.collector.report.sources.codex.skipped++; return }
    const pending = this.codexEnd
    this.codexEnd = undefined
    const paired = pending && pending.at <= at && (pending.total === undefined
      || (pending.total === totalTokens(usage) && pending.output === usage.output))
    const endedAt = paired ? pending.at : at
    const startedAt = before(paired ? pending.start : this.codexStart, endedAt)
    // 没有回合或工具起点的旧记录可能相隔几天，不能把上次计量直接当作下次请求开始。
    if (this.codexStart != null && Number.isFinite(this.codexStart)) this.codexStart = Math.max(endedAt, this.codexStart)
    this.collector.add('codex', { ...usage, at, startedAt, endedAt, model: p.info.model ?? p.model ?? this.model, key })
  }

  private claude(entry: RecordValue, offset: number, length: number): void {
    if (entry.type === 'api-request') {
      const at = time(entry.timestamp), request = id(entry.id)
      if (at > this.collector.report.asOf) { this.sealClaude(offset); this.collector.deferred = true; return }
      if (request && Number.isSafeInteger(at) && at >= 0) {
        this.requests.set(digest(request), at)
        if (this.requests.size > 256) this.requests.delete(this.requests.keys().next().value!)
      }
      return
    }
    if (entry.type === 'cost-state' && !this.child) {
      const at = time(entry.timestamp)
      if (at > this.collector.report.asOf) {
        this.sealClaude(offset)
        this.collector.deferred = true
      }
      const point = this.settlement?.checkpoint(entry, this.lastClaudeResponse, this.collector.report.asOf)
      this.prefix?.checkpoint(offset, length, this.lastClaudeResponse, point)
      return
    }
    if (entry.type !== 'assistant') return
    const m = entry.message
    const u = m?.usage
    if (!u || m.model === '<synthetic>') return
    const at = time(entry.timestamp)
    // 不用截止时间以后的回复结算本次快照，也不能把后面的累计用量归给前一条旧回复。
    if (at > this.collector.report.asOf) this.sealClaude(offset)
    if (Number.isFinite(at)) this.lastClaudeResponse = Math.max(this.lastClaudeResponse ?? 0, at)
    if (at > this.collector.report.asOf) { this.collector.deferred = true; return }
    const request = id(entry.requestId) ?? id(entry.requestRef)
    const message = id(m.id), uuid = id(entry.uuid)
    const key = message ? `${message}:${request ?? ''}` : request ?? uuid
    const model = m.model ?? entry.requestedModel
    // 某些兼容接口在第一块只给出预估输入，最后一块才分开给出真实输入和缓存。
    // 切勿把尚无任何输出的占位帧标为已入账，后续写入的结束块需要能修正它。
    if (m.stop_reason === null && u.output_tokens === 0) return
    const ref = id(entry.requestRef) ?? request
    const requestKey = ref && digest(ref)
    const start = requestKey ? this.requests.get(requestKey) : undefined
    if (requestKey && start != null) this.requests.delete(requestKey)
    const event: ClaudeRecord = {
      ...claudeTokens(u), key, at, startedAt: before(start, at), model, final: m.stop_reason != null,
      block: Number.isSafeInteger(entry.apiBlockIndex) && entry.apiBlockIndex >= 0 ? entry.apiBlockIndex : undefined,
      interim: m.stop_reason === null && !!key,
      frame: message && uuid ? JSON.stringify(['claude-frame', message, uuid, id(model)]) : undefined,
    }
    if (this.prefix && key) event.keyDigest = digest('claude:' + key)
    const idKey = event.keyDigest ?? key
    const old = idKey ? this.messages.get(idKey) : undefined
    event.startedAt ??= before(old?.startedAt, at)
    if (!event.interim) event.extra = separateCalls(event, u.iterations)
    if (!idKey) {
      this.prefix?.unkeyedEvent(event)
      this.emitClaude(event)
      return
    }
    // 同一个 assistant 消息的思考、文字和工具块会重复携带 usage，保留最完整的一次。
    if (!old || preferClaudeRecord(event, old)) this.messages.set(idKey, event)
  }

  private emitClaude(event: ClaudeRecord): void {
    if (event.extra === null) this.collector.report.sources.claude.skipped++
    this.settlement?.detail(event, this.child)
    this.collector.add('claude', event)
    for (const part of event.extra ?? []) {
      this.settlement?.detail(part, this.child)
      this.collector.add('claude', part)
    }
  }

  private dsh(entry: RecordValue): void {
    const d = entry.data
    if (entry.type === 'session') {
      this.session = id(entry.id)
      const parent = id(entry.parentSession)
      if (entry.origin === 'subagent' && this.session && parent) {
        this.collector.subagent?.(digest('dsh:' + this.session), digest('dsh:' + parent))
      }
    }
    if (entry.type === 'request/header') this.model = d?.header?.config?.model
    if (entry.type === 'request/context') this.model = d?.model ?? this.model
    if (entry.type === 'step/start') this.step = { turn: d?.turn, step: d?.step, at: time(entry.time ?? entry.timestamp) }
    if (entry.type === 'step/end') this.step = undefined
    if (entry.type !== 'assistant/message' || !d?.usage) return
    const u = d.usage
    const at = time(entry.time ?? entry.timestamp)
    const start = this.step && this.step.turn === d.turn && this.step.step === d.step ? this.step.at : undefined
    const startedAt = before(start, at) ?? before(time(d.stream?.[0]?.time), at)
    this.step = undefined
    const key = id(d.message?.id) ?? (this.session && entry.seq != null ? `${this.session}:${entry.seq}` : undefined)
    this.collector.add('dsh', {
      key, at, startedAt, model: d.model ?? d.message?.model ?? this.model, input: u.inputTokens,
      read: u.cacheReadTokens ?? 0, write: u.cacheWriteTokens ?? 0, longWrite: 0,
      output: u.outputTokens, reasoning: u.reasoningTokens ?? null,
    })
  }

  finish(): void {
    for (const message of this.messages.values()) this.emitClaude(message)
    this.messages.clear()
  }
}
