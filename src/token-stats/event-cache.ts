import { existsSync, lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { AGENT_PROVIDERS, type AgentProvider } from '../agent-process'
import { tokenStatsEventPath } from '../paths'
import { keepUnreadableState, writeJsonCacheAtomic } from '../state-store'
import { digest, modelKey } from './archive'
import { modelPrice } from './pricing'
import { eventDigests, type TokenEvent, type TokenSink } from './report'
import { TPM_HISTORY_MS } from './tpm'

const hash = z.string().regex(/^[a-f0-9]{32}$/)
const count = z.number().int().nonnegative()
export const eventSchema = z.object({
  startedAt: count.optional(), endedAt: count.optional(),
  at: count, input: count, read: count, write: count, longWrite: count, output: count, reasoning: count.nullable(),
  model: z.string().max(128).nullable(), catalogKey: hash.optional(),
  keyDigest: hash, frameDigest: hash.optional(), interim: z.literal(true).optional(), adjustmentFrom: count.optional(),
}).strict().refine(e => e.longWrite <= e.write && (e.reasoning ?? 0) <= e.output
  && (e.startedAt === undefined || e.startedAt < (e.endedAt ?? e.at)))
type CachedEvent = z.infer<typeof eventSchema>

/** 只有 ClaudePrefix 返回的行带 settlementKey（无型号时显式为 null）。它们已去除原始
 * 标识，线程内整组索引可直接引用。磁盘事件缓存始终逐字段构造，不能带入断点的额外字段。 */
function isPrefixEvent(event: TokenEvent): event is CachedEvent & TokenEvent {
  return event.settlementKey !== undefined && !!event.keyDigest && event.key === undefined && event.frame === undefined
}
const fileSchema = z.object({
  version: z.literal(1), stamp: hash, provider: z.enum(AGENT_PROVIDERS), asOf: count,
  parents: z.array(z.tuple([hash, hash])), events: z.array(eventSchema),
  adjustments: z.array(eventSchema).optional(),
}).strict()
export type CachedFile = z.infer<typeof fileSchema>

/** 仅离线诊断使用，不传递原件、缓存键或事件内容。 */
export type CacheObservation = 'hit' | 'memoryHit' | 'batchHit' | 'absent' | 'changed' | 'future' | 'invalid' | 'tooLarge' | 'readFailed'
  | 'saved' | 'writeFailed' | 'tooManyEvents' | 'invalidEvents'
export type CacheObserver = (result: CacheObservation, events?: number) => void
export const EVENT_CACHE_RETENTION_MS = TPM_HISTORY_MS + 86_400_000
export const EVENT_CACHE_MAX_BYTES = 64 * 1024 * 1024

/** 只清理专用目录中已超过七天再加一天余量的普通缓存文件。归档、损坏留底和临时文件均不碰。 */
export function expireEventCache(dir: string, now: number): void {
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  const oldest = now - EVENT_CACHE_RETENTION_MS
  for (const name of names) {
    if (!/^[a-f0-9]{32}\.json$/.test(name)) continue
    const path = join(dir, name)
    try {
      const stat = lstatSync(path)
      if (stat.isFile() && stat.mtimeMs < oldest) unlinkSync(path)
    } catch { /* 并发读取或清理不影响本次统计。 */ }
  }
}

/** 只缓存从原件解析出的用量，不缓存当次筛选、定价、分钟分桶或去重结果。
 * 未收录模型只保存查价指纹。必须逐项构造，不能展开带原始请求标识的事件。 */
export function redactEvent(provider: AgentProvider, e: TokenEvent): CachedEvent {
  const { at, startedAt, endedAt, input, read, write, longWrite, output, reasoning, adjustmentFrom } = e
  const direct = modelPrice(e.model, at, input + read + write)
  const raw = typeof e.model === 'string' ? e.model : null
  const catalogKey = e.catalogKey ?? (raw != null && (!direct.price || raw.includes('/')) ? modelKey(raw) : undefined)
  return {
    at, startedAt, endedAt, input, read, write, longWrite, output, adjustmentFrom,
    reasoning: reasoning != null && Number.isSafeInteger(reasoning) && reasoning >= 0 && reasoning <= output ? reasoning : null,
    model: raw == null ? null : direct.model, catalogKey,
    ...eventDigests(provider, e), ...(e.interim ? { interim: true } : {}),
  }
}

/** 每个原生文件（Claude 为主会话及其子文件）对应一个缓存文件。原件追加时只替换自己的缓存。
 * 只有扫描完整、没有未来记录且文件属性未变时才提交。缓存损坏或不可写不丢原始读数。 */
export class EventCache {
  private target?: string
  private readonly events: CachedEvent[] = []
  private readonly parents: [string, string][] = []
  private oversized = false

  constructor(private readonly dir: string, private readonly provider: AgentProvider, private readonly key: string,
    private readonly stamp: string, private readonly memoryOnly = false) {}

  // 合并读取或线程内命中时，无需为几千个原件逐一生成磁盘缓存路径。
  private get path(): string {
    // 旧缓存缺少请求时间。切换键后按原件重建，旧文件沿用过期清理，不当成损坏文件。
    return this.target ??= tokenStatsEventPath(this.dir, digest('timed:' + this.provider + ':' + this.key))
  }

  exists(): boolean { return existsSync(this.path) }

  load(asOf: number, observe?: CacheObserver): CachedFile | undefined {
    let stage: CacheObservation = 'readFailed'
    try {
      if (statSync(this.path).size > EVENT_CACHE_MAX_BYTES) {
        stage = 'tooLarge'
        throw new Error('统计缓存超出大小限制')
      }
      const text = readFileSync(this.path, 'utf8')
      stage = 'invalid'
      const saved = fileSchema.parse(JSON.parse(text))
      if (saved.stamp !== this.stamp || saved.provider !== this.provider) observe?.('changed')
      else if (saved.asOf <= asOf) {
        observe?.('hit', saved.events.length)
        return saved
      } else observe?.('future')
    } catch (error: any) {
      observe?.(error?.code === 'ENOENT' ? 'absent' : stage)
      if (error?.code !== 'ENOENT') keepUnreadableState(this.path, error)
    }
  }

  capture(sink: TokenSink): TokenSink {
    return {
      report: sink.report, start: 0,
      get deferred() { return sink.deferred },
      set deferred(value) { sink.deferred = value },
      subagent: (child, parent) => {
        this.parents.push([child, parent])
        sink.subagent?.(child, parent)
      },
      add: (provider, event) => {
        sink.add(provider, event)
        if (this.memoryOnly && sink.deferred) return
        if (this.events.length >= 100_000) this.oversized = true
        else this.events.push(this.memoryOnly && isPrefixEvent(event) ? event : redactEvent(provider, event))
      },
    }
  }

  save(sink: TokenSink, adjustments?: TokenEvent[], observe?: CacheObserver): CachedFile | undefined {
    if (this.oversized) { observe?.('tooManyEvents'); return }
    try {
      const data: CachedFile = {
        version: 1, stamp: this.stamp, provider: this.provider, asOf: sink.report.asOf,
        events: this.events, parents: this.parents, adjustments: adjustments?.map(e => redactEvent(this.provider, e)),
      }
      // 大文件已有独立磁盘断点。仅在内存保留本轮完整验证过的合并顺序和结算差额。
      if (this.memoryOnly) return data
      // 早于窗口或群接手时间的事件会被当前计数器直接滤掉。仍须校验后才能供别的范围复用。
      if (!fileSchema.safeParse(data).success) { observe?.('invalidEvents'); return }
      writeJsonCacheAtomic(this.path, data)
      observe?.('saved', data.events.length)
      return data
    } catch {
      sink.report.cacheSaveFailed = true
      observe?.('writeFailed')
    }
  }
}

/** 大量 agy 会话往往每个库只有一两次调用。单聊一次载入近期小缓存，仍逐库核对
 * 原件和 WAL 的 stamp。群查询不打开这个文件，日报和群查询的单文件缓存继续可用。 */
const batchSchema = z.object({
  kind: z.literal('agy-batch-v2'), files: z.array(fileSchema).max(16_384),
}).strict().refine(data => data.files.every(item => item.provider === 'agy' && item.events.length <= 64
  && !item.parents.length && !item.adjustments))

export class AgyEventBatch {
  private readonly file: string
  private readonly previous: ReadonlyMap<string, CachedFile>
  private readonly next: CachedFile[] = []
  private changed = false
  private events = 0

  constructor(dir: string, resident?: ReadonlyMap<string, CachedFile>) {
    this.file = tokenStatsEventPath(dir, digest('agy-batch-v2'))
    if (resident) { this.previous = resident; return }
    const previous = new Map<string, CachedFile>()
    this.previous = previous
    try {
      if (statSync(this.file).size > EVENT_CACHE_MAX_BYTES) throw new Error('oversized agy cache')
      const data = batchSchema.parse(JSON.parse(readFileSync(this.file, 'utf8')))
      for (const item of data.files) previous.set(item.stamp, item)
    } catch (error: any) {
      if (error?.code !== 'ENOENT') keepUnreadableState(this.file, error)
    }
  }

  load(stamp: string, asOf: number, observe?: CacheObserver): CachedFile | undefined {
    const saved = this.previous.get(stamp)
    if (!saved || saved.asOf > asOf) return
    observe?.('batchHit', saved.events.length)
    return saved
  }

  retain(item: CachedFile | undefined): void {
    if (!item || item.provider !== 'agy' || item.events.length > 64 || item.parents.length || item.adjustments
      || this.next.length >= 16_384 || this.events + item.events.length > 50_000) return
    if (item !== this.previous.get(item.stamp)) this.changed = true
    this.next.push(item)
    this.events += item.events.length
  }

  save(sink: TokenSink): ReadonlyMap<string, CachedFile> | undefined {
    if (!this.next.length) return
    if (!this.changed && this.next.length === this.previous.size) return this.previous
    try {
      writeJsonCacheAtomic(this.file, { kind: 'agy-batch-v2', files: this.next })
      return new Map(this.next.map(item => [item.stamp, item]))
    } catch { sink.report.cacheSaveFailed = true }
  }
}
