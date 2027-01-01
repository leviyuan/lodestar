import type { ClaudePrefixData } from './claude-prefix'
import type { ClaudeCheckpoint } from './claude-settlement'
import type { CachedFile } from './event-cache'
import { TpmKeys } from './tpm-claims'

/** 仅在本机 tps Worker 内保留已去标识且校验通过的数据。不能保留原始行、路径、数据库、
 * 计数器或上次按会话筛选的结果。按事件数和文件数双重限额，优先回收最久未访问的项。 */
type Entry = { kind: 'file'; data: CachedFile }
  | { kind: 'prefix'; data: ClaudePrefixData; prepared?: readonly ClaudeCheckpoint[] }
  | { kind: 'indexed' }
export class TpmMemory {
  readonly keys = new TpmKeys()
  /** 合并缓存只存小库，每轮仍对入选的数据库和 WAL 逐一核验。 */
  agy?: ReadonlyMap<string, CachedFile>
  private readonly entries = new Map<string, Entry & { weight: number }>()
  private occupied = 0
  private cleanedAt = 0

  // 已结算的会话组与原件断点共享同一份事件对象。两处引用都计入预算。
  constructor(private readonly maxEvents = 400_000, private readonly maxFiles = 4096) {}

  read(key: string) {
    const found = this.entries.get(key)
    if (!found) return
    this.entries.delete(key)
    this.entries.set(key, found)
    return found
  }

  store(key: string, entry: Entry) {
    const old = this.entries.get(key)
    if (old) {
      this.entries.delete(key)
      this.occupied -= old.weight
    }
    let weight = 1
    if (entry.kind === 'file') {
      weight += entry.data.events.length + (entry.data.adjustments?.length ?? 0) + entry.data.parents.length
    } else if (entry.kind === 'prefix') {
      weight += entry.data.checkpoints.length + entry.data.requests.length
      for (const point of entry.prepared ?? []) weight += point.totals.size
      for (const rows of [entry.data.messages, entry.data.unkeyed]) {
        for (const row of rows) weight += 1 + (row.extra?.length ?? 0)
      }
    }
    if (weight > this.maxEvents || !this.maxFiles) return
    while (this.occupied + weight > this.maxEvents || this.entries.size >= this.maxFiles) {
      const oldest = this.entries.keys().next().value!
      this.occupied -= this.entries.get(oldest)!.weight
      this.entries.delete(oldest)
    }
    this.entries.set(key, { ...entry, weight })
    this.occupied += weight
  }

  /** 全机过期清理不需要在连续刷新时反复遍历同一个目录。 */
  shouldClean(now: number) {
    if (this.cleanedAt <= now && now - this.cleanedAt < 60_000) return false
    this.cleanedAt = now
    return true
  }
}
