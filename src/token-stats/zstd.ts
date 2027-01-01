import * as zlib from 'node:zlib'

// 项目的 @types/node 版本早于内建 Zstd。只向解码器提交一帧，既兼容在首帧停止的
// Node / Bun，也兼容会继续处理下一帧、遇到不完整输入就抛 Z_BUF_ERROR 的 Node。
const { zstdDecompressSync } = zlib as unknown as {
  zstdDecompressSync(input: Buffer, options: { maxOutputLength: number }): Buffer
}

/** 返回帧尾的绝对下标，字节还没读齐时返回 undefined。不能搜索 magic，压缩块里也会出现它。 */
function frameEnd(data: Buffer, start: number): number | undefined {
  if (data.length < start + 5) return
  if (data.readUInt32LE(start) !== 0xfd2fb528) throw new Error('invalid zstd header')
  const flags = data[start + 4]
  if (flags & 0x18) throw new Error('reserved zstd flag')
  const single = !!(flags & 0x20)
  const dictionary = [0, 1, 2, 4][flags & 3]
  const size = [single ? 1 : 0, 2, 4, 8][flags >>> 6]
  let pos = start + 5 + (single ? 0 : 1) + dictionary + size
  while (pos + 3 <= data.length) {
    const header = data.readUIntLE(pos, 3)
    const type = (header >> 1) & 3
    if (type === 3) throw new Error('reserved zstd block')
    // RLE 的尺寸表示展开长度，帧里只写一个字节。
    pos += 3 + (type === 1 ? 1 : header >>> 3)
    if (header & 1) {
      if (flags & 4) pos += 4
      return pos <= data.length ? pos : undefined
    }
  }
}

/** DSH 逐批追加独立的 Zstd 帧。保留已经解出的完整记录，撕裂的尾帧仍按读取失败处理。 */
export function* decompressFrames(chunks: Iterable<Buffer>, maxBytes: number) {
  let tail: Buffer | undefined
  for (const chunk of chunks) {
    const data = tail ? Buffer.concat([tail, chunk]) : chunk
    let pos = 0
    while (pos < data.length) {
      const end = frameEnd(data, pos)
      if ((end ?? data.length) - pos > maxBytes) throw new Error('oversized zstd frame')
      if (end === undefined) break
      const plain = zstdDecompressSync(data.subarray(pos, end), { maxOutputLength: maxBytes })
      if (plain.length) yield plain
      pos = end
    }
    tail = pos === data.length ? undefined : data.subarray(pos)
  }
  if (tail) throw new Error('truncated zstd frame')
}
