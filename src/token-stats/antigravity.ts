import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import protobuf from 'protobufjs/minimal.js'
import type { TokenSink } from './report'

// Bun 源码和 Node 发布包均用运行时内建的 SQLite。项目的 @types/node 还没有 node:sqlite。
interface HistoryStatement {
  iterate(): Iterable<{ metadata: Uint8Array }>
  get(index: number): { data: Uint8Array } | undefined
  finalize?(): void
}

interface HistoryDatabase {
  prepare(sql: string): HistoryStatement
  close(throwOnError?: boolean): void
}

async function openHistory(path: string): Promise<HistoryDatabase> {
  // 已关闭的 WAL 数据库没有 -shm；普通 readonly 在这里会尝试创建旁文件或直接报 CANTOPEN。
  // 正在写入的会话必须通过 SQLite 的正常锁读取最新 WAL，不可用 immutable 跳过它。
  const uri = pathToFileURL(path)
  uri.search = existsSync(path + '-wal') ? 'mode=ro' : 'mode=ro&immutable=1'
  if (process.versions.bun) {
    const { Database, constants } = await import('bun:sqlite')
    return new Database(uri.href, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI) as unknown as HistoryDatabase
  }
  const sqlite = 'node:sqlite'
  const { DatabaseSync } = await import(sqlite)
  return new DatabaseSync(uri.href, { readOnly: true, allowExtension: false })
}

/** 只解出指定的 varint、bytes 字段。跳过消息内容和未知字段，不把协议中的任意文本转换为字符串。 */
function fields(bytes: Uint8Array, numbers: number[], blobs: number[]) {
  const reader = protobuf.Reader.create(bytes)
  const nums: Record<number, number> = {}
  const data: Record<number, Uint8Array> = {}
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const id = tag >>> 3, wire = tag & 7
    if (!id) throw new Error('invalid metadata')
    if (wire === 0 && numbers.includes(id)) nums[id] = reader.uint32()
    else if (wire === 2 && blobs.includes(id)) data[id] = reader.bytes()
    else reader.skipType(wire)
  }
  return { nums, data }
}

/** gen_metadata 的 1.3 是模型枚举、1.19 是当时的 slug。枚举随 agy 版本变化，不能写死映射。 */
function generationModel(bytes: Uint8Array, modelId: number): string | undefined {
  const generation = fields(bytes, [], [1]).data[1]
  if (!generation) return
  const { nums, data } = fields(generation, [3], [19])
  if (nums[3] !== modelId || !data[19]?.length || data[19].length > 128) return
  return new TextDecoder().decode(data[19])
}

function timestamp(bytes?: Uint8Array): number | undefined {
  if (!bytes) return
  const ts = fields(bytes, [1, 2], []).nums
  const nanos = ts[2] ?? 0
  if (ts[1] != null && nanos < 1e9) return ts[1] * 1000 + Math.floor(nanos / 1e6)
}

export async function readAgyHistory(path: string, collector: TokenSink): Promise<void> {
  const db = await openHistory(path)
  const status = collector.report.sources.agy
  let steps: HistoryStatement | undefined
  let generations: HistoryStatement | undefined
  try {
    // SQLite 的生成记录也有一份用量副本，只取模型。实际消耗只从 steps.metadata.9 读一次。
    steps = db.prepare('SELECT metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx')
    const models = new Map<number, string>()
    try {
      generations = db.prepare('SELECT data FROM gen_metadata WHERE idx = ? AND length(data) <= 67108864')
    } catch { status.failed++ }
    for (const { metadata } of steps.iterate()) {
      try {
        const { data } = fields(metadata, [], [1, 7, 9, 20])
        if (!data[9]) continue
        // 步骤的 1 是开始时间，7 是响应完成时间。日报仍按原步骤时刻归属。
        const at = timestamp(data[1])
        if (at == null) { status.skipped++; continue }
        const end = timestamp(data[7])
        const endedAt = end != null && end > at ? end : undefined
        if ((endedAt ?? at) > collector.report.asOf) { collector.deferred = true; continue }
        if ((endedAt ?? at) < collector.start) continue
        const { nums: u, data: ids } = fields(data[9], [1, 2, 3, 4, 5, 9, 10], [7])
        let model = models.get(u[1])
        if (!model && generations && data[20]) {
          // 原生索引从 0 起，proto3 省略 0 值。
          const index = fields(data[20], [3], []).nums[3] ?? 0
          try {
            const row = generations.get(index)
            if (row?.data) model = generationModel(row.data, u[1])
            if (model) models.set(u[1], model)
          } catch { status.failed++ } // 名称缺失时仍保留计数。
        }
        if (u[2] == null && u[3] == null && u[4] == null && u[5] == null) { status.skipped++; continue }
        collector.add('agy', {
          at, startedAt: endedAt != null ? at : undefined, endedAt,
          model, key: ids[7]?.length && ids[7].length <= 128 ? Buffer.from(ids[7]).toString('base64') : undefined,
          input: u[2] ?? 0, output: u[3] ?? 0, read: u[5] ?? 0, write: u[4] ?? 0, longWrite: 0,
          // 9 = 思考，10 = 可见输出，两者已包含在 3 里。
          reasoning: u[9] ?? (u[10] != null ? 0 : null),
        })
      } catch { status.skipped++ }
    }
  } finally {
    // Bun 的默认 close() 会等未释放的语句被回收，Windows 上这段时间文件仍被锁住。
    // node:sqlite 由 DatabaseSync.close() 统一释放语句。
    try {
      generations?.finalize?.()
      steps?.finalize?.()
    } finally {
      if (process.versions.bun) db.close(true)
      else db.close()
    }
  }
}
