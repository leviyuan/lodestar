import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatAttachmentBatch, FileDeliveryBatch, type FileDeliveryDeps } from './file-delivery'
import { scrubLegacyDeliveryReceipts } from './file-delivery-runtime'
import type { FileDeliveryRequest, FileDeliverySnapshot } from './file-delivery-types'

const folder = { token: 'folder', url: 'https://example.feishu.cn/drive/folder/folder' }
const context = { chatId: 'chat', managerOpenId: 'user', projectName: 'project', createdAt: 1_800_000_000_000 }

function fixture(overrides: Partial<FileDeliveryDeps> = {}, request: FileDeliveryRequest = context) {
  const saved: FileDeliverySnapshot[] = []
  const cards: FileDeliverySnapshot[] = []
  const grants: unknown[][] = []
  const uploads: string[] = []
  const errors: string[] = []
  let folders = 0
  const deps: FileDeliveryDeps = {
    resolveFolder: async (context, signal) => {
      folders++; grants.push([folder, context.chatId, context.managerOpenId, signal]); return folder
    },
    uploadFile: async (path, _folder, onUploaded) => {
      uploads.push(path)
      const file = { token: `token-${uploads.length}`, url: `https://example.feishu.cn/file/${uploads.length}`, name: path.split('/').at(-1)!, bytes: uploads.length * 32 * 1024 * 1024 }
      onUploaded(file)
      return file
    },
    sendCard: async snapshot => { cards.push(structuredClone(snapshot)); return 'message' },
    persist: snapshot => { saved.push(structuredClone(snapshot)) },
    reportError: async message => { errors.push(message) },
    ...overrides,
  }
  return { batch: new FileDeliveryBatch(request, deps), saved, cards, grants, uploads, errors, folderCount: () => folders }
}

const until = async (done: () => boolean) => { while (!done()) await Bun.sleep(1) }

describe('cloud file delivery receipts', () => {
  test('separate requests for the same path publish both files even while the first is queued', async () => {
    const f = fixture()
    const path = '/tmp/report.pdf'
    f.batch.add(path)
    f.batch.add(path)
    expect(await f.batch.finish()).toEqual([path, path])
    expect(f.cards[0].files.map(file => file.file?.url)).toEqual([
      'https://example.feishu.cn/file/1', 'https://example.feishu.cn/file/2',
    ])
    expect(f.folderCount()).toBe(1)
  })

  test('files requested together share one independent card and grant management only to the initiator', async () => {
    const f = fixture()
    f.batch.add('/tmp/report.pdf')
    f.batch.add('/tmp/video.mp4')
    const firstFinish = f.batch.finish()
    expect(f.batch.finish()).toBe(firstFinish)
    expect(await firstFinish).toEqual(['/tmp/report.pdf', '/tmp/video.mp4'])
    expect(f.folderCount()).toBe(1)
    expect(f.grants.map(args => args.slice(0, 3))).toEqual([[folder, 'chat', 'user']])
    expect(f.cards).toHaveLength(1)
    expect(f.cards[0].files.map(file => file.file?.url)).toEqual([
      'https://example.feishu.cn/file/1', 'https://example.feishu.cn/file/2',
    ])
    expect(f.saved.at(-1)?.messageId).toBe('message')
    expect(f.saved.at(-1)?.completedAt).toBeNumber()
    expect(() => f.batch.add('/tmp/late.txt')).toThrow('已结束')
  })

  test('the card goes out by itself once nothing is uploading, and waits for a file requested during another upload', async () => {
    let release!: () => void
    let started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    const wait = new Promise<void>(resolve => { release = resolve })
    const f = fixture({ uploadFile: async (path, _folder, save) => {
      if (path.endsWith('.pdf')) { started(); await wait }
      const result = { token: path, name: path, bytes: 5, url: 'https://example.feishu.cn/file/test' }
      save(result); return result
    } })
    f.batch.add('/tmp/first.pdf')
    await entered
    f.batch.add('/tmp/second.txt')
    expect(f.batch.closed).toBe(false)
    release()
    // Nobody calls finish(): the turn is still running.
    await until(() => f.batch.sent.length > 0)
    expect(f.cards.map(card => card.files.map(file => `${file.name} ${file.status}`))).toEqual([['first.pdf ready', 'second.txt ready']])
    // Later files belong to the next card; the turn close only collects this result.
    expect(f.batch.closed).toBe(true)
    expect(() => f.batch.add('/tmp/third.txt')).toThrow('已结束')
    expect(await f.batch.finish()).toEqual(['/tmp/first.pdf', '/tmp/second.txt'])
    expect(f.cards).toHaveLength(1)
  })

  test('a cancelled batch leaves its card to the turn close, which a group that is gone never runs', async () => {
    let uploading!: () => void
    const entered = new Promise<void>(resolve => { uploading = resolve })
    const f = fixture({ uploadFile: (_path, _folder, _save, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      uploading()
    }) })
    f.batch.add('/tmp/video.mp4')
    await entered
    expect(f.batch.cancel('群已解散')).toBe(true)
    await until(() => f.batch.snapshot.files[0].status === 'failed')
    await Bun.sleep(5)
    expect(f.cards).toEqual([])
    expect(await f.batch.finish()).toEqual([])
    expect(f.cards).toHaveLength(1)
  })

  test('when neither the card nor the notice gets out, only the turn close sees the error', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (error: unknown) => { unhandled.push(error) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const f = fixture({ sendCard: async () => null, reportError: async message => { throw new Error(message) } })
      f.batch.add('/tmp/report.pdf')
      await until(() => f.saved.at(-1)?.error !== undefined)
      await Bun.sleep(5)
      // An unhandled rejection shuts the daemon down.
      expect(unhandled).toEqual([])
      expect(f.batch.sent).toEqual([])
      expect(await f.batch.finish().catch(error => error.message)).toContain('交付卡发送失败')
    } finally { process.off('unhandledRejection', onUnhandled) }
  })

  test('shows a failed file while delivering independent successful files, retaining an already uploaded token', async () => {
    const f = fixture({ uploadFile: async (path, _folder, save) => {
      const result = { token: path, name: path, bytes: 50, url: 'https://example.feishu.cn/file/test' }
      save(result)
      if (path.endsWith('.pdf')) throw new Error('metadata request rejected')
      return result
    } })
    f.batch.add('/tmp/report.pdf'); f.batch.add('/tmp/video.mp4')
    expect(await f.batch.finish()).toEqual(['/tmp/video.mp4'])
    expect(f.cards[0].files[0].status).toBe('failed')
    expect(f.cards[0].files[0].error).toContain('文件已上传')
    expect(f.cards[0].files[0].error).toContain('metadata request rejected')
    expect(f.saved.at(-1)?.files[0].file?.token).toBe('/tmp/report.pdf')
  })

  test('permission failure never uploads files into a folder the user cannot manage', async () => {
    const f = fixture({ resolveFolder: async () => { throw new Error('permission denied') } })
    f.batch.add('/tmp/report.pdf'); f.batch.add('/tmp/video.mp4')
    expect(await f.batch.finish()).toEqual([])
    expect(f.uploads).toEqual([])
    expect(f.folderCount()).toBe(0)
    expect(f.cards[0].folderAccessReady).toBe(false)
    expect(f.cards[0].files.every(file => file.status === 'failed' && file.error?.includes('permission denied'))).toBe(true)
  })

  test('member ids echoed by Feishu stay out of the saved receipt, the chat notice and the delivery card', async () => {
    const member = `ou_${'7a8b9c0d'.repeat(4)}`
    const f = fixture({
      resolveFolder: async () => { throw new Error(`设置交付文件夹权限 HTTP 400: code=1063001 message=invalid member_id: ${member} log_id=grant-log`) },
      sendCard: async (_snapshot, onFailure) => {
        onFailure?.({ code: 232043, msg: `bot is invisible to user ids: [${member}]`, error: { log_id: 'card-log' } })
        return null
      },
    })
    f.batch.add('/tmp/report.pdf')
    expect(await f.batch.finish()).toEqual([])
    const persisted = JSON.stringify(f.saved)
    expect(persisted).not.toContain(member)
    expect(f.errors.join('\n')).not.toContain(member)
    // The diagnosis itself is kept.
    expect(f.saved.at(-1)?.files[0].error).toContain('code=1063001')
    expect(f.saved.at(-1)?.error).toContain('code=232043')
    expect(f.errors.join('\n')).toContain('log_id=card-log')
  })

  test('a rejected card reports the failure and the accessible folder without claiming successful delivery', async () => {
    const f = fixture({ sendCard: async (_snapshot, onFailure) => {
      onFailure?.({ code: 230001, msg: 'delivery card rejected', error: { log_id: 'delivery-log' } })
      return null
    } })
    f.batch.add('/tmp/report.pdf')
    expect(await f.batch.finish()).toEqual([])
    expect(f.errors).toHaveLength(1)
    expect(f.errors[0]).toContain('交付卡发送失败')
    expect(f.errors[0]).toContain('code=230001 message=delivery card rejected log_id=delivery-log')
    expect(f.errors[0]).toContain(folder.url)
    expect(f.saved.at(-1)?.files[0].status).toBe('ready')
    expect(f.saved.at(-1)?.messageId).toBeUndefined()
  })

  test('refuses remote writes when its receipt cannot be persisted', async () => {
    const f = fixture({ persist: () => { throw new Error('disk full') } })
    expect(() => f.batch.add('/tmp/report.pdf')).toThrow('保存文件交付记录失败')
    // The next file starts over with a receipt of its own.
    expect(f.batch.closed).toBe(true)
    expect(await f.batch.finish()).toEqual([])
    expect(f.folderCount()).toBe(0)
    expect(f.cards[0].files[0].status).toBe('failed')
    expect(f.cards[0].error).toContain('disk full')
  })

  test('cancels unfinished uploads and queued files while preserving completed files', async () => {
    let entered!: () => void
    const uploading = new Promise<void>(resolve => { entered = resolve })
    const started: string[] = []
    const f = fixture({ uploadFile: async (path, _folder, save, signal) => {
      started.push(path)
      if (path.endsWith('.mp4')) {
        entered()
        await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      }
      const result = { token: path, name: path, bytes: 100, url: 'https://example.feishu.cn/file/test' }
      save(result); return result
    } })
    f.batch.add('/tmp/complete.pdf'); f.batch.add('/tmp/cancel.mp4'); f.batch.add('/tmp/queued.zip')
    await uploading
    const complete = f.batch.finish()
    f.batch.cancel('用户停止了任务')
    expect(await complete).toEqual(['/tmp/complete.pdf'])
    expect(started).toEqual(['/tmp/complete.pdf', '/tmp/cancel.mp4'])
    expect(f.cards[0].files.map(item => item.status)).toEqual(['ready', 'failed', 'failed'])
    expect(f.cards[0].error).toContain('用户停止了任务')
  })

  test('records multi-part split deliverables and preserves already uploaded sub-packages when a later part fails', async () => {
    const ok = fixture({
      uploadDeliverable: async (_path, _folder, onProgress) => {
        const parts = [
          { token: 't1', name: 'kit.part1.zip', bytes: 500_000_000, url: 'https://example.feishu.cn/file/p1' },
          { token: 't2', name: 'kit.part2.zip', bytes: 612_863_084, url: 'https://example.feishu.cn/file/p2' },
        ]
        onProgress({ bytes: 1_112_863_084, parts, splitKind: 'zip', totalParts: 2 })
        return { bytes: 1_112_863_084, parts, splitKind: 'zip', totalParts: 2 }
      },
    })
    ok.batch.add('/tmp/kit.zip')
    expect(await ok.batch.finish()).toEqual(['/tmp/kit.zip'])
    expect(ok.cards[0].files[0]).toMatchObject({
      status: 'ready',
      bytes: 1_112_863_084,
      splitKind: 'zip',
      totalParts: 2,
    })
    expect(ok.cards[0].files[0].parts?.map(part => part.url)).toEqual([
      'https://example.feishu.cn/file/p1',
      'https://example.feishu.cn/file/p2',
    ])

    const partial = fixture({
      uploadDeliverable: async (_path, _folder, onProgress) => {
        onProgress({
          bytes: 1_500_000_000,
          parts: [{ token: 't1', name: 'movie.mp4.001', bytes: 900_000_000, url: 'https://example.feishu.cn/file/m1' }],
          splitKind: 'raw',
          totalParts: 2,
        })
        throw new Error('drive quota exhausted')
      },
    })
    partial.batch.add('/tmp/movie.mp4')
    expect(await partial.batch.finish()).toEqual([])
    expect(partial.cards[0].files[0].status).toBe('failed')
    expect(partial.cards[0].files[0].error).toContain('已上传 1/2 个分包，后续处理失败：drive quota exhausted')
    expect(partial.saved.at(-1)?.files[0].parts?.[0].token).toBe('t1')
  })
})

describe('chat attachments of a turn', () => {
  function attachments() {
    const signals = new Map<string, AbortSignal>()
    const settle = new Map<string, (sent: boolean) => void>()
    const cancelled: string[][] = []
    const errors: string[] = []
    const batch = new ChatAttachmentBatch({
      send: (path, signal) => new Promise<boolean>((resolve, reject) => {
        signals.set(path, signal)
        settle.set(path, resolve)
        // uploadAndSend rejects with the abort reason once cancelled, unless the file already went out.
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
      reportCancelled: names => { cancelled.push(names) },
      logError: event => { errors.push(event) },
    })
    return { batch, signals, settle, cancelled, errors }
  }

  test('the close waits for every upload and returns only the files that reached the chat', async () => {
    const a = attachments()
    a.batch.add('/tmp/a/report.pdf')
    a.batch.add('/tmp/a/rejected.zip')
    let closed = false
    const finish = a.batch.finish().then(paths => { closed = true; return paths })
    await Promise.resolve()
    expect(closed).toBe(false)
    a.settle.get('/tmp/a/report.pdf')!(true)
    await Promise.resolve()
    expect(closed).toBe(false)
    // A failed upload posts its own notice in uploadAndSend; it is just not counted.
    a.settle.get('/tmp/a/rejected.zip')!(false)
    expect(await finish).toEqual(['/tmp/a/report.pdf'])
    expect(a.cancelled).toEqual([])
    // Nothing in flight any more: there is nothing to cancel, and the close is over.
    expect(a.batch.cancel('用户停止了任务')).toBe(false)
    expect(() => a.batch.add('/tmp/a/late.pdf')).toThrow('本轮的聊天附件已收尾')
  })

  test('cancel aborts the uploads in flight, keeps what already went out and reports the rest once', async () => {
    const a = attachments()
    a.batch.add('/tmp/a/sent.pdf')
    a.batch.add('/tmp/a/slow.zip')
    a.batch.add('/tmp/a/slower.mp4')
    a.settle.get('/tmp/a/sent.pdf')!(true)
    const finish = a.batch.finish()
    expect(a.batch.cancel('用户停止了任务')).toBe(true)
    expect([...a.signals.values()].every(signal => signal.aborted)).toBe(true)
    expect(a.signals.get('/tmp/a/slow.zip')!.reason.message).toBe('用户停止了任务')
    expect(a.batch.cancel('已终止')).toBe(false)
    expect(await finish).toEqual(['/tmp/a/sent.pdf'])
    expect(a.cancelled).toEqual([['slow.zip', 'slower.mp4']])
    expect(a.errors).toEqual([])
    // A marker that shows up after the stop is not uploaded.
    const late = attachments()
    late.batch.add('/tmp/a/first.pdf')
    late.batch.cancel('用户停止了任务')
    expect(() => late.batch.add('/tmp/a/after-stop.pdf')).toThrow('用户停止了任务')
    expect(late.signals.has('/tmp/a/after-stop.pdf')).toBe(false)
  })

  test('an unexpected upload error is logged and not counted, never reported as cancelled', async () => {
    const errors: string[] = []
    const cancelled: string[][] = []
    const batch = new ChatAttachmentBatch({
      send: async () => { throw new Error('unexpected') },
      reportCancelled: names => { cancelled.push(names) },
      logError: event => { errors.push(event) },
    })
    batch.add('/tmp/a/report.pdf')
    expect(await batch.finish()).toEqual([])
    expect(errors).toEqual(['file delivery: chat attachment failed'])
    expect(cancelled).toEqual([])
  })
})

test('cloud file delivery receipts do not persist the initiator open_id', async () => {
  const f = fixture()
  f.batch.add('/tmp/report.pdf')
  await f.batch.finish()
  const receipt = f.saved.at(-1)!
  expect('managerOpenId' in receipt).toBe(false)
  // The grant still uses the live initiator from the delivery context.
  expect(f.grants[0][2]).toBe('user')
})

test('a turn without its own sender reads the initiator once for the grant and never persists it', async () => {
  const initiator = `ou_${'3c4d5e6f'.repeat(4)}`
  let lookups = 0
  const f = fixture({}, { ...context, managerOpenId: '', lookupManagerOpenId: async () => { lookups++; return initiator } })
  f.batch.add('/tmp/report.pdf'); f.batch.add('/tmp/video.mp4')
  expect(await f.batch.finish()).toEqual(['/tmp/report.pdf', '/tmp/video.mp4'])
  expect(lookups).toBe(1)
  expect(f.grants.map(args => args[2])).toEqual([initiator])
  expect(f.saved.every(receipt => !JSON.stringify(receipt).includes(initiator))).toBe(true)
  expect(f.cards.every(card => !JSON.stringify(card).includes(initiator))).toBe(true)

  // Nobody to grant management to: each file fails visibly, nothing is uploaded or shared.
  const unknown = fixture({}, { ...context, managerOpenId: '', lookupManagerOpenId: async () => '' })
  unknown.batch.add('/tmp/report.pdf')
  expect(await unknown.batch.finish()).toEqual([])
  expect(unknown.uploads).toEqual([])
  expect(unknown.folderCount()).toBe(0)
  expect(unknown.errors).toHaveLength(1)
  expect(unknown.errors[0]).toContain('无法确认本次交付发起人')
  expect(unknown.cards[0].files[0].status).toBe('failed')

  // Without a sender or a way to read one, the batch is still refused up front.
  expect(() => new FileDeliveryBatch({ ...context, managerOpenId: '' }, {} as FileDeliveryDeps)).toThrow('无法确认交付群或本次交付发起人')
})

test('legacy delivery receipts lose the persisted initiator open_id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-delivery-receipts-'))
  try {
    writeFileSync(join(dir, 'old.json'), JSON.stringify({ version: 1, id: 'old', chatId: 'chat',
      managerOpenId: 'ou_legacy', projectName: 'project', createdAt: 1 }))
    writeFileSync(join(dir, 'broken.json'), '{')
    expect(scrubLegacyDeliveryReceipts(dir)).toBe(1)
    const receipt = JSON.parse(readFileSync(join(dir, 'old.json'), 'utf8'))
    expect(receipt).toMatchObject({ id: 'old', chatId: 'chat', projectName: 'project' })
    expect(receipt.managerOpenId).toBeUndefined()
    expect(scrubLegacyDeliveryReceipts(dir)).toBe(0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
