import type { FileHandle } from 'node:fs/promises'
import { basename } from 'node:path'
import type { FileDeliverySplitKind } from './file-delivery-types'

export interface VirtualSplitPart {
  name: string
  sliceOffset: number
  sliceLength: number
  tail: Uint8Array
  totalBytes: number
}

export interface PlannedDeliverySplit {
  splitKind: FileDeliverySplitKind
  parts: VirtualSplitPart[]
}

const EMPTY_TAIL = new Uint8Array(0)
const SIG_LOCAL_FILE_HEADER = 0x04034b50
const SIG_CENTRAL_DIR_HEADER = 0x02014b50
const SIG_EOCD = 0x06054b50
const SIG_ZIP64_EOCD = 0x06064b50
const SIG_ZIP64_LOCATOR = 0x07064b50
const EXTRA_ZIP64 = 0x0001
const UINT16_MAX = 0xffff
const UINT32_MAX = 0xffffffff
const MAX_EOCD_SEARCH_BYTES = 65536 + 22 + 20 + 56
const MAX_CENTRAL_DIR_BYTES = 64 * 1024 * 1024

interface ParsedZipEntry {
  versionMadeBy: number
  versionNeeded: number
  flags: number
  method: number
  dosTime: number
  dosDate: number
  crc32: number
  compressedSize: number
  uncompressedSize: number
  internalAttrs: number
  externalAttrs: number
  localHeaderOffset: number
  rawEnd: number
  rawLength: number
  nameBytes: Buffer
  rebuiltExtra: Buffer
  commentBytes: Buffer
  cdfhSize: number
}

async function readExactRange(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length)
  let read = 0
  while (read < length) {
    const chunk = await handle.read(buf, read, length - read, offset + read)
    if (!chunk.bytesRead) throw new Error('交付文件在分片读取时发生变化')
    read += chunk.bytesRead
  }
  return buf
}

export async function readVirtualPartRange(
  handle: FileHandle,
  part: VirtualSplitPart,
  partOffset: number,
  size: number,
  eofMessage = '交付文件在分片读取时发生变化',
): Promise<Buffer> {
  if (partOffset < 0 || size < 0 || partOffset + size > part.totalBytes) {
    throw new Error('分包读取范围超出边界')
  }
  const bytes = Buffer.alloc(size)
  const fromFile = partOffset < part.sliceLength ? Math.min(size, part.sliceLength - partOffset) : 0
  let read = 0
  while (read < fromFile) {
    const chunk = await handle.read(bytes, read, fromFile - read, part.sliceOffset + partOffset + read)
    if (!chunk.bytesRead) throw new Error(eofMessage)
    read += chunk.bytesRead
  }
  const fromTail = size - fromFile
  if (fromTail > 0) {
    const tailOffset = Math.max(0, partOffset - part.sliceLength)
    bytes.set(part.tail.subarray(tailOffset, tailOffset + fromTail), fromFile)
  }
  return bytes
}

export function planRawSplitParts(fileName: string, fileSize: number, maxPartBytes: number): PlannedDeliverySplit {
  if (!Number.isSafeInteger(maxPartBytes) || maxPartBytes <= 0) {
    throw new Error('无效的分包大小上限')
  }
  const partCount = Math.ceil(fileSize / maxPartBytes)
  const width = Math.max(3, String(partCount).length)
  const parts: VirtualSplitPart[] = []
  for (let i = 0; i < partCount; i++) {
    const sliceOffset = i * maxPartBytes
    const sliceLength = Math.min(maxPartBytes, fileSize - sliceOffset)
    parts.push({
      name: `${fileName}.${String(i + 1).padStart(width, '0')}`,
      sliceOffset,
      sliceLength,
      tail: EMPTY_TAIL,
      totalBytes: sliceLength,
    })
  }
  return { splitKind: 'raw', parts }
}

function toSafeNumber(value: bigint): number | null {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null
  return Number(value)
}

function parseEntryExtra(
  extraBytes: Buffer,
  needUncompressed64: boolean,
  needCompressed64: boolean,
  needOffset64: boolean,
  needDisk64: boolean,
): {
  uncompressed64?: number
  compressed64?: number
  offset64?: number
  disk64?: number
  otherExtra: Buffer
} | null {
  const kept: Buffer[] = []
  let uncompressed64: number | undefined
  let compressed64: number | undefined
  let offset64: number | undefined
  let disk64: number | undefined
  let pos = 0
  while (pos < extraBytes.length) {
    if (pos + 4 > extraBytes.length) return null
    const headerId = extraBytes.readUInt16LE(pos)
    const dataSize = extraBytes.readUInt16LE(pos + 2)
    if (pos + 4 + dataSize > extraBytes.length) return null
    if (headerId === EXTRA_ZIP64) {
      let zpos = pos + 4
      const zend = zpos + dataSize
      if (needUncompressed64) {
        if (zpos + 8 > zend) return null
        const val = toSafeNumber(extraBytes.readBigUInt64LE(zpos))
        if (val === null) return null
        uncompressed64 = val
        zpos += 8
      }
      if (needCompressed64) {
        if (zpos + 8 > zend) return null
        const val = toSafeNumber(extraBytes.readBigUInt64LE(zpos))
        if (val === null) return null
        compressed64 = val
        zpos += 8
      }
      if (needOffset64) {
        if (zpos + 8 > zend) return null
        const val = toSafeNumber(extraBytes.readBigUInt64LE(zpos))
        if (val === null) return null
        offset64 = val
        zpos += 8
      }
      if (needDisk64) {
        if (zpos + 4 > zend) return null
        disk64 = extraBytes.readUInt32LE(zpos)
        zpos += 4
      }
    } else {
      kept.push(extraBytes.subarray(pos, pos + 4 + dataSize))
    }
    pos += 4 + dataSize
  }
  if (
    (needUncompressed64 && uncompressed64 === undefined)
    || (needCompressed64 && compressed64 === undefined)
    || (needOffset64 && offset64 === undefined)
    || (needDisk64 && disk64 === undefined)
  ) {
    return null
  }
  return {
    uncompressed64,
    compressed64,
    offset64,
    disk64,
    otherExtra: kept.length ? Buffer.concat(kept) : Buffer.alloc(0),
  }
}

function buildSubVolumeExtra(otherExtra: Buffer, uncompressedSize: number, compressedSize: number): Buffer | null {
  // 每个独立分包都小于 4 GiB，新包内的 localHeaderOffset 必定在 32 位范围内，无需写入 0x0001。
  const needUncompressed = uncompressedSize >= UINT32_MAX
  const needCompressed = compressedSize >= UINT32_MAX
  if (!needUncompressed && !needCompressed) return otherExtra
  const fields: Buffer[] = []
  if (needUncompressed) {
    const b = Buffer.alloc(8)
    b.writeBigUInt64LE(BigInt(uncompressedSize), 0)
    fields.push(b)
  }
  if (needCompressed) {
    const b = Buffer.alloc(8)
    b.writeBigUInt64LE(BigInt(compressedSize), 0)
    fields.push(b)
  }
  const payload = Buffer.concat(fields)
  const header = Buffer.alloc(4)
  header.writeUInt16LE(EXTRA_ZIP64, 0)
  header.writeUInt16LE(payload.length, 2)
  const combined = Buffer.concat([otherExtra, header, payload])
  return combined.length <= UINT16_MAX ? combined : null
}

function buildVolumeTail(entries: ParsedZipEntry[], baseSliceOffset: number, cdOffsetInVolume: number, archiveComment: Buffer): Buffer {
  const cdChunks: Buffer[] = []
  let cdSize = 0
  for (const entry of entries) {
    const relOffset = entry.localHeaderOffset - baseSliceOffset
    const needZip64Size = entry.uncompressedSize >= UINT32_MAX || entry.compressedSize >= UINT32_MAX
    const versionNeeded = needZip64Size ? Math.max(entry.versionNeeded, 45) : entry.versionNeeded
    const versionMadeBy = needZip64Size && (entry.versionMadeBy & 0xff) < 45
      ? (entry.versionMadeBy & 0xff00) | 45
      : entry.versionMadeBy
    const header = Buffer.alloc(46)
    header.writeUInt32LE(SIG_CENTRAL_DIR_HEADER, 0)
    header.writeUInt16LE(versionMadeBy, 4)
    header.writeUInt16LE(versionNeeded, 6)
    header.writeUInt16LE(entry.flags, 8)
    header.writeUInt16LE(entry.method, 10)
    header.writeUInt16LE(entry.dosTime, 12)
    header.writeUInt16LE(entry.dosDate, 14)
    header.writeUInt32LE(entry.crc32, 16)
    header.writeUInt32LE(entry.compressedSize >= UINT32_MAX ? UINT32_MAX : entry.compressedSize, 20)
    header.writeUInt32LE(entry.uncompressedSize >= UINT32_MAX ? UINT32_MAX : entry.uncompressedSize, 24)
    header.writeUInt16LE(entry.nameBytes.length, 28)
    header.writeUInt16LE(entry.rebuiltExtra.length, 30)
    header.writeUInt16LE(entry.commentBytes.length, 32)
    header.writeUInt16LE(0, 34)
    header.writeUInt16LE(entry.internalAttrs, 36)
    header.writeUInt32LE(entry.externalAttrs, 38)
    header.writeUInt32LE(relOffset, 42)
    cdChunks.push(header, entry.nameBytes, entry.rebuiltExtra, entry.commentBytes)
    cdSize += 46 + entry.nameBytes.length + entry.rebuiltExtra.length + entry.commentBytes.length
  }

  const needZip64Eocd = entries.length >= UINT16_MAX || cdSize >= UINT32_MAX || cdOffsetInVolume >= UINT32_MAX
  const eocdChunks: Buffer[] = []
  if (needZip64Eocd) {
    const zip64EocdOffset = cdOffsetInVolume + cdSize
    const z64 = Buffer.alloc(56)
    z64.writeUInt32LE(SIG_ZIP64_EOCD, 0)
    z64.writeBigUInt64LE(44n, 4)
    z64.writeUInt16LE(45, 12)
    z64.writeUInt16LE(45, 14)
    z64.writeUInt32LE(0, 16)
    z64.writeUInt32LE(0, 20)
    z64.writeBigUInt64LE(BigInt(entries.length), 24)
    z64.writeBigUInt64LE(BigInt(entries.length), 32)
    z64.writeBigUInt64LE(BigInt(cdSize), 40)
    z64.writeBigUInt64LE(BigInt(cdOffsetInVolume), 48)
    const loc = Buffer.alloc(20)
    loc.writeUInt32LE(SIG_ZIP64_LOCATOR, 0)
    loc.writeUInt32LE(0, 4)
    loc.writeBigUInt64LE(BigInt(zip64EocdOffset), 8)
    loc.writeUInt32LE(1, 16)
    eocdChunks.push(z64, loc)
  }

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(SIG_EOCD, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length >= UINT16_MAX ? UINT16_MAX : entries.length, 8)
  eocd.writeUInt16LE(entries.length >= UINT16_MAX ? UINT16_MAX : entries.length, 10)
  eocd.writeUInt32LE(cdSize >= UINT32_MAX ? UINT32_MAX : cdSize, 12)
  eocd.writeUInt32LE(cdOffsetInVolume >= UINT32_MAX ? UINT32_MAX : cdOffsetInVolume, 16)
  eocd.writeUInt16LE(archiveComment.length, 20)
  eocdChunks.push(eocd, archiveComment)

  return Buffer.concat([...cdChunks, ...eocdChunks])
}

/**
 * 若大文件是标准单卷 .zip 且内部单个条目均能装入单个分包上限，则无需重压缩，直接按原始压缩条目
 * 切分为多个可各自独立解压的标准 .part1.zip / .part2.zip；不满足条件（非 zip、单条目超大、加密、自解压前缀等）
 * 返回 null，交由按字节分卷（.001 / .002）兜底。
 */
export async function planZipSplitParts(
  handle: FileHandle,
  fileName: string,
  fileSize: number,
  maxPartBytes: number,
): Promise<PlannedDeliverySplit | null> {
  const extMatch = /\.zip$/i.exec(fileName)
  if (!extMatch || fileSize < 22 || maxPartBytes >= UINT32_MAX) return null

  const tailLen = Math.min(fileSize, MAX_EOCD_SEARCH_BYTES)
  const tailOffset = fileSize - tailLen
  const tailBuf = await readExactRange(handle, tailOffset, tailLen)

  let eocdPos = -1
  for (let pos = tailBuf.length - 22; pos >= 0; pos--) {
    if (tailBuf.readUInt32LE(pos) !== SIG_EOCD) continue
    const commentLen = tailBuf.readUInt16LE(pos + 20)
    if (pos + 22 + commentLen === tailBuf.length) {
      eocdPos = pos
      break
    }
  }
  if (eocdPos < 0) return null

  const diskNum = tailBuf.readUInt16LE(eocdPos + 4)
  const cdStartDisk = tailBuf.readUInt16LE(eocdPos + 6)
  if (diskNum !== 0 || cdStartDisk !== 0) return null

  const archiveComment = Buffer.from(tailBuf.subarray(eocdPos + 22))
  const eocdFileOffset = tailOffset + eocdPos
  let totalEntries = tailBuf.readUInt16LE(eocdPos + 10)
  let cdSize = tailBuf.readUInt32LE(eocdPos + 12)
  let cdOffset = tailBuf.readUInt32LE(eocdPos + 16)
  let cdUpperBound = eocdFileOffset

  if (eocdPos >= 20 && tailBuf.readUInt32LE(eocdPos - 20) === SIG_ZIP64_LOCATOR) {
    const locDisk = tailBuf.readUInt32LE(eocdPos - 16)
    const z64Offset = toSafeNumber(tailBuf.readBigUInt64LE(eocdPos - 12))
    const totalDisks = tailBuf.readUInt32LE(eocdPos - 4)
    if (locDisk !== 0 || z64Offset === null || (totalDisks !== 0 && totalDisks !== 1)) return null
    if (z64Offset < 0 || z64Offset + 56 > eocdFileOffset - 20) return null
    const z64Buf = await readExactRange(handle, z64Offset, 56)
    if (z64Buf.readUInt32LE(0) !== SIG_ZIP64_EOCD) return null
    if (z64Buf.readUInt32LE(16) !== 0 || z64Buf.readUInt32LE(20) !== 0) return null
    const zEntries = toSafeNumber(z64Buf.readBigUInt64LE(32))
    const zCdSize = toSafeNumber(z64Buf.readBigUInt64LE(40))
    const zCdOffset = toSafeNumber(z64Buf.readBigUInt64LE(48))
    if (zEntries === null || zCdSize === null || zCdOffset === null) return null
    totalEntries = zEntries
    cdSize = zCdSize
    cdOffset = zCdOffset
    cdUpperBound = z64Offset
  } else if (totalEntries === UINT16_MAX || cdSize === UINT32_MAX || cdOffset === UINT32_MAX) {
    return null
  }

  if (totalEntries < 2 || cdSize <= 0 || cdSize > MAX_CENTRAL_DIR_BYTES) return null
  if (cdOffset < 0 || cdOffset + cdSize > cdUpperBound) return null

  const cdBuf = await readExactRange(handle, cdOffset, cdSize)
  const entries: ParsedZipEntry[] = []
  let cursor = 0
  while (cursor < cdBuf.length) {
    if (cursor + 46 > cdBuf.length) return null
    if (cdBuf.readUInt32LE(cursor) !== SIG_CENTRAL_DIR_HEADER) return null
    const versionMadeBy = cdBuf.readUInt16LE(cursor + 4)
    const versionNeeded = cdBuf.readUInt16LE(cursor + 6)
    const flags = cdBuf.readUInt16LE(cursor + 8)
    // 加密 ZIP 不拆条目，改走字节分卷以保持原始认证结构。
    if ((flags & 0x01) !== 0 || (flags & 0x40) !== 0) return null
    const method = cdBuf.readUInt16LE(cursor + 10)
    const dosTime = cdBuf.readUInt16LE(cursor + 12)
    const dosDate = cdBuf.readUInt16LE(cursor + 14)
    const crc32 = cdBuf.readUInt32LE(cursor + 16)
    const rawCompressed = cdBuf.readUInt32LE(cursor + 20)
    const rawUncompressed = cdBuf.readUInt32LE(cursor + 24)
    const nameLen = cdBuf.readUInt16LE(cursor + 28)
    const extraLen = cdBuf.readUInt16LE(cursor + 30)
    const commentLen = cdBuf.readUInt16LE(cursor + 32)
    const rawDisk = cdBuf.readUInt16LE(cursor + 34)
    const internalAttrs = cdBuf.readUInt16LE(cursor + 36)
    const externalAttrs = cdBuf.readUInt32LE(cursor + 38)
    const rawOffset = cdBuf.readUInt32LE(cursor + 42)
    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen
    if (recordEnd > cdBuf.length) return null

    const nameBytes = Buffer.from(cdBuf.subarray(cursor + 46, cursor + 46 + nameLen))
    const extraBytes = cdBuf.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen)
    const commentBytes = Buffer.from(cdBuf.subarray(cursor + 46 + nameLen + extraLen, recordEnd))

    const parsedExtra = parseEntryExtra(
      extraBytes,
      rawUncompressed === UINT32_MAX,
      rawCompressed === UINT32_MAX,
      rawOffset === UINT32_MAX,
      rawDisk === UINT16_MAX,
    )
    if (!parsedExtra) return null
    const diskStart = rawDisk === UINT16_MAX ? parsedExtra.disk64! : rawDisk
    if (diskStart !== 0) return null
    const compressedSize = rawCompressed === UINT32_MAX ? parsedExtra.compressed64! : rawCompressed
    const uncompressedSize = rawUncompressed === UINT32_MAX ? parsedExtra.uncompressed64! : rawUncompressed
    const localHeaderOffset = rawOffset === UINT32_MAX ? parsedExtra.offset64! : rawOffset

    const rebuiltExtra = buildSubVolumeExtra(parsedExtra.otherExtra, uncompressedSize, compressedSize)
    if (!rebuiltExtra) return null
    const cdfhSize = 46 + nameBytes.length + rebuiltExtra.length + commentBytes.length

    entries.push({
      versionMadeBy,
      versionNeeded,
      flags,
      method,
      dosTime,
      dosDate,
      crc32,
      compressedSize,
      uncompressedSize,
      internalAttrs,
      externalAttrs,
      localHeaderOffset,
      rawEnd: 0,
      rawLength: 0,
      nameBytes,
      rebuiltExtra,
      commentBytes,
      cdfhSize,
    })
    cursor = recordEnd
  }

  if (entries.length !== totalEntries) return null
  entries.sort((a, b) => a.localHeaderOffset - b.localHeaderOffset)
  if (entries[0].localHeaderOffset !== 0) return null

  const eocdReserve = 22 + 20 + 56 + archiveComment.length
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    const nextOffset = i + 1 < entries.length ? entries[i + 1].localHeaderOffset : cdOffset
    const rawLength = nextOffset - entry.localHeaderOffset
    if (rawLength < 30 + entry.nameBytes.length + entry.compressedSize) return null
    if (rawLength + entry.cdfhSize + eocdReserve > maxPartBytes) return null
    entry.rawEnd = nextOffset
    entry.rawLength = rawLength
  }

  const groups: ParsedZipEntry[][] = []
  let currentGroup: ParsedZipEntry[] = []
  let currentRawBytes = 0
  let currentCdBytes = 0
  for (const entry of entries) {
    if (
      currentGroup.length > 0
      && currentRawBytes + entry.rawLength + currentCdBytes + entry.cdfhSize + eocdReserve > maxPartBytes
    ) {
      groups.push(currentGroup)
      currentGroup = []
      currentRawBytes = 0
      currentCdBytes = 0
    }
    currentGroup.push(entry)
    currentRawBytes += entry.rawLength
    currentCdBytes += entry.cdfhSize
  }
  if (currentGroup.length > 0) groups.push(currentGroup)
  if (groups.length < 2) return null

  // 校验各包首个条目的 Local File Header 签名，排除非标准偏移压缩包。
  for (const group of groups) {
    const sigBuf = await readExactRange(handle, group[0].localHeaderOffset, 4)
    if (sigBuf.readUInt32LE(0) !== SIG_LOCAL_FILE_HEADER) return null
  }

  const stem = fileName.slice(0, fileName.length - extMatch[0].length)
  const ext = extMatch[0]
  const width = groups.length >= 10 ? String(groups.length).length : 1
  const parts: VirtualSplitPart[] = groups.map((group, idx) => {
    const sliceOffset = group[0].localHeaderOffset
    const sliceLength = group[group.length - 1].rawEnd - sliceOffset
    const tail = buildVolumeTail(group, sliceOffset, sliceLength, archiveComment)
    const totalBytes = sliceLength + tail.byteLength
    return {
      name: `${stem}.part${String(idx + 1).padStart(width, '0')}${ext}`,
      sliceOffset,
      sliceLength,
      tail,
      totalBytes,
    }
  })
  if (parts.some(part => part.totalBytes > maxPartBytes)) return null
  return { splitKind: 'zip', parts }
}

export async function planDeliverySplitParts(
  handle: FileHandle,
  filePath: string,
  fileSize: number,
  maxPartBytes: number,
): Promise<PlannedDeliverySplit> {
  const fileName = basename(filePath)
  const zipPlan = await planZipSplitParts(handle, fileName, fileSize, maxPartBytes)
  if (zipPlan) return zipPlan
  return planRawSplitParts(fileName, fileSize, maxPartBytes)
}
