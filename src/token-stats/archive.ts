import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync, type BigIntStats } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { AGENT_PROVIDERS } from '../agent-process'
import { tokenStatsClaudeBalancesPath, tokenStatsOpenClaudePath } from '../paths'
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
const priced = counts.extend({
  model: z.string().regex(/^(?:[a-z0-9~._:+\/-]{1,128}|MISS|未收录模型)$/),
  price: z.object({ input: cost, read: cost, write: cost, longWrite: cost, output: cost, tier: z.string().max(20),
    source: z.enum(['原厂', 'OpenRouter']), date: z.iso.date() }).nullable(),
})
const rowSchema = priced.extend({ reasoningReports: count, requests: count.positive() }).strict()
  .refine(row => row.reasoningReports <= row.requests && row.longWrite <= row.write && (row.reasoning ?? 0) <= row.output)
const hash = z.string().regex(/^[\da-f]{32}$/)
const digestList = z.array(hash)
// 未定价时不能先把长短上下文合成一条。仅保留查价所需的模型指纹、分钟和用量，补价即并入日汇总。
const pendingSchema = counts.extend({ modelKey: hash, minute: count }).strict()
type Pending = z.infer<typeof pendingSchema>
const monthSchema = z.object({ version: z.literal(1), rows: z.array(rowSchema), keys: digestList,
  pending: z.array(pendingSchema).default([]) }).strict()
const indexSchema = z.discriminatedUnion('version', [
  z.object({ version: z.literal(1), files: digestList, months: digestList }).strict(),
  z.object({ version: z.literal(2), files: digestList, months: digestList, frames: digestList,
    open: hash.optional(), balances: hash.optional() }).strict(),
])
// 每个未完成请求只保留一份用量。未定价的请求沿用按模型指纹和分钟补价的规则。
const openSchema = z.object({ version: z.literal(1), items: z.array(z.object({
  key: hash, frame: hash.optional(), row: rowSchema,
  unpriced: z.object({ modelKey: hash, minute: count }).strict().optional(),
}).strict().refine(x => x.row.provider === 'claude' && x.row.requests === 1)) }).strict()
export type OpenClaude = z.infer<typeof openSchema>['items'][number]

// 累计值没有逐次请求编号。不能把差额塞进月文件的永久请求集合，也不能据此猜测请求数。
const balanceRow = priced.extend({ provider: z.literal('claude'),
  unpriced: z.object({ modelKey: hash, minute: count }).strict().optional(),
}).strict().refine(row => row.longWrite <= row.write && (row.reasoning ?? 0) <= row.output)
const balanceSchema = z.object({ version: z.literal(1), items: z.array(z.object({
  key: hash, members: digestList, rows: z.array(balanceRow),
}).strict()) }).strict()
type ClaudeBalance = z.infer<typeof balanceSchema>['items'][number]
export type ClaudeBalanceRow = ClaudeBalance['rows'][number]

/** 用于本地查重，不保存会话标识、路径、消息内容，也不能输出到日志或报告。 */
export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

export function modelKey(model: string): string {
  return digest(model.trim().toLowerCase().replace(/\[1m\]$/, ''))
}

export function fileStamp(path: string): string {
  const stamp = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
  let value = path + ':' + stamp(statSync(path, { bigint: true }))
  if (path.endsWith('.db')) {
    // 已关闭的库通常没有 WAL。避免为每份正常缺失的旁文件构造异常，权限等错误仍上抛。
    const wal = statSync(path + '-wal', { bigint: true, throwIfNoEntry: false })
    if (wal) value += ':' + stamp(wal)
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
  readonly frames = new Set<string>()
  readonly openClaude = new Map<string, OpenClaude>()
  private readonly balances = new Map<string, ClaudeBalance>()
  private readonly keys = new Map<string, string[]>()
  private readonly seen = new Set<string>()
  private readonly changed = new Set<string>()
  private readonly files = new Set<string>()
  private readonly current = new Set<string>()
  private pending: Pending[] = []
  private readonly indexPath: string
  private readonly openPath: string
  private readonly balancesPath: string
  private balancesStamp?: string
  private balancesChanged = false
  private previousOpen = '[]'
  private openStamp?: string
  private indexValid = false
  private available = true

  constructor(private readonly dir: string) {
    this.indexPath = join(dir, 'index.json')
    this.openPath = tokenStatsOpenClaudePath(dir)
    this.balancesPath = tokenStatsClaudeBalancesPath(dir)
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
      const data = openSchema.safeParse(JSON.parse(readFileSync(this.openPath, 'utf8')))
      if (!data.success) throw new Error('未完成请求格式不符')
      const { items } = data.data
      if (new Set(items.map(x => x.key)).size !== items.length) throw new Error('未完成请求重复')
      this.openStamp = fileStamp(this.openPath)
      this.previousOpen = JSON.stringify(items)
      for (const x of items) if (!this.seen.has(x.key)) this.openClaude.set(x.key, x)
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        keepUnreadableState(this.openPath, error, 'Claude 未完成请求用量')
        this.status.unreadable = true
      }
    }
    try {
      const parsed = balanceSchema.safeParse(JSON.parse(readFileSync(this.balancesPath, 'utf8')))
      if (!parsed.success) throw new Error('Claude 结算记录格式不符')
      const { items } = parsed.data
      if (new Set(items.map(item => item.key)).size !== items.length) throw new Error('Claude 结算记录重复')
      this.balancesStamp = fileStamp(this.balancesPath)
      for (const item of items) this.balances.set(item.key, item)
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        keepUnreadableState(this.balancesPath, error, 'Claude 结算差额')
        this.status.unreadable = true
        this.balancesChanged = true
      }
    }
    try {
      const index = indexSchema.safeParse(JSON.parse(readFileSync(this.indexPath, 'utf8')))
      if (!index.success) throw new Error('统计索引格式不符')
      if (this.status.unreadable || !sameSet(months, index.data.months)) return
      // 旧索引没有消息帧指纹。升级时只重读 Claude，其他后端可以继续复用。
      if (index.data.version === 2) {
        if (index.data.open !== this.openStamp || index.data.balances !== this.balancesStamp) return
        for (const frame of index.data.frames) this.frames.add(frame)
        this.indexValid = true
      }
      for (const key of index.data.files) this.files.add(key)
    } catch (error: any) {
      if (error?.code !== 'ENOENT') keepUnreadableState(this.indexPath, error)
    }
  }

  reuse(stamp: string, provider: UsageRow['provider'], files = 1): boolean {
    if ((!this.indexValid && provider === 'claude') || !this.files.has(stamp)) return false
    this.complete(stamp)
    this.status.reused += files
    return true
  }

  complete(stamp: string): void { this.current.add(stamp) }

  /** 已记入月汇总的子代理明细在原件删除后仍然有效。缺少原件时保留上次差额，
   * 避免主文件的累计值再补进一整份已归档的子代理用量。 */
  replaceClaudeBalance(key: string, members: string[], rows: ClaudeBalanceRow[]): void {
    const old = this.balances.get(key)
    if (old && old.members.some(id => !members.includes(id))) return
    if (!members.length && !rows.length) {
      if (this.balances.delete(key)) this.balancesChanged = true
      return
    }
    const next = { key, members, rows }
    if (old && JSON.stringify(old) === JSON.stringify(next)) return
    this.balances.set(key, next)
    this.balancesChanged = true
  }

  *claudeBalanceRows(): Iterable<ClaudeBalanceRow> {
    for (const balance of this.balances.values()) yield* balance.rows
  }

  defer(day: string, provider: UsageRow['provider'], key: string, at: number, tokens: Tokens): void {
    const { input, read, write, longWrite, output, reasoning } = tokens
    this.pending.push({ day, provider, modelKey: key, minute: Math.floor(at / 60000),
      input, read, write, longWrite, output, reasoning })
  }

  reprice(lookup: PriceLookup | undefined, add: (entry: Pending, resolved: NonNullable<ReturnType<PriceLookup>>) => void): void {
    if (!lookup) return
    for (const row of this.claudeBalanceRows()) {
      if (!row.unpriced || row.price) continue
      const { modelKey, minute } = row.unpriced
      const rate = lookup(modelKey, minute * 60000, row.input + row.read + row.write)
      if (!rate) continue
      row.model = rate.model
      row.price = rate.price.tier === lookup(modelKey, minute * 60000, 0)?.price.tier ? rate.price : null
      delete row.unpriced
      this.balancesChanged = true
    }
    for (const item of this.openClaude.values()) {
      if (!item.unpriced || item.row.price) continue
      const { modelKey, minute } = item.unpriced
      const rate = lookup(modelKey, minute * 60000, item.row.input + item.row.read + item.row.write)
      if (!rate) continue
      item.row.model = rate.model
      item.row.price = rate.price
      delete item.unpriced
    }
    this.pending = this.pending.filter(entry => {
      const rate = lookup(entry.modelKey, entry.minute * 60000, entry.input + entry.read + entry.write)
      if (!rate) return true
      this.changed.add(entry.day.slice(0, 7))
      add(entry, rate)
      return false
    })
  }

  get unpriced(): readonly Pending[] { return this.pending }

  get needsFrameRebuild(): boolean {
    return !this.indexValid && (this.rows.some(r => r.provider === 'claude') || this.pending.some(p => p.provider === 'claude'))
  }

  has(key: string): boolean { return this.seen.has(key) }

  claimDigest(day: string, key: string): void {
    if (this.seen.has(key)) return
    this.seen.add(key)
    const month = day.slice(0, 7)
    if (!this.keys.has(month)) this.keys.set(month, [])
    this.keys.get(month)!.push(key)
    this.changed.add(month)
  }

  save(): void {
    if (!this.available) { this.status.saveFailed = true; return }
    const open = [...this.openClaude.values()]
    const openChanged = this.previousOpen !== JSON.stringify(open)
    if (!openChanged && !this.balancesChanged && this.indexValid && !this.changed.size && sameSet(this.current, [...this.files])) return
    try {
      for (const month of this.changed) {
        const rows = this.rows.filter(row => row.day.startsWith(month + '-'))
        const pending = this.pending.filter(entry => entry.day.startsWith(month + '-'))
        writeJsonStateAtomic(join(this.dir, month + '.json'), { version: 1, rows, pending, keys: this.keys.get(month) })
      }
      // 先落正式汇总，再清暂存。若中途退出，下次按已入账指纹丢弃重叠项。
      if (openChanged) {
        writeJsonStateAtomic(this.openPath, { version: 1, items: open })
        this.openStamp = fileStamp(this.openPath)
      }
      if (this.balancesChanged) {
        writeJsonStateAtomic(this.balancesPath, { version: 1, items: [...this.balances.values()] })
        this.balancesStamp = fileStamp(this.balancesPath)
      }
      const months = [...this.keys.keys()].map(month => fileStamp(join(this.dir, month + '.json')))
      writeJsonStateAtomic(this.indexPath, {
        version: 2, files: [...this.current], months, frames: [...this.frames],
        open: this.openStamp, balances: this.balancesStamp,
      })
    } catch {
      this.status.saveFailed = true
    }
  }
}
