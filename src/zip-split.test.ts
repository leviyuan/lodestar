import { afterEach, describe, expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { DRIVE_MAX_SINGLE_FILE_BYTES, DRIVE_SPLIT_PART_BYTES } from './feishu-drive'
import { planDeliverySplitParts, readVirtualPartRange, type VirtualSplitPart } from './zip-split'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-zip-split-'))
  roots.push(dir)
  return dir
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

/** Build a standard single-volume ZIP (supports optional prefix stub and optional forced ZIP64 offset extra field). */
function buildTestZip(
  entries: Array<{ name: string; data: Buffer; deflate?: boolean; forceZip64Offset?: boolean }>,
  opts: { prefix?: Buffer; comment?: string } = {},
): Buffer {
  const prefix = opts.prefix ?? Buffer.alloc(0)
  const localChunks: Buffer[] = [prefix]
  const cdChunks: Buffer[] = []
  let offset = prefix.length

  for (const item of entries) {
    const nameBytes = Buffer.from(item.name, 'utf8')
    const compressed = item.deflate ? deflateRawSync(item.data) : item.data
    const method = item.deflate ? 8 : 0
    const crc = crc32(item.data)
    const flags = 0x0800 // UTF-8 filename bit

    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(flags, 6)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt16LE(0x4800, 10)
    lfh.writeUInt16LE(0x5889, 12)
    lfh.writeUInt32LE(crc, 14)
    lfh.writeUInt32LE(compressed.length, 18)
    lfh.writeUInt32LE(item.data.length, 22)
    lfh.writeUInt16LE(nameBytes.length, 26)
    lfh.writeUInt16LE(0, 28)

    localChunks.push(lfh, nameBytes, compressed)

    let extra = Buffer.alloc(0)
    let rawOffset = offset
    if (item.forceZip64Offset) {
      rawOffset = 0xffffffff
      extra = Buffer.alloc(12)
      extra.writeUInt16LE(0x0001, 0)
      extra.writeUInt16LE(8, 2)
      extra.writeBigUInt64LE(BigInt(offset), 4)
    }

    const cdfh = Buffer.alloc(46)
    cdfh.writeUInt32LE(0x02014b50, 0)
    cdfh.writeUInt16LE(item.forceZip64Offset ? 45 : 20, 4)
    cdfh.writeUInt16LE(item.forceZip64Offset ? 45 : 20, 6)
    cdfh.writeUInt16LE(flags, 8)
    cdfh.writeUInt16LE(method, 10)
    cdfh.writeUInt16LE(0x4800, 12)
    cdfh.writeUInt16LE(0x5889, 14)
    cdfh.writeUInt32LE(crc, 16)
    cdfh.writeUInt32LE(compressed.length, 20)
    cdfh.writeUInt32LE(item.data.length, 24)
    cdfh.writeUInt16LE(nameBytes.length, 28)
    cdfh.writeUInt16LE(extra.length, 30)
    cdfh.writeUInt16LE(0, 32)
    cdfh.writeUInt16LE(0, 34)
    cdfh.writeUInt16LE(0, 36)
    cdfh.writeUInt32LE(0, 38)
    cdfh.writeUInt32LE(rawOffset, 42)
    cdChunks.push(cdfh, nameBytes, extra)

    offset += 30 + nameBytes.length + compressed.length
  }

  const cdBuf = Buffer.concat(cdChunks)
  const commentBytes = Buffer.from(opts.comment ?? '', 'utf8')
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(commentBytes.length, 20)

  return Buffer.concat([...localChunks, cdBuf, eocd, commentBytes])
}

/** Minimal pure-JS reader to verify every generated standalone .partK.zip extracts cleanly on all platforms (including Windows CI without unzip CLI). */
function readStandaloneZipEntries(zipBytes: Buffer): Array<{ name: string; data: Buffer }> {
  let eocdPos = -1
  for (let pos = zipBytes.length - 22; pos >= 0; pos--) {
    if (zipBytes.readUInt32LE(pos) === 0x06054b50 && pos + 22 + zipBytes.readUInt16LE(pos + 20) === zipBytes.length) {
      eocdPos = pos
      break
    }
  }
  expect(eocdPos).toBeGreaterThanOrEqual(0)
  const count = zipBytes.readUInt16LE(eocdPos + 10)
  const cdSize = zipBytes.readUInt32LE(eocdPos + 12)
  const cdOffset = zipBytes.readUInt32LE(eocdPos + 16)
  expect(cdOffset + cdSize).toBeLessThanOrEqual(eocdPos)

  const out: Array<{ name: string; data: Buffer }> = []
  let pos = cdOffset
  for (let i = 0; i < count; i++) {
    expect(zipBytes.readUInt32LE(pos)).toBe(0x02014b50)
    const method = zipBytes.readUInt16LE(pos + 10)
    const expectedCrc = zipBytes.readUInt32LE(pos + 16)
    const compSize = zipBytes.readUInt32LE(pos + 20)
    const uncompSize = zipBytes.readUInt32LE(pos + 24)
    const nameLen = zipBytes.readUInt16LE(pos + 28)
    const extraLen = zipBytes.readUInt16LE(pos + 30)
    const commentLen = zipBytes.readUInt16LE(pos + 32)
    const localOff = zipBytes.readUInt32LE(pos + 42)
    const name = zipBytes.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')

    expect(zipBytes.readUInt32LE(localOff)).toBe(0x04034b50)
    const lNameLen = zipBytes.readUInt16LE(localOff + 26)
    const lExtraLen = zipBytes.readUInt16LE(localOff + 28)
    const dataStart = localOff + 30 + lNameLen + lExtraLen
    const rawPayload = zipBytes.subarray(dataStart, dataStart + compSize)
    const data = method === 8 ? inflateRawSync(rawPayload) : Buffer.from(rawPayload)
    expect(data.length).toBe(uncompSize)
    expect(crc32(data)).toBe(expectedCrc)
    out.push({ name, data })
    pos += 46 + nameLen + extraLen + commentLen
  }
  expect(pos).toBe(cdOffset + cdSize)
  return out
}

async function materializePart(path: string, part: VirtualSplitPart, chunkBytes = 13_107): Promise<Buffer> {
  const handle = await open(path, 'r')
  try {
    const chunks: Buffer[] = []
    for (let offset = 0; offset < part.totalBytes; offset += chunkBytes) {
      const len = Math.min(chunkBytes, part.totalBytes - offset)
      chunks.push(await readVirtualPartRange(handle, part, offset, len))
    }
    return Buffer.concat(chunks)
  } finally {
    await handle.close()
  }
}

describe('automatic >1 GB file splitting & sub-packaging', () => {
  test('Drive single-file limit is 1 GiB and target split package size is 900 MiB', () => {
    expect(DRIVE_MAX_SINGLE_FILE_BYTES).toBe(1024 * 1024 * 1024)
    expect(DRIVE_SPLIT_PART_BYTES).toBe(900 * 1024 * 1024)
    expect(DRIVE_SPLIT_PART_BYTES).toBeLessThan(1_000_000_000)
    expect(DRIVE_SPLIT_PART_BYTES % (20 * 1024 * 1024)).toBe(0)
  })

  test('splits a multi-entry .zip (including UTF-8 Chinese paths, deflate, stored and ZIP64 offsets) into standalone extractable .partK.zip files', async () => {
    const dir = tempDir()
    const sourceEntries = [
      { name: '说明/第二批素材说明.md', data: Buffer.from('# 第二批素材\n'.repeat(400), 'utf8'), deflate: true },
      { name: '角色/紫晶法师.glb', data: randomBytes(90_000), deflate: false },
      { name: '角色/近卫少年.glb', data: randomBytes(85_000), deflate: false },
      { name: '场景/地城大厅.png', data: randomBytes(95_000), deflate: false, forceZip64Offset: true },
      { name: '驱动/install_kit.py', data: Buffer.from('print("ok")\n'.repeat(600), 'utf8'), deflate: true, forceZip64Offset: true },
    ]
    const zipPath = join(dir, '视频素材第二批-20261209.zip')
    const zipBytes = buildTestZip(sourceEntries, { comment: 'adventure-kit' })
    writeFileSync(zipPath, zipBytes)

    const maxPartBytes = 150_000
    const handle = await open(zipPath, 'r')
    let planned
    try {
      planned = await planDeliverySplitParts(handle, zipPath, zipBytes.length, maxPartBytes)
    } finally {
      await handle.close()
    }

    expect(planned.splitKind).toBe('zip')
    expect(planned.parts.map(part => part.name)).toEqual([
      '视频素材第二批-20261209.part1.zip',
      '视频素材第二批-20261209.part2.zip',
      '视频素材第二批-20261209.part3.zip',
    ])
    expect(planned.parts.every(part => part.totalBytes <= maxPartBytes)).toBe(true)

    const extracted: Array<{ name: string; data: Buffer }> = []
    for (const part of planned.parts) {
      const partBuf = await materializePart(zipPath, part)
      expect(partBuf.length).toBe(part.totalBytes)
      const partEntries = readStandaloneZipEntries(partBuf)
      expect(partEntries.length).toBeGreaterThan(0)
      extracted.push(...partEntries)
    }

    expect(extracted.map(item => item.name)).toEqual(sourceEntries.map(item => item.name))
    for (let i = 0; i < sourceEntries.length; i++) {
      expect(extracted[i].data.equals(sourceEntries[i].data)).toBe(true)
    }
  })

  test('falls back to lossless .001/.002 byte-slice volumes for non-zip files, single-huge-entry zips, or prefixed zips', async () => {
    const dir = tempDir()
    const maxPartBytes = 120_000

    // 1. Non-zip binary video file
    const mp4Bytes = randomBytes(310_000)
    const mp4Path = join(dir, 'preview.mp4')
    writeFileSync(mp4Path, mp4Bytes)
    const mp4Handle = await open(mp4Path, 'r')
    let mp4Plan
    try {
      mp4Plan = await planDeliverySplitParts(mp4Handle, mp4Path, mp4Bytes.length, maxPartBytes)
    } finally {
      await mp4Handle.close()
    }
    expect(mp4Plan.splitKind).toBe('raw')
    expect(mp4Plan.parts.map(p => p.name)).toEqual(['preview.mp4.001', 'preview.mp4.002', 'preview.mp4.003'])
    const joinedMp4 = Buffer.concat(await Promise.all(mp4Plan.parts.map(part => materializePart(mp4Path, part))))
    expect(createHash('sha256').update(joinedMp4).digest('hex')).toBe(createHash('sha256').update(mp4Bytes).digest('hex'))

    // 2. .zip with a single entry larger than maxPartBytes
    const giantEntryZip = buildTestZip([
      { name: 'giant.bin', data: randomBytes(200_000) },
      { name: 'readme.txt', data: Buffer.from('note') },
    ])
    const giantZipPath = join(dir, 'giant.zip')
    writeFileSync(giantZipPath, giantEntryZip)
    const giantHandle = await open(giantZipPath, 'r')
    let giantPlan
    try {
      giantPlan = await planDeliverySplitParts(giantHandle, giantZipPath, giantEntryZip.length, maxPartBytes)
    } finally {
      await giantHandle.close()
    }
    expect(giantPlan.splitKind).toBe('raw')
    expect(giantPlan.parts.map(p => p.name)).toEqual(['giant.zip.001', 'giant.zip.002'])
    const joinedGiant = Buffer.concat(await Promise.all(giantPlan.parts.map(part => materializePart(giantZipPath, part))))
    expect(joinedGiant.equals(giantEntryZip)).toBe(true)

    // 3. Self-extracting prefixed .zip preserves its prefix via raw slicing
    const sfxZip = buildTestZip(
      [
        { name: 'a.bin', data: randomBytes(70_000) },
        { name: 'b.bin', data: randomBytes(70_000) },
      ],
      { prefix: Buffer.from('MZ-SFX-HEADER') },
    )
    const sfxPath = join(dir, 'installer.zip')
    writeFileSync(sfxPath, sfxZip)
    const sfxHandle = await open(sfxPath, 'r')
    let sfxPlan
    try {
      sfxPlan = await planDeliverySplitParts(sfxHandle, sfxPath, sfxZip.length, maxPartBytes)
    } finally {
      await sfxHandle.close()
    }
    expect(sfxPlan.splitKind).toBe('raw')
    const joinedSfx = Buffer.concat(await Promise.all(sfxPlan.parts.map(part => materializePart(sfxPath, part))))
    expect(joinedSfx.equals(sfxZip)).toBe(true)
  })
})
