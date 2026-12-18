import { describe, expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { needsVideoPreview, withVideoPreview } from './video-preview'

describe('mobile video preview', () => {
  test('keeps native playback when possible and adds a preview for split or oversized video only', () => {
    const gb = 1024 ** 3
    expect(needsVideoPreview('v.MP4', 10 * gb, false)).toBe(false)
    expect(needsVideoPreview('v.mkv', 10 * gb + 1, false)).toBe(true)
    expect(needsVideoPreview('v.mov', 6 * gb, false)).toBe(false)
    expect(needsVideoPreview('v.avi', 6 * gb + 1, false)).toBe(true)
    expect(needsVideoPreview('v.mp4', gb, true)).toBe(true)
    expect(needsVideoPreview('v.webm', gb, false)).toBe(true)
    expect(needsVideoPreview('v.mp4.zip', 20 * gb, true)).toBe(false)
  })

  test('cancellation prevents launching an encoder or uploading a partial file', async () => {
    let sent = false
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(withVideoPreview('unused', 100, async () => { sent = true }, controller.signal)).rejects.toThrow('cancelled')
    expect(sent).toBe(false)
  })

  const canEncode = spawnSync('ffprobe', ['-version']).status === 0
    && spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout?.includes('libx264')
  test.skipIf(!canEncode)('creates a full H.264/AAC copy, then removes its private temporary file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-encode-'))
    const source = join(dir, '原片 (1).mov')
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=12',
        '-f', 'lavfi', '-i', 'sine', '-t', '1', '-c:v', 'libx264', '-c:a', 'aac', source])
      const size = statSync(source).size
      const copy = await withVideoPreview(source, 1024 ** 2, async path => {
        const result = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries',
          'stream=codec_name,pix_fmt:format=duration', '-of', 'json', path], { encoding: 'utf8' }))
        expect(result.streams[0]).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p' })
        expect(result.streams[1].codec_name).toBe('aac')
        expect(Number(result.format.duration)).toBeGreaterThanOrEqual(1)
        return path
      })
      expect(existsSync(copy)).toBe(false)
      expect(statSync(source).size).toBe(size)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }, 15_000)
})
