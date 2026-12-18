import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FeishuDriveClient, type FeishuDriveDeps } from './feishu-drive'
import { findVolumeSource, withMergedVolumes } from './volume-merge'

const folder = { token: 'folder', url: 'https://example.test/folder' }
const source = {
  name: 'example.mp4',
  parts: ['a', 'b'].map((token, i) => ({
    name: `example.mp4.00${i + 1}`, bytes: 4, token, url: 'https://example.test/' + token,
  })),
}
const file = { ...source, status: 'ready', splitKind: 'raw', totalParts: 2, bytes: 8, path: '/private/never-read.mp4' }
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function save(files: object[]) {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-receipt-'))
  roots.push(dir)
  writeFileSync(join(dir, 'receipt.json'), JSON.stringify({
    version: 1, chatId: 'group', messageId: 'card', folderAccessReady: true, folder, files,
  }))
  return dir
}
const signal = new AbortController().signal
const lookup = (dir: string, choice?: number, chatId = 'group', parent = 'card', at = folder) =>
  findVolumeSource(dir, chatId, parent, at, choice, signal)

describe('volume merge receipts', () => {
  test('requires the original chat, card, folder and one unambiguous raw set', async () => {
    const dir = save([file])
    expect(await lookup(dir)).toEqual(source)
    await expect(lookup(dir, undefined, 'another')).rejects.toThrow('找不到')
    await expect(lookup(dir, undefined, 'group', 'other')).rejects.toThrow('找不到')
    await expect(lookup(dir, undefined, 'group', 'card', { ...folder, token: 'other' })).rejects.toThrow('群文件夹')
    const multi = save([file, { ...file, splitKind: 'zip' }, file])
    await expect(lookup(multi)).rejects.toThrow('合并分卷 1')
    expect(await lookup(multi, 2)).toEqual(source)
    await expect(lookup(multi, 3)).rejects.toThrow('序号')
  })

  test('rejects incomplete, reordered, duplicated, or unsafe volume records and independent zip packages', async () => {
    for (const override of [
      { name: '../local' }, { totalParts: 3 }, { status: 'failed' }, { bytes: 7 }, { splitKind: 'zip' },
      { parts: source.parts.slice().reverse() }, { parts: [source.parts[0], { ...source.parts[1], token: 'a' }] },
    ]) await expect(lookup(save([{ ...file, ...override }]))).rejects.toThrow()
  })
})

function client(fetch: FeishuDriveDeps['fetch']) {
  return new FeishuDriveClient({ fetch, getToken: async () => 'test', wait: async () => {}, intervalMs: 0, retry: (_, run) => run() })
}
const items = source.parts.map(p => ({ ...p, parent_token: folder.token, type: 'file', modified_time: '100' }))
const listing = (files = items, next = '') => Response.json({ code: 0, data: { files, has_more: !!next, next_page_token: next } })

describe('streaming volume restoration', () => {
  test('reads across pages by file token, preserves exact order and cleans private files', async () => {
    let path = ''
    const drive = client(async (url, init) => {
      const u = new URL(url)
      if (u.pathname.endsWith('/files')) {
        expect(u.searchParams.get('folder_token')).toBe(folder.token)
        return u.searchParams.has('page_token') ? listing([items[0]]) : listing([items[1]], 'next')
      }
      expect(new Headers(init.headers).get('range')).toBe('bytes=0-3')
      if (u.pathname.endsWith('/a/download')) return new Response('ABCD', { status: 206, headers: { 'Content-Range': 'bytes 0-3/4' } })
      expect(u.pathname).toEndWith('/b/download')
      return new Response('EFGH')
    })
    await withMergedVolumes(drive, folder, source, async merged => {
      path = merged
      expect(readFileSync(merged, 'utf8')).toBe('ABCDEFGH')
    }, signal)
    expect(path).toEndWith('example.mp4')
    expect(existsSync(path)).toBe(false)
  })

  test('never uploads when a volume is absent, resized, truncated, updated or unreadable', async () => {
    for (const problem of ['moved', 'changed', 'short', 'long', 'range', 'denied']) {
      let listed = false
      const drive = client(async url => {
        if (new URL(url).pathname.endsWith('/files')) {
          if (problem === 'moved') return listing([items[0]])
          if (problem === 'changed' && listed) return listing([{ ...items[0], modified_time: '101' }, items[1]])
          listed = true
          return listing()
        }
        if (problem === 'range') return new Response('test', { status: 206, headers: { 'content-range': 'bytes 1-4/8' } })
        if (problem === 'denied') return Response.json({ code: 1061005, msg: 'auth failed' }, { status: 403 })
        return new Response(problem === 'short' ? 'abc' : problem === 'long' ? 'abcde' : 'abcd')
      })
      let delivered = false
      await expect(withMergedVolumes(drive, folder, source, async () => { delivered = true }, signal)).rejects.toThrow()
      expect(delivered).toBe(false)
    }
  })

  test('a cancelled merge releases its private temporary file and never delivers', async () => {
    const controller = new AbortController()
    let descriptor: { fd: number } | undefined
    const drive = { downloadVolumes: async (_folder: unknown, _parts: unknown, handle: import('node:fs/promises').FileHandle) => {
      descriptor = handle
      controller.abort()
    } }
    let delivered = false
    const work = withMergedVolumes(drive, folder, source, async () => { delivered = true }, controller.signal)
    await expect(work).rejects.toThrow()
    expect(delivered).toBe(false)
    expect(descriptor?.fd).toBe(-1)
  })
})
