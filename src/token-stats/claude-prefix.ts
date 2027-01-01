import { createHash } from 'node:crypto'
import { fstatSync, readFileSync, readSync, statSync } from 'node:fs'
import { z } from 'zod'
import { tokenStatsEventPath } from '../paths'
import { keepUnreadableState, writeJsonCacheAtomic } from '../state-store'
import { digest } from './archive'
import { settlementKey, type ClaudeCheckpoint, type ClaudeSettlement } from './claude-settlement'
import { EVENT_CACHE_MAX_BYTES, eventSchema, redactEvent } from './event-cache'
import type { ClaudeRecord } from './records'
import type { TokenEvent, TokenSink } from './report'
import type { TpmMemory } from './tpm-memory'

export const CLAUDE_PREFIX_MIN_BYTES = 1024 * 1024
export type PrefixObserver = (action: 'hit' | 'memoryHit' | 'saved' | 'reset' | 'invalid' | 'writeFailed', bytes: number) => void

const count = z.number().int().nonnegative()
const hash = z.string().regex(/^[a-f0-9]{32}$/)
const MAX_ENTRIES = 100_000
const detail = eventSchema.safeExtend({ settlementKey: hash.nullable() })
const message = detail.safeExtend({
  final: z.boolean(), block: count.optional(), extra: z.array(detail).nullable().optional(),
})
// 磁盘只记结算行的位置和当时最后的回复时间。首次读取时核对原件，线程内可复用已校验的数值。
const checkpoint = z.tuple([count, count.positive().max(32 * 1024 * 1024), count.nullable()])
type Checkpoint = z.infer<typeof checkpoint>
const schema = z.object({
  kind: z.literal('claude-prefix-v2'), identity: hash, stamp: hash, size: count, end: count.positive(),
  sample: hash, asOf: count, lastResponse: count.optional(), checkpoints: z.array(checkpoint),
  requests: z.array(z.tuple([hash, count])).max(256),
  messages: z.array(message), unkeyed: z.array(message),
}).strict().refine(s => {
  if (s.end > s.size || (s.lastResponse ?? 0) > s.asOf
    || s.messages.length + s.unkeyed.length + s.checkpoints.length > MAX_ENTRIES) return false
  // 同一段原件不能反复当作不同的结算快照，且每条结算行都必须在已完成的换行边界内。
  let next = 0
  for (const [offset, length, previous] of s.checkpoints) {
    if (offset < next || (previous ?? 0) > s.asOf) return false
    next = offset + length + 1
    if (next > s.end) return false
  }
  return s.requests.every(([, at]) => at <= s.asOf)
    && s.messages.every(e => e.at <= s.asOf) && s.unkeyed.every(e => e.at <= s.asOf)
})
export type ClaudePrefixData = z.infer<typeof schema>

function redact(event: TokenEvent) {
  return { ...redactEvent('claude', event), settlementKey: settlementKey(event) ?? null }
}

function saveRecord(record: ClaudeRecord) {
  return { ...redact(record), final: record.final, block: record.block,
    extra: record.extra === null ? null : record.extra?.map(redact) }
}

function attributes(fd: number) {
  const s = fstatSync(fd, { bigint: true })
  return { identity: digest([s.dev, s.ino, s.birthtimeNs].join(':')), size: Number(s.size),
    stamp: digest([s.size, s.mtimeNs, s.ctimeNs].join(':')) }
}

function readAt(fd: number, offset: number, size: number): Buffer {
  const b = Buffer.allocUnsafe(size)
  for (let done = 0; done < size;) {
    const n = readSync(fd, b, done, size - done, offset + done)
    if (!n) throw new Error('truncated history')
    done += n
  }
  return b
}

/** 原生 JSONL 为追加日志。只有同一文件变长时才走追加路径，并额外核对旧范围的
 * 开头、中间和尾部。小范围全量比较，大文件取固定上限的分散样本，避免重新读数 GB。 */
function sample(fd: number, size: number): string {
  const hash = createHash('sha256')
  const block = 16 * 1024
  const parts = Math.min(33, Math.ceil(size / block))
  if (parts <= 1) hash.update(readAt(fd, 0, size))
  else for (let i = 0; i < parts; i++) {
    hash.update(readAt(fd, Math.floor(i * (size - block) / (parts - 1)), block))
  }
  return hash.digest('hex').slice(0, 32)
}

interface Boundary {
  end: number
  lastResponse?: number
  requests: [string, number][]
  messages: ClaudeRecord[]
}

/** 这是每份大文件的解析器断点，不是已结算的整组事件。主文件或任一子文件有变化时，
 * 仍重新合并本次选中的全部文件并结算。只允许越过已读完整且不晚于截止时间的行。 */
export class ClaudePrefix {
  private readonly file: string
  private readonly key: string
  private readonly initial: ReturnType<typeof attributes>
  private guard?: string
  private checkpoints: Checkpoint[] = []
  private prepared: ClaudeCheckpoint[] = []
  private unkeyed: ClaudeRecord[] = []
  private boundary?: Boundary
  private resumedAt = 0

  constructor(dir: string, path: string, private readonly fd: number, private readonly sink: TokenSink,
    private readonly observe?: PrefixObserver, private readonly memory?: TpmMemory) {
    this.key = digest('claude-prefix-v2:' + path)
    this.file = tokenStatsEventPath(dir, this.key)
    this.initial = attributes(fd)
  }

  private fromDisk(): ClaudePrefixData {
    if (statSync(this.file).size > EVENT_CACHE_MAX_BYTES) throw new Error('oversized prefix')
    return schema.parse(JSON.parse(readFileSync(this.file, 'utf8')))
  }

  load(settlement?: ClaudeSettlement) {
    try {
      const found = this.memory?.read(this.key)
      const resident = found?.kind === 'prefix' ? found.data : undefined
      const saved = resident ?? this.fromDisk()
      const { identity, stamp, size } = this.initial
      const unchanged = saved.stamp === stamp && size === saved.size
      if (saved.asOf > this.sink.report.asOf || saved.identity !== identity
        || (!unchanged && (size <= saved.size || sample(this.fd, saved.size) !== saved.sample))) {
        this.observe?.('reset', 0)
        return
      }
      // 同组有一个正在写入的文件时，可能连带数百个未变的子文件。精确命中时无需抽读原件。
      if (unchanged) this.guard = saved.sample
      const prepared = settlement?.indexed && found?.kind === 'prefix' ? found.prepared : undefined
      if (prepared) {
        settlement!.restore(prepared)
        this.prepared = prepared.slice()
      } else if (settlement) {
        // 先验证所有结算行，再把数据交给累加器。失败回退到从头读取，不能提交半份断点。
        const balances = saved.checkpoints.map(([offset, length, lastResponse]) => {
          const { type, sessionId, timestamp, startTime, totalDuration, modelUsage } =
            JSON.parse(readAt(this.fd, offset, length).toString('utf8'))
          if (type !== 'cost-state') throw new Error('invalid checkpoint offset')
          return { entry: { sessionId, timestamp, startTime, totalDuration, modelUsage }, lastResponse: lastResponse ?? undefined }
        })
        for (const { entry, lastResponse } of balances) {
          const point = settlement.checkpoint(entry, lastResponse, this.sink.report.asOf)
          if (point) this.prepared.push(point)
        }
        if (settlement.indexed && !settlement.incomplete) {
          this.memory?.store(this.key, { kind: 'prefix', data: saved, prepared: this.prepared.slice() })
        }
      }
      // 只在本轮列表尾部追加，不能修改下一次会重放的断点。
      this.checkpoints = saved.checkpoints.slice()
      this.unkeyed = saved.unkeyed.slice()
      this.resumedAt = saved.end
      this.observe?.(resident ? 'memoryHit' : 'hit', saved.end)
      return saved
    } catch (error: any) {
      if (error?.code === 'ENOENT') return
      this.observe?.('invalid', 0)
      keepUnreadableState(this.file, error)
    } finally {
      // 比较打开时和读完后的旧范围，确认扫描期间只是继续追加。
      this.guard ??= sample(this.fd, this.initial.size)
    }
  }

  checkpoint(offset: number, length: number, lastResponse?: number, point?: ClaudeCheckpoint) {
    if (this.boundary || this.checkpoints.length > MAX_ENTRIES) return
    this.checkpoints.push([offset, length, lastResponse ?? null])
    if (point) this.prepared.push(point)
  }

  unkeyedEvent(event: ClaudeRecord) {
    if (!this.boundary && this.unkeyed.length <= MAX_ENTRIES) this.unkeyed.push(event)
  }

  seal(end: number, messages: Iterable<ClaudeRecord>, lastResponse: number | undefined, requests: ReadonlyMap<string, number>) {
    this.boundary ??= { end, messages: [...messages], lastResponse, requests: [...requests] }
  }

  save(): void {
    const b = this.boundary
    if (!b || !this.guard || b.end <= this.resumedAt ||
      b.messages.length + this.unkeyed.length + this.checkpoints.length > MAX_ENTRIES) return
    // 主文件每追加几行就重写几万条消息，成本超过实际统计。保留原来的安全边界，
    // 下次仍从该处读取尾部；累计满 1 MiB 再前移。重启也能按原件重新读到未提交的尾部。
    if (this.memory && this.resumedAt && b.end - this.resumedAt < CLAUDE_PREFIX_MIN_BYTES) return
    try {
      const current = attributes(this.fd)
      if (current.identity !== this.initial.identity || current.size < this.initial.size
        || (current.size === this.initial.size ? current.stamp !== this.initial.stamp
          : sample(this.fd, this.initial.size) !== this.guard)) return
      const data: ClaudePrefixData = { kind: 'claude-prefix-v2', ...this.initial, sample: this.guard, end: b.end, requests: b.requests,
        asOf: this.sink.report.asOf, lastResponse: b.lastResponse, checkpoints: this.checkpoints,
        messages: b.messages.map(saveRecord), unkeyed: this.unkeyed.map(saveRecord) }
      if (!schema.safeParse(data).success || Buffer.byteLength(JSON.stringify(data)) > EVENT_CACHE_MAX_BYTES) return
      if (this.memory) {
        this.memory.store(this.key, { kind: 'prefix', data, prepared: this.prepared })
        for (const rows of [data.messages, data.unkeyed]) for (const row of rows) {
          this.memory.keys.link(row)
          for (const extra of row.extra ?? []) this.memory.keys.link(extra)
        }
      }
      writeJsonCacheAtomic(this.file, data)
      this.observe?.('saved', b.end)
    } catch {
      this.sink.report.cacheSaveFailed = true
      this.observe?.('writeFailed', 0)
    }
  }
}
