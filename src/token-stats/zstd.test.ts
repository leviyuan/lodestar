import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanTpm } from './history'
import { decompressFrames } from './zstd'

const limit = 32 * 1024 * 1024
const compress = (value: string | Buffer) => Buffer.from(Bun.zstdCompressSync(Buffer.from(value)))

test('every input split, including inside headers, the magic bytes and the final block, yields complete frames once', () => {
  const parts = [Buffer.from('start'), Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from('中文'.repeat(800))]
  const joined = Buffer.concat(parts.map(compress))
  for (let start = 1; start < joined.length; start++) {
    const split = [joined.subarray(0, start), joined.subarray(start)]
    expect([...decompressFrames(split, limit)].map(b => Buffer.from(b))).toEqual(parts)
  }
  const big = randomBytes(700_000)
  const bytes = Buffer.concat([compress(big), joined])
  const decoded = [...decompressFrames([bytes.subarray(0, 512 * 1024), bytes.subarray(512 * 1024)], limit)]
  expect(decoded.map(b => Buffer.from(b))).toEqual([Buffer.from(big), ...parts])
})

test('a damaged or torn frame cannot enter the shared event cache, while earlier DSH lines remain visible', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tpm-zstd-'))
  try {
    const dir = join(tmp, 'records'), cache = join(tmp, 'cache')
    mkdirSync(dir)
    mkdirSync(cache)
    const path = join(dir, 'session.v4.jsonl.zstd')
    const roots = { codex: [], claude: [], dsh: [dir], agy: [] }
    const now = Date.now()
    const usage = (id: string) => compress(JSON.stringify({ type: 'assistant/message', time: now - 1,
      data: { model: 'deepseek-flash', usage: { inputTokens: 20, outputTokens: 5 }, message: { id } } }) + '\n')
    const first = usage('a'), next = usage('b')
    for (const tail of [next.subarray(0, next.length - 1), Buffer.from('corrupt'), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 8])]) {
      writeFileSync(path, Buffer.concat([first, tail]))
      const result = await scanTpm(roots, now, undefined, undefined, undefined, cache)
      expect(result?.total[0]).toBe(25)
      expect(result?.partial).toBe(true)
      expect(readdirSync(cache)).toHaveLength(0)
    }
    writeFileSync(path, Buffer.concat([first, next]))
    const complete = await scanTpm(roots, now, undefined, undefined, undefined, cache)
    expect(complete?.total[0]).toBe(50)
    expect(complete?.partial).toBe(false)
    expect(readdirSync(cache)).toHaveLength(1)
  } finally { rmSync(tmp, { force: true, recursive: true }) }
})
