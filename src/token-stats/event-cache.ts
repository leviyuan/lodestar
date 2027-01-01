import { existsSync, lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { AGENT_PROVIDERS, type AgentProvider } from '../agent-process'
import { keepUnreadableState, writeJsonCacheAtomic } from '../state-store'
import { digest, modelKey } from './archive'
import { modelPrice } from './pricing'
import { eventDigests, type TokenEvent, type TokenSink } from './report'
import { TPM_HISTORY_MS } from './tpm'

const hash = z.string().regex(/^[a-f0-9]{32}$/)
const count = z.number().int().nonnegative()
const eventSchema = z.object({
  at: count, input: count, read: count, write: count, longWrite: count, output: count, reasoning: count.nullable(),
  model: z.string().max(128).nullable(), catalogKey: hash.optional(),
  keyDigest: hash, frameDigest: hash.optional(), interim: z.literal(true).optional(), adjustmentFrom: count.optional(),
}).strict().refine(e => e.longWrite <= e.write && (e.reasoning ?? 0) <= e.output)
type CachedEvent = z.infer<typeof eventSchema>
const fileSchema = z.object({
  version: z.literal(1), stamp: hash, provider: z.enum(AGENT_PROVIDERS), asOf: count,
  parents: z.array(z.tuple([hash, hash])), events: z.array(eventSchema),
  adjustments: z.array(eventSchema).optional(),
}).strict()
type CachedFile = z.infer<typeof fileSchema>

/** 只清理专用目录中已超过七天再加一天余量的普通缓存文件。归档、损坏留底和临时文件均不碰。 */
export function expireEventCache(dir: string, now: number): void {
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  const oldest = now - TPM_HISTORY_MS - 86_400_000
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
function redact(provider: AgentProvider, e: TokenEvent): CachedEvent {
  const { at, input, read, write, longWrite, output, reasoning, adjustmentFrom } = e
  const direct = modelPrice(e.model, at, input + read + write)
  const raw = typeof e.model === 'string' ? e.model : null
  const catalogKey = raw != null && (!direct.price || raw.includes('/')) ? modelKey(raw) : undefined
  return {
    at, input, read, write, longWrite, output, adjustmentFrom,
    reasoning: reasoning != null && Number.isSafeInteger(reasoning) && reasoning >= 0 && reasoning <= output ? reasoning : null,
    model: raw == null ? null : direct.model, catalogKey,
    ...eventDigests(provider, e), ...(e.interim ? { interim: true } : {}),
  }
}

/** 每个原生文件（Claude 为主会话及其子文件）对应一个缓存文件。原件追加时只替换自己的缓存。
 * 只有扫描完整、没有未来记录且文件属性未变时才提交。缓存损坏或不可写不丢原始读数。 */
export class EventCache {
  private readonly path: string
  private readonly events: CachedEvent[] = []
  private readonly parents: [string, string][] = []
  private oversized = false

  constructor(dir: string, private readonly provider: AgentProvider, key: string, private readonly stamp: string) {
    this.path = join(dir, digest(provider + ':' + key) + '.json')
  }

  exists(): boolean { return existsSync(this.path) }

  load(asOf: number): CachedFile | undefined {
    try {
      if (statSync(this.path).size > 64 * 1024 * 1024) throw new Error('统计缓存超出大小限制')
      const saved = fileSchema.parse(JSON.parse(readFileSync(this.path, 'utf8')))
      if (saved.stamp === this.stamp && saved.provider === this.provider && saved.asOf <= asOf) return saved
    } catch (error: any) {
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
        if (this.events.length >= 100_000) this.oversized = true
        else this.events.push(redact(provider, event))
      },
    }
  }

  save(sink: TokenSink, adjustments?: TokenEvent[]): void {
    if (this.oversized) return
    try {
      const data: CachedFile = {
        version: 1, stamp: this.stamp, provider: this.provider, asOf: sink.report.asOf,
        events: this.events, parents: this.parents, adjustments: adjustments?.map(e => redact(this.provider, e)),
      }
      // 早于窗口或群接手时间的事件会被当前计数器直接滤掉。仍须校验后才能供别的范围复用。
      if (fileSchema.safeParse(data).success) writeJsonCacheAtomic(this.path, data)
    } catch { sink.report.cacheSaveFailed = true }
  }
}
