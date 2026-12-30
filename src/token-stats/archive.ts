import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { AGENT_PROVIDERS } from '../agent-process'
import { keepUnreadableState, writeJsonStateAtomic } from '../state-store'
import type { PriceLookup } from './pricing'
import type { ArchiveStatus, Tokens, UsageRow } from './report'

const count = z.number().int().nonnegative()
const cost = z.number().nonnegative()
const counts = z.object({
  day: z.iso.date(), provider: z.enum(AGENT_PROVIDERS),
  input: count, read: count, write: count, longWrite: count, output: count,
  reasoning: count.nullable(),
})
const rowSchema = counts.extend({
  model: z.string().regex(/^(?:[a-z0-9~._:+\/-]{1,128}|MISS|未收录模型)$/),
  reasoningReports: count, requests: count.positive(),
  price: z.object({ input: cost, read: cost, write: cost, longWrite: cost, output: cost, tier: z.string().max(20),
    source: z.enum(['原厂', 'OpenRouter']), date: z.iso.date() }).nullable(),
}).strict().refine(row => row.reasoningReports <= row.requests && row.longWrite <= row.write && (row.reasoning ?? 0) <= row.output)
const hash = z.string().regex(/^[\da-f]{32}$/)
const digestList = z.array(hash)
// 未定价时不能先把长短上下文合成一条。仅保留查价所需的模型指纹、分钟和用量，补价即并入日汇总。
const pendingSchema = counts.extend({ modelKey: hash, minute: count }).strict()
type Pending = z.infer<typeof pendingSchema>
const monthSchema = z.object({ version: z.literal(1), rows: z.array(rowSchema), keys: digestList,
  pending: z.array(pendingSchema).default([]) }).strict()
const indexSchema = z.object({ version: z.literal(1), files: digestList, months: digestList }).strict()

/** 用于本地查重，不保存会话标识、路径、消息内容，也不能输出到日志或报告。 */
function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

export function modelKey(model: string): string {
  return digest(model.trim().toLowerCase().replace(/\[1m\]$/, ''))
}

export function fileStamp(path: string): string {
  const stamp = (file: string) => {
    const s = statSync(file, { bigint: true })
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
  }
  let value = path + ':' + stamp(path)
  if (path.endsWith('.db')) {
    try { value += ':' + stamp(path + '-wal') } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return digest(value)
}

function sameSet(set: Set<string>, list: string[]): boolean {
  return set.size === list.length && list.every(value => set.has(value))
}

/**
 * 按月原子保存「日汇总 + 已计请求」，永不因窗口滑动或源文件消失而淘汰。
 * 索引仅在汇总成功落盘后发布；写到一半退出时，下次按请求查重补齐，不会再入账。
 */
export class TokenArchive {
  readonly rows: UsageRow[] = []
  readonly status: ArchiveStatus = { reused: 0, unreadable: false, saveFailed: false }
  private readonly keys = new Map<string, string[]>()
  private readonly seen = new Set<string>()
  private readonly changed = new Set<string>()
  private readonly files = new Set<string>()
  private readonly current = new Set<string>()
  private pending: Pending[] = []
  private readonly indexPath: string
  private indexValid = false
  private available = true

  constructor(private readonly dir: string) {
    this.indexPath = join(dir, 'index.json')
    let entries: string[]
    try { entries = readdirSync(dir) } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        this.available = false
        this.status.unreadable = true
      }
      return
    }
    const months = new Set<string>()
    for (const name of entries.sort()) {
      if (!/^\d{4}-(0[1-9]|1[0-2])\.json$/.test(name)) continue
      const month = name.slice(0, 7)
      const path = join(dir, name)
      try {
        const data = monthSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
        if (!data.success || data.data.rows.some(row => !row.day.startsWith(month + '-'))
          || data.data.pending.some(row => !row.day.startsWith(month + '-'))
          || data.data.rows.reduce((sum, row) => sum + row.requests, data.data.pending.length) !== data.data.keys.length
          || new Set(data.data.keys).size !== data.data.keys.length) throw new Error('历史汇总格式不符')
        months.add(fileStamp(path))
        this.keys.set(month, data.data.keys)
        for (const key of data.data.keys) this.seen.add(key)
        for (const row of data.data.rows) this.rows.push(row)
        for (const entry of data.data.pending) this.pending.push(entry)
      } catch (error) {
        keepUnreadableState(path, error, 'Token 历史汇总')
        this.status.unreadable = true
      }
    }
    try {
      const index = indexSchema.safeParse(JSON.parse(readFileSync(this.indexPath, 'utf8')))
      if (!index.success) throw new Error('统计索引格式不符')
      if (this.status.unreadable || !sameSet(months, index.data.months)) return
      for (const key of index.data.files) this.files.add(key)
      this.indexValid = true
    } catch (error: any) {
      if (error?.code !== 'ENOENT') keepUnreadableState(this.indexPath, error)
    }
  }

  reuse(stamp: string): boolean {
    if (!this.files.has(stamp)) return false
    this.complete(stamp)
    this.status.reused++
    return true
  }

  complete(stamp: string): void { this.current.add(stamp) }

  defer(day: string, provider: UsageRow['provider'], model: string, at: number, tokens: Tokens): void {
    const { input, read, write, longWrite, output, reasoning } = tokens
    this.pending.push({ day, provider, modelKey: modelKey(model), minute: Math.floor(at / 60000),
      input, read, write, longWrite, output, reasoning })
  }

  reprice(lookup: PriceLookup | undefined, add: (entry: Pending, resolved: NonNullable<ReturnType<PriceLookup>>) => void): void {
    if (!lookup) return
    this.pending = this.pending.filter(entry => {
      const rate = lookup(entry.modelKey, entry.minute * 60000, entry.input + entry.read + entry.write)
      if (!rate) return true
      this.changed.add(entry.day.slice(0, 7))
      add(entry, rate)
      return false
    })
  }

  get unpriced(): readonly Pending[] { return this.pending }

  claim(day: string, identity: string): boolean {
    const key = digest(identity)
    if (this.seen.has(key)) return false
    this.seen.add(key)
    const month = day.slice(0, 7)
    if (!this.keys.has(month)) this.keys.set(month, [])
    this.keys.get(month)!.push(key)
    this.changed.add(month)
    return true
  }

  save(): void {
    if (!this.available) { this.status.saveFailed = true; return }
    if (this.indexValid && !this.changed.size && sameSet(this.current, [...this.files])) return
    try {
      for (const month of this.changed) {
        const rows = this.rows.filter(row => row.day.startsWith(month + '-'))
        const pending = this.pending.filter(entry => entry.day.startsWith(month + '-'))
        writeJsonStateAtomic(join(this.dir, month + '.json'), { version: 1, rows, pending, keys: this.keys.get(month) })
      }
      const months = [...this.keys.keys()].map(month => fileStamp(join(this.dir, month + '.json')))
      writeJsonStateAtomic(this.indexPath, { version: 1, files: [...this.current], months })
    } catch {
      this.status.saveFailed = true
    }
  }
}
