import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, closeSync, constants, mkdtempSync, openSync, rmSync, truncateSync, writeFileSync, utimesSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { FeishuDriveClient, type FeishuDriveDeps } from './feishu-drive'
import { FeishuRequestError } from './feishu-retry'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function file(bytes: Buffer, name = 'report.bin') {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-drive-test-')); roots.push(root)
  const path = join(root, name); writeFileSync(path, bytes); return path
}

function deps(fetch: FeishuDriveDeps['fetch'], extra: Partial<FeishuDriveDeps> = {}): FeishuDriveDeps {
  // Answer the reconciliation listing with an empty folder unless a test handles it itself.
  const withListing: FeishuDriveDeps['fetch'] = (url, init) => new URL(url).pathname === '/open-apis/drive/v1/files' && (init.method ?? 'GET') === 'GET'
    ? Promise.resolve(Response.json({ code: 0, data: { files: [] } }))
    : fetch(url, init)
  return { fetch: withListing, getToken: async () => 'test-token', retry: async (_label, run) => run(), wait: async () => {}, intervalMs: 0, ...extra }
}
const folder = { token: 'folder', url: 'https://example.feishu.cn/drive/folder/folder' }

describe('Feishu Drive delivery transport', () => {
  test('reports the additional upload scope required by the folder rename endpoint', async () => {
    const client = new FeishuDriveClient(deps(async () => Response.json({ code: 99991672, msg: 'missing scope: original detail' }, {
      status: 400, headers: { 'x-tt-logid': 'rename-log-id' },
    })))
    const [result] = await Promise.allSettled([client.renameFolder(folder, '群名称')])
    expect(result.status).toBe('rejected')
    const error = (result as PromiseRejectedResult).reason
    expect(error.message).toContain('drive:file:upload')
    expect(error.message).toContain('code=99991672')
    expect(error.message).toContain('message=missing scope: original detail')
    expect(error.message).toContain('log_id=rename-log-id')
    expect(error).toMatchObject({ status: 400, code: 99991672, logId: 'rename-log-id' })
  })

  test('reads the live group name and updates the same folder title through the native API', async () => {
    let title = 'old title'
    const requests: Array<{ path: string; method?: string; body?: unknown }> = []
    const client = new FeishuDriveClient(deps(async (url, init) => {
      const path = new URL(url).pathname
      requests.push({ path, method: init.method, body: init.body ? JSON.parse(String(init.body)) : undefined })
      if (path.includes('/im/v1/chats/')) return Response.json({ code: 0, data: { name: '群的新名字' } })
      if (init.method === 'PATCH') {
        expect(new URL(url).searchParams.get('type')).toBe('folder')
        title = JSON.parse(String(init.body)).new_title
        return Response.json({ code: 0 })
      }
      return Response.json({ code: 0, data: { token: folder.token, name: title } })
    }))
    expect(await client.getChatName('chat')).toBe('群的新名字')
    const updated = await client.renameFolder(folder, '群的新名字')
    expect(updated).toEqual({ ...folder, name: '群的新名字' })
    expect(requests[1]).toEqual({ path: '/open-apis/drive/v1/files/folder', method: 'PATCH', body: { new_title: '群的新名字' } })
    expect(requests[2].path).toBe('/open-apis/drive/explorer/v2/folder/folder/meta')
  })

  test('uploads a real file above 30 MiB in ordered chunks and retries the same immutable part', async () => {
    const source = Buffer.alloc(32 * 1024 * 1024 + 123)
    const blockSize = 4 * 1024 * 1024
    for (let offset = 0; offset < source.length; offset += blockSize) source.fill(offset / blockSize + 1, offset, Math.min(source.length, offset + blockSize))
    const path = file(source)
    const parts: Buffer[] = []
    const firstForms: FormData[] = []
    let failedOnce = false
    const phases: string[] = []
    const uploaded: any[] = []
    let linkSharing = 'tenant_readable'
    const client = new FeishuDriveClient(deps(async (url, init) => {
      const endpoint = new URL(url).pathname
      phases.push(endpoint)
      if (endpoint.endsWith('/upload_prepare')) {
        const body = JSON.parse(String(init.body))
        expect(body.size).toBe(source.length)
        expect(body.parent_node).toBe(folder.token)
        return Response.json({ code: 0, data: { upload_id: 'upload', block_size: blockSize, block_num: 9 } })
      }
      if (endpoint.endsWith('/upload_part')) {
        const form = init.body as FormData
        const seq = Number(form.get('seq'))
        const bytes = Buffer.from(await (form.get('file') as Blob).arrayBuffer())
        expect(form.get('upload_id')).toBe('upload')
        expect(Number(form.get('size'))).toBe(bytes.length)
        expect(bytes.equals(source.subarray(seq * blockSize, (seq + 1) * blockSize))).toBe(true)
        if (seq === 0) firstForms.push(form)
        if (!failedOnce) { failedOnce = true; return Response.json({ code: 1, msg: 'gateway' }, { status: 502 }) }
        expect(seq).toBe(parts.length)
        parts.push(bytes)
        return Response.json({ code: 0 })
      }
      if (endpoint.endsWith('/upload_finish')) {
        expect(parts).toHaveLength(9)
        expect(JSON.parse(String(init.body))).toEqual({ upload_id: 'upload', block_num: 9 })
        return Response.json({ code: 0, data: { file_token: 'uploaded' } })
      }
      if (endpoint.endsWith('/public')) {
        expect(new URL(url).searchParams.get('type')).toBe('file')
        if (init.method === 'PATCH') {
          expect(JSON.parse(String(init.body))).toEqual({ link_share_entity: 'closed' })
          linkSharing = 'closed'
          return Response.json({ code: 0 })
        }
        return Response.json({ code: 0, data: { permission_public: { link_share_entity: linkSharing } } })
      }
      if (endpoint.endsWith('/batch_query')) {
        expect(linkSharing).toBe('closed')
        return Response.json({ code: 0, data: { metas: [{ doc_type: 'file', doc_token: 'uploaded', url: 'https://example.feishu.cn/file/uploaded' }] } })
      }
      throw new Error(`Unexpected endpoint ${endpoint}`)
    }, { retry: async (_label, operation) => {
      try { return await operation() } catch (error) {
        if (error instanceof FeishuRequestError && error.status === 502) return operation()
        throw error
      }
    } }))
    const result = await client.uploadFile(path, folder, item => uploaded.push({ ...item }))
    expect(result.bytes).toBe(source.length)
    expect(result.url).toBe('https://example.feishu.cn/file/uploaded')
    expect(createHash('sha256').update(Buffer.concat(parts)).digest('hex')).toBe(createHash('sha256').update(source).digest('hex'))
    expect(firstForms).toHaveLength(2)
    expect(firstForms[0]).not.toBe(firstForms[1])
    expect(phases.some(phase => phase.includes('/im/'))).toBe(false)
    expect(uploaded[0]).toMatchObject({ token: 'uploaded', url: '' })
    expect(uploaded.at(-1).url).toBe(result.url)
  })

  test('keeps a large upload alive through a network outage longer than the default retry budget', async () => {
    const source = Buffer.alloc(24 * 1024 * 1024, 7)
    const blockSize = 4 * 1024 * 1024
    const path = file(source)
    const refused = () => Object.assign(new TypeError('Unable to connect. Is the computer able to access the url?'), { code: 'ConnectionRefused' })
    let outage = 5
    const parts = new Set<number>()
    const policies: Array<{ label: string; recovery: boolean; signal: boolean }> = []
    const controller = new AbortController()
    const client = new FeishuDriveClient(deps(async (url, init) => {
      const endpoint = new URL(url).pathname
      if (endpoint.endsWith('/upload_prepare')) return Response.json({ code: 0, data: { upload_id: 'upload', block_size: blockSize, block_num: 6 } })
      if (endpoint.endsWith('/upload_part')) {
        const seq = Number((init.body as FormData).get('seq'))
        // The link drops mid-file and stays down for more attempts than the default 3.
        if (seq === 3 && outage-- > 0) throw refused()
        parts.add(seq)
        return Response.json({ code: 0 })
      }
      if (endpoint.endsWith('/upload_finish')) return Response.json({ code: 0, data: { file_token: 'uploaded' } })
      if (endpoint.endsWith('/public')) return Response.json({ code: 0, data: { permission_public: { link_share_entity: 'closed' } } })
      if (endpoint.endsWith('/batch_query')) return Response.json({ code: 0, data: { metas: [{ doc_type: 'file', doc_token: 'uploaded', url: 'https://example.feishu.cn/file/uploaded' }] } })
      throw new Error(`Unexpected endpoint ${endpoint}`)
    }, { retry: async (label, operation, options) => {
      policies.push({ label, recovery: !!options?.recovery, signal: options?.signal === controller.signal })
      // Recovery-window requests retry transient failures without a fixed attempt cap.
      for (let attempt = 0; ; attempt++) {
        try { return await operation() } catch (error) {
          if (!options?.recovery || attempt > 20) throw error
        }
      }
    } }))
    const result = await client.uploadFile(path, folder, () => {}, controller.signal)
    expect(result.url).toBe('https://example.feishu.cn/file/uploaded')
    expect([...parts].sort()).toEqual([0, 1, 2, 3, 4, 5])
    expect(outage).toBe(-1)
    // Every Drive request of a delivery gets the long recovery window; only link closing,
    // mandatory cleanup, ignores the caller's cancellation.
    const byLabel = (label: string) => policies.filter(item => item.label === label)
    expect(byLabel('上传交付文件分片').every(item => item.recovery && item.signal)).toBe(true)
    for (const label of ['准备上传交付文件', '完成交付文件上传', '读取交付文件链接']) expect(byLabel(label)).toEqual([{ label, recovery: true, signal: true }])
    for (const label of ['关闭交付文件链接分享', '核对交付文件链接分享']) expect(byLabel(label)).toEqual([{ label, recovery: true, signal: false }])
  })

  const refused = () => Object.assign(new TypeError('Unable to connect. Is the computer able to access the url?'), { code: 'ConnectionRefused' })
  const retryTransient: FeishuDriveDeps['retry'] = async (_label, operation, options) => {
    for (let attempt = 0; ; attempt++) {
      try { return await operation() } catch (error) {
        if (!options?.recovery || attempt > 20 || !(error instanceof TypeError)) throw error
      }
    }
  }
  const listing = (files: Array<{ token: string; name: string; type: string; url?: string }>) => Response.json({ code: 0, data: { files } })
  const unused: FeishuDriveDeps['fetch'] = async () => { throw new Error('unused') }

  test('checks the folder listing even when Explorer would still return metadata for a trashed folder', async () => {
    let trashed = true
    const client = new FeishuDriveClient({ ...deps(unused), fetch: async (url, init) => {
      const { pathname, searchParams } = new URL(url)
      if (pathname === '/open-apis/drive/v1/files') {
        expect(init.method).toBe('GET')
        expect(Object.fromEntries(searchParams)).toEqual({ folder_token: folder.token, page_size: '1' })
        return trashed ? Response.json({ code: '1061007', msg: 'file has been delete.' }, { status: 404 }) : listing([])
      }
      expect(pathname).toBe('/open-apis/drive/explorer/v2/folder/folder/meta')
      return Response.json({ code: 0, data: { token: folder.token, name: '项目群' } })
    } })
    await expect(client.getFolder(folder)).rejects.toMatchObject({ status: 404, code: 1061007 })
    trashed = false
    expect(await client.getFolder(folder)).toEqual({ ...folder, name: '项目群' })
  })

  test('a malformed listing is not proof of a deleted folder', async () => {
    const client = new FeishuDriveClient({ ...deps(unused), fetch: async () => Response.json({ code: 0, data: {} }) })
    await expect(client.getFolder(folder)).rejects.toThrow('群文件夹清单 MISS')
  })

  test('a lost upload_all response is reconciled from the folder listing instead of uploading a duplicate', async () => {
    const path = file(Buffer.from('PDF contents'), 'report.pdf')
    let uploads = 0
    const files = [{ token: 'older', name: 'report.pdf', type: 'file' }]
    const listQueries: URLSearchParams[] = []
    const client = new FeishuDriveClient({ ...deps(unused), fetch: async (url) => {
      const { pathname, searchParams } = new URL(url)
      if (pathname === '/open-apis/drive/v1/files') { listQueries.push(searchParams); return listing([...files].reverse()) }
      if (pathname.endsWith('/upload_all')) {
        uploads++
        // The file is created, but the response never comes back.
        files.push({ token: 'saved', name: 'report.pdf', type: 'file' })
        throw refused()
      }
      if (pathname.endsWith('/public')) return Response.json({ code: 0, data: { permission_public: { link_share_entity: 'closed' } } })
      if (pathname.endsWith('/batch_query')) return Response.json({ code: 0, data: { metas: [{ doc_type: 'file', doc_token: 'saved', url: 'https://example.feishu.cn/file/saved' }] } })
      throw new Error(`Unexpected endpoint ${pathname}`)
    }, retry: retryTransient })
    const result = await client.uploadFile(path, folder, () => {})
    expect(result).toMatchObject({ token: 'saved', url: 'https://example.feishu.cn/file/saved' })
    expect(uploads).toBe(1)
    expect(listQueries).toHaveLength(2)
    expect(Object.fromEntries(listQueries[0]!)).toEqual({ page_size: '50', order_by: 'CreatedTime', direction: 'DESC', folder_token: folder.token })
  })

  test('a lost upload_finish response is reconciled, and a replay rejection still finds the finished file', async () => {
    for (const replay of ['found at once', 'delayed listing', 'rejected']) {
      const path = file(Buffer.alloc(21 * 1024 * 1024, 1))
      const files: Array<{ token: string; name: string; type: string }> = []
      let finishes = 0, lists = 0
      const client = new FeishuDriveClient({ ...deps(unused), fetch: async (url) => {
        const { pathname } = new URL(url)
        if (pathname === '/open-apis/drive/v1/files') {
          lists++
          // The listing may lag behind the first finish, even through the second check.
          const stale = replay === 'rejected' ? lists <= 3 : replay === 'delayed listing' && lists === 2
          return listing(stale ? [] : files)
        }
        if (pathname.endsWith('/upload_prepare')) return Response.json({ code: 0, data: { upload_id: 'upload', block_size: 4 * 1024 * 1024, block_num: 6 } })
        if (pathname.endsWith('/upload_part')) return Response.json({ code: 0 })
        if (pathname.endsWith('/upload_finish')) {
          if (++finishes === 1) { files.push({ token: 'finished', name: 'report.bin', type: 'file' }); throw refused() }
          return Response.json({ code: 1061002, msg: 'upload already finished' }, { status: 400 })
        }
        if (pathname.endsWith('/public')) return Response.json({ code: 0, data: { permission_public: { link_share_entity: 'closed' } } })
        if (pathname.endsWith('/batch_query')) return Response.json({ code: 0, data: { metas: [{ doc_type: 'file', doc_token: 'finished', url: 'https://example.feishu.cn/file/finished' }] } })
        throw new Error(`Unexpected endpoint ${pathname}`)
      }, retry: retryTransient })
      const result = await client.uploadFile(path, folder, () => {})
      expect(result.token).toBe('finished')
      expect(finishes).toBe(replay === 'rejected' ? 2 : 1)
      if (replay === 'delayed listing') expect(lists).toBe(3)
    }
  })

  test('without permission to list the folder a lost create is simply sent again', async () => {
    const path = file(Buffer.from('PDF contents'), 'report.pdf')
    let uploads = 0
    const client = new FeishuDriveClient({ ...deps(unused), fetch: async (url) => {
      const { pathname } = new URL(url)
      if (pathname === '/open-apis/drive/v1/files') return Response.json({ code: 1061004, msg: 'forbidden' }, { status: 403 })
      if (pathname.endsWith('/upload_all')) {
        if (++uploads === 1) throw refused()
        return Response.json({ code: 0, data: { file_token: 'saved' } })
      }
      if (pathname.endsWith('/public')) return Response.json({ code: 0, data: { permission_public: { link_share_entity: 'closed' } } })
      if (pathname.endsWith('/batch_query')) return Response.json({ code: 0, data: { metas: [{ doc_type: 'file', doc_token: 'saved', url: 'https://example.feishu.cn/file/saved' }] } })
      throw new Error(`Unexpected endpoint ${pathname}`)
    }, retry: retryTransient })
    expect((await client.uploadFile(path, folder, () => {})).token).toBe('saved')
    expect(uploads).toBe(2)
  })

  test('a lost folder creation is reconciled from the app root listing', async () => {
    let creates = 0
    const roots: string[] = []
    const entries: Array<{ token: string; name: string; type: string; url: string }> = [
      { token: 'other', name: 'vlog', type: 'file', url: 'https://example.feishu.cn/file/other' },
    ]
    const client = new FeishuDriveClient({ ...deps(unused), fetch: async (url) => {
      const { pathname, searchParams } = new URL(url)
      if (pathname === '/open-apis/drive/v1/files') { roots.push(searchParams.get('folder_token') ?? 'root'); return listing(entries) }
      if (pathname.endsWith('/create_folder')) {
        creates++
        entries.unshift({ token: 'created', name: 'vlog', type: 'folder', url: 'https://example.feishu.cn/drive/folder/created' })
        throw refused()
      }
      throw new Error(`Unexpected endpoint ${pathname}`)
    }, retry: retryTransient })
    expect(await client.createFolder('vlog')).toEqual({ token: 'created', url: 'https://example.feishu.cn/drive/folder/created' })
    expect(creates).toBe(1)
    expect(roots).toEqual(['root', 'root'])
  })

  test('uses upload_all for a small file and preserves its uploaded identity if metadata fails', async () => {
    const path = file(Buffer.from('PDF contents'), '中文.pdf')
    const identities: any[] = []
    const requests: string[] = []
    const client = new FeishuDriveClient(deps(async (url, init) => {
      requests.push(url)
      if (url.endsWith('/upload_all')) {
        const form = init.body as FormData
        expect(form.get('file_name')).toBe('中文.pdf')
        expect(await (form.get('file') as Blob).text()).toBe('PDF contents')
        return Response.json({ code: 0, data: { file_token: 'saved', url: 'https://example.feishu.cn/file/saved' } })
      }
      if (new URL(url).pathname.endsWith('/public')) return Response.json({ code: 0, data: { permission_public: { link_share_entity: 'closed' } } })
      return Response.json({ code: 1061004, msg: 'forbidden' }, { status: 403 })
    }))
    await expect(client.uploadFile(path, folder, item => identities.push({ ...item }))).rejects.toThrow('forbidden')
    expect(requests).toHaveLength(4)
    expect(identities).toEqual([{ token: 'saved', url: '', name: '中文.pdf', bytes: 12 }])
  })

  for (const failure of ['patch denied', 'still tenant readable', 'missing permission data', 'read denied']) {
    test(`does not publish an uploaded file if link isolation fails: ${failure}`, async () => {
      const path = file(Buffer.from('private report'))
      const identities: any[] = []
      let linkQueries = 0
      const client = new FeishuDriveClient(deps(async (url, init) => {
        if (url.endsWith('/upload_all')) return Response.json({ code: 0, data: { file_token: 'saved' } })
        if (new URL(url).pathname.endsWith('/public')) {
          if ((init.method === 'PATCH' && failure === 'patch denied') || (init.method === 'GET' && failure === 'read denied')) {
            return Response.json({ code: 1061004, msg: 'permission denied' }, { status: 403 })
          }
          if (init.method === 'PATCH') return Response.json({ code: 0 })
          return Response.json({ code: 0, data: failure === 'missing permission data' ? {} : { permission_public: { link_share_entity: 'tenant_readable' } } })
        }
        linkQueries++
        throw new Error('must not look up or publish the file link')
      }))
      await expect(client.uploadFile(path, folder, item => identities.push({ ...item }))).rejects.toThrow(
        failure.endsWith('denied') ? 'permission denied' : '链接分享未关闭',
      )
      expect(linkQueries).toBe(0)
      expect(identities).toEqual([{ token: 'saved', url: '', name: 'report.bin', bytes: 14 }])
    })
  }

  for (const interrupt of ['receipt write failure', 'cancellation after upload', 'cancellation during permission update']) {
    test(`closes uploaded file sharing before surfacing ${interrupt}`, async () => {
      const path = file(Buffer.from('private report'))
      const controller = new AbortController()
      const permissions: string[] = []
      let linkQueries = 0
      const client = new FeishuDriveClient(deps(async (url, init) => {
        if (url.endsWith('/upload_all')) return Response.json({ code: 0, data: { file_token: 'saved' } })
        if (new URL(url).pathname.endsWith('/public')) {
          permissions.push(init.method!)
          if (interrupt === 'cancellation during permission update' && init.method === 'PATCH') controller.abort(new DOMException('delivery cancelled', 'AbortError'))
          expect(init.signal!.aborted).toBe(false)
          return Response.json({ code: 0, data: { permission_public: { link_share_entity: 'closed' } } })
        }
        linkQueries++
        throw new Error('must not publish a cancelled or unrecorded delivery')
      }))
      await expect(client.uploadFile(path, folder, () => {
        if (interrupt === 'receipt write failure') throw new Error('receipt disk full')
        if (interrupt === 'cancellation after upload') controller.abort(new DOMException('delivery cancelled', 'AbortError'))
      }, controller.signal)).rejects.toThrow(interrupt === 'receipt write failure' ? 'receipt disk full' : 'delivery cancelled')
      expect(permissions).toEqual(['PATCH', 'GET'])
      expect(linkQueries).toBe(0)
    })
  }

  test('preserves both receipt persistence and mandatory link-closing failures', async () => {
    const path = file(Buffer.from('private report'))
    let closes = 0
    const client = new FeishuDriveClient(deps(async (url) => {
      if (url.endsWith('/upload_all')) return Response.json({ code: 0, data: { file_token: 'saved' } })
      closes++
      return Response.json({ code: 1061004, msg: 'permission denied' }, { status: 403 })
    }))
    const result = await Promise.allSettled([client.uploadFile(path, folder, () => { throw new Error('receipt disk full') })])
    expect(result[0].status).toBe('rejected')
    const error = (result[0] as PromiseRejectedResult).reason
    expect(error).toBeInstanceOf(AggregateError)
    expect(error.message).toContain('receipt disk full')
    expect(error.message).toContain('permission denied')
    expect(error.errors).toHaveLength(2)
    expect(closes).toBe(1)
  })

  test('does not complete multipart upload if the source changes during transmission', async () => {
    const path = file(Buffer.alloc(21 * 1024 * 1024))
    let finishes = 0
    const client = new FeishuDriveClient(deps(async (url, init) => {
      if (url.endsWith('/upload_prepare')) return Response.json({ code: 0, data: { upload_id: 'id', block_size: 4 * 1024 * 1024, block_num: 6 } })
      if (url.endsWith('/upload_part')) {
        if ((init.body as FormData).get('seq') === '0') utimesSync(path, new Date(1), new Date(1))
        return Response.json({ code: 0 })
      }
      finishes++
      throw new Error('Should not complete changed source')
    }))
    await expect(client.uploadFile(path, folder, () => {})).rejects.toThrow('上传期间被修改')
    expect(finishes).toBe(0)
  })

  test('reads multipart parts only up to the checked size and refuses a source that grew during upload', async () => {
    const source = Buffer.alloc(21 * 1024 * 1024, 3)
    const path = file(source)
    let sent = 0, finishes = 0
    const client = new FeishuDriveClient(deps(async (url, init) => {
      if (url.endsWith('/upload_prepare')) return Response.json({ code: 0, data: { upload_id: 'id', block_size: 4 * 1024 * 1024, block_num: 6 } })
      if (url.endsWith('/upload_part')) {
        const form = init.body as FormData
        if (form.get('seq') === '0') appendFileSync(path, Buffer.alloc(4 * 1024 * 1024, 4))
        sent += (form.get('file') as Blob).size
        return Response.json({ code: 0 })
      }
      finishes++
      throw new Error('Should not complete a grown source')
    }))
    const error = await client.uploadFile(path, folder, () => {}).then(() => undefined, error => error)
    expect(error?.message).toBe('交付文件在上传期间被修改，未完成上传')
    expect(sent).toBe(source.length)
    expect(finishes).toBe(0)
  })

  // The session checked the path before queueing it: the upload checks again through its own
  // descriptor, so a path replaced in between neither blocks the open nor grows what is read.
  test('reads a small upload only up to the checked size and refuses a file that grew after the check', async () => {
    const path = file(Buffer.alloc(1024, 1))
    let requests = 0
    const client = new FeishuDriveClient(deps(async () => { requests++; throw new Error('a changed file must not upload') }))
    const probe = await open(path, 'r'); const handle = Object.getPrototypeOf(probe); await probe.close()
    const { stat, read } = handle
    let grown = false, bytesRead = 0
    handle.stat = async function (this: unknown, ...args: unknown[]) {
      const stats = await stat.apply(this, args)
      if (!grown) { grown = true; appendFileSync(path, Buffer.alloc(8 * 1024 * 1024, 2)) }
      return stats
    }
    handle.read = async function (this: unknown, ...args: unknown[]) {
      const result = await read.apply(this, args); bytesRead += result.bytesRead; return result
    }
    try {
      const error = await client.uploadFile(path, folder, () => {}).then(() => undefined, error => error)
      expect(error?.message).toBe('交付文件在读取时发生变化')
    } finally { handle.stat = stat; handle.read = read }
    expect(bytesRead).toBe(1024)
    expect(requests).toBe(0)
  })

  test.skipIf(process.platform === 'win32')('refuses a path replaced by a FIFO at once instead of blocking on the open', async () => {
    const path = file(Buffer.from('checked'), 'pipe.bin')
    rmSync(path); execFileSync('mkfifo', [path])
    let requests = 0
    const client = new FeishuDriveClient(deps(async () => { requests++; throw new Error('a FIFO must not upload') }))
    let timer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      client.uploadFile(path, folder, () => {}).then(() => 'uploaded', error => error),
      new Promise(resolve => { timer = setTimeout(() => resolve('blocked'), 3000) }),
    ])
    clearTimeout(timer)
    // Release a regressed blocking open so it cannot outlive the test.
    if (settled === 'blocked') closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK))
    expect((settled as Error)?.message).toBe('交付路径不是普通文件')
    expect(requests).toBe(0)
  })

  test('surfaces account upload limits without switching transport', async () => {
    const path = file(Buffer.alloc(31 * 1024 * 1024))
    const requests: string[] = []
    const client = new FeishuDriveClient(deps(async url => {
      requests.push(url)
      return Response.json({ code: 1061043, msg: 'file size beyond limit' }, { status: 400 })
    }))
    await expect(client.uploadFile(path, folder, () => {})).rejects.toThrow('file size beyond limit')
    expect(requests).toEqual(['https://open.feishu.cn/open-apis/drive/v1/files/upload_prepare'])
  })

  test('a file above 1 GiB still requests one original upload and never splits on quota, permission or network failure', async () => {
    const path = file(Buffer.alloc(0), 'large.mp4')
    const size = 1024 ** 3 + 17
    truncateSync(path, size)
    for (const [status, code] of [[400, 1061061], [403, 1061073], [503, 1], [413, 0]]) {
      const attempts: object[] = []
      const client = new FeishuDriveClient(deps(async (url, init) => {
        expect(url).toEndWith('/upload_prepare')
        attempts.push(JSON.parse(String(init.body)))
        return Response.json({ code, msg: 'rejected' }, { status })
      }))
      await expect(client.uploadDeliverable(path, folder, () => {})).rejects.toThrow('rejected')
      expect(attempts).toEqual([{ file_name: 'large.mp4', parent_type: 'explorer', parent_node: 'folder', size }])
    }
  })

  test('a size rejection at finish can split, and a missing encoder preserves the delivered volumes', async () => {
    const path = file(Buffer.alloc(21 * 1024 ** 2), 'capture.mov')
    const packages: string[] = []
    const client = new FeishuDriveClient(deps(async (url, init) => {
      if (url.endsWith('/upload_prepare')) return Response.json({ code: 0, data: { upload_id: 'id', block_size: 4 * 1024 ** 2, block_num: 6 } })
      if (url.endsWith('/upload_part')) return Response.json({ code: 0 })
      if (url.endsWith('/upload_finish')) return Response.json({ code: '1061043', msg: 'size limit' }, { status: 400 })
      if (url.endsWith('/upload_all')) {
        packages.push(String((init.body as FormData).get('file_name')))
        return Response.json({ code: 0, data: { file_token: 't' + packages.length } })
      }
      if (url.includes('/public?')) return Response.json({ code: 0, data: { permission_public: { link_share_entity: 'closed' } } })
      if (url.endsWith('/batch_query')) return Response.json({ code: 0, data: { metas: [{
        doc_token: 't' + packages.length, doc_type: 'file', url: 'https://example.test/' + packages.length,
      }] } })
      throw new Error('unexpected request')
    }, { makePreview: async () => { throw new Error('FFmpeg missing') } }))
    const outcome = await client.uploadDeliverable(path, folder, () => {})
    expect(packages).toEqual(['capture.mov.001', 'capture.mov.002'])
    expect(outcome.parts?.length).toBe(2)
    expect(outcome.previewError).toBe('FFmpeg missing')
    expect(outcome.preview).toBeUndefined()
  })

  test('a size code during access checks does not re-upload an already created file', async () => {
    const path = file(Buffer.alloc(21 * 1024 ** 2), 'created.bin')
    let created = 0
    const client = new FeishuDriveClient(deps(async url => {
      if (url.endsWith('/upload_prepare')) return Response.json({ code: 0, data: { upload_id: 'id', block_size: 4 * 1024 ** 2, block_num: 6 } })
      if (url.endsWith('/upload_part')) return Response.json({ code: 0 })
      if (url.endsWith('/upload_finish')) { created++; return Response.json({ code: 0, data: { file_token: 'saved' } }) }
      if (url.includes('/public?')) return Response.json({ code: 1061043, msg: 'permission failure' }, { status: 400 })
      throw new Error('must not create additional parts')
    }))
    await expect(client.uploadDeliverable(path, folder, () => {})).rejects.toThrow('permission failure')
    expect(created).toBe(1)
  })

  test('a merge that is still over limit adds just the mobile preview, never a second set of volumes', async () => {
    const path = file(Buffer.alloc(21 * 1024 ** 2), 'restored.mp4')
    const old = [1, 2].map(i => ({ name: 'restored.mp4.00' + i, token: 'old' + i, url: 'https://example.test/' + i, bytes: 11 * 1024 ** 2 }))
    const sent: string[] = []
    const client = new FeishuDriveClient(deps(async (url, init) => {
      if (url.endsWith('/upload_prepare')) return Response.json({ code: 1061043, msg: 'size limit' }, { status: 400 })
      if (url.endsWith('/upload_all')) {
        sent.push(String((init.body as FormData).get('file_name')))
        return Response.json({ code: 0, data: { file_token: 'preview' } })
      }
      if (url.includes('/public?')) return Response.json({ code: 0, data: { permission_public: { link_share_entity: 'closed' } } })
      if (url.endsWith('/batch_query')) return Response.json({ code: 0, data: { metas: [{
        doc_token: 'preview', doc_type: 'file', url: 'https://example.test/preview',
      }] } })
      throw new Error('unexpected request')
    }, { makePreview: async (_input, _limit, upload) => upload(file(Buffer.from('preview'))) }))
    const outcome = await client.uploadDeliverable(path, folder, () => {}, undefined, old)
    expect(sent).toEqual(['restored.手机预览.mp4'])
    expect(outcome.parts).toEqual(old)
    expect(outcome.preview?.url).toBe('https://example.test/preview')
  })

  test('checks both initiator management and group viewing permissions by a fresh read', async () => {
    const grants: any[] = []
    const client = new FeishuDriveClient(deps(async (_url, init) => {
      if (init.method === 'POST') { grants.push(JSON.parse(String(init.body))); return Response.json({ code: 0, data: {} }) }
      return Response.json({ code: 0, data: { items: grants } })
    }))
    await client.grantFolderAccess(folder, 'chat', 'initiator')
    expect(grants).toEqual([
      { member_type: 'openid', member_id: 'initiator', perm: 'full_access', type: 'user' },
      { member_type: 'openchat', member_id: 'chat', perm: 'view', type: 'chat' },
    ])
    const denied = new FeishuDriveClient(deps(async () => Response.json({ code: 0, data: { items: [] } })))
    await expect(denied.grantFolderAccess(folder, 'chat', 'initiator')).rejects.toThrow('权限未生效')
  })

  test('serializes overlapping requests and rejects malformed successful responses', async () => {
    let active = 0
    let maximum = 0
    const client = new FeishuDriveClient(deps(async () => {
      active++; maximum = Math.max(maximum, active)
      await new Promise(resolve => setTimeout(resolve, 2))
      active--
      return Response.json({ code: 0, data: folder })
    }))
    await Promise.all([client.createFolder('one'), client.createFolder('two'), client.createFolder('three')])
    expect(maximum).toBe(1)
    const broken = new FeishuDriveClient(deps(async () => Response.json({ code: 0, data: {} })))
    await expect(broken.createFolder('test')).rejects.toThrow('交付文件夹 MISS')
  })

  test('sends the folder name as a JSON body accepted by the Drive gateway', async () => {
    let body: unknown
    let contentType: string | null = null
    const client = new FeishuDriveClient(deps(async (_url, init) => {
      contentType = new Headers(init.headers).get('content-type')
      body = JSON.parse(String(init.body))
      return Response.json({ code: 0, data: { token: 'created', url: 'https://example.feishu.cn/drive/folder/created' } })
    }))
    expect(await client.createFolder('BTW 项目群')).toEqual({
      token: 'created', url: 'https://example.feishu.cn/drive/folder/created',
    })
    expect(contentType as string | null).toBe('application/json; charset=utf-8')
    expect(body).toEqual({ name: 'BTW 项目群', folder_token: '' })
  })

  test('retries a folder request whose body the gateway never received', async () => {
    let attempts = 0
    const client = new FeishuDriveClient(deps(async () => {
      attempts++
      if (attempts === 1) {
        return Response.json({
          code: 9499,
          msg: 'Missing required parameter: name. Missing required parameter path: name, Please check and modify accordingly.',
        }, { status: 400 })
      }
      return Response.json({ code: 0, data: { token: 'created', url: 'https://example.feishu.cn/drive/folder/created' } })
    }))
    expect(await client.createFolder('adventure_paradise')).toEqual({
      token: 'created', url: 'https://example.feishu.cn/drive/folder/created',
    })
    expect(attempts).toBe(2)
  })

  test('does not retry other rejections of the folder request', async () => {
    let attempts = 0
    const client = new FeishuDriveClient(deps(async () => {
      attempts++
      return Response.json({ code: 99991672, msg: 'no permission' }, { status: 400 })
    }))
    await expect(client.createFolder('adventure_paradise')).rejects.toThrow('99991672')
    expect(attempts).toBe(1)
  })

  test('gives up after three folder requests whose bodies never arrived', async () => {
    let attempts = 0
    const client = new FeishuDriveClient(deps(async () => {
      attempts++
      return Response.json({
        code: 9499,
        msg: 'Missing required parameter: name. Missing required parameter path: name, Please check and modify accordingly.',
      }, { status: 400 })
    }))
    await expect(client.createFolder('adventure_paradise')).rejects.toThrow('9499')
    expect(attempts).toBe(3)
  })

  test('rejects an empty folder name before making a Drive request', async () => {
    let requests = 0
    const client = new FeishuDriveClient(deps(async () => {
      requests++
      return Response.json({ code: 0, data: folder })
    }))
    await expect(client.createFolder('  ')).rejects.toThrow('交付文件夹名称 MISS')
    expect(requests).toBe(0)
  })

  test('cancels an active request and prevents queued requests from reaching Feishu', async () => {
    const controller = new AbortController()
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    let requests = 0
    const client = new FeishuDriveClient(deps(async (_url, init) => {
      requests++; entered()
      return new Promise<Response>((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true }))
    }))
    const first = client.createFolder('first', controller.signal)
    const queued = client.createFolder('queued', controller.signal)
    const observed = Promise.allSettled([first, queued])
    await started
    controller.abort(new DOMException('cancel delivery', 'AbortError'))
    const results = await observed
    expect(results.every(result => result.status === 'rejected' && result.reason.name === 'AbortError')).toBe(true)
    expect(requests).toBe(1)
  })

  test('cancelling a queued request takes effect at once while another chat is still uploading', async () => {
    const chats: string[] = []
    let entered!: () => void
    let finish!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const client = new FeishuDriveClient(deps(async url => {
      chats.push(new URL(url).pathname.split('/').at(-1)!)
      if (chats.length === 1) await new Promise<void>(resolve => { finish = resolve; entered() })
      return Response.json({ code: 0, data: { name: 'group' } })
    }))
    const controller = new AbortController()
    const uploading = client.getChatName('uploading')
    const queued = client.getChatName('queued', controller.signal).then(() => 'sent', error => error.message)
    const next = client.getChatName('next')
    await started
    controller.abort(new DOMException('cancel delivery', 'AbortError'))
    const outcome = await Promise.race([queued, new Promise(resolve => setTimeout(() => resolve('still waiting'), 500))])
    expect(chats).toEqual(['uploading'])
    finish()
    await Promise.all([uploading, queued, next])
    expect(outcome).toBe('cancel delivery')
    expect(chats).toEqual(['uploading', 'next'])
  })

  test('only a size rejection splits the original and adds an independently secured mobile preview', async () => {
    const source = Buffer.alloc(45 * 1024 * 1024 + 777)
    for (let i = 0; i < source.length; i += 4096) source[i] = (i / 4096) & 0xff
    const path = file(source, 'recording.mp4')
    const blockSize = 4 * 1024 * 1024
    const uploadedBlobs = new Map<string, Buffer[]>()
    const uploadNames = new Map<string, string>()
    const closedTokens = new Set<string>()
    let uploadCounter = 0
    let attemptedOriginal = false

    const client = new FeishuDriveClient(deps(async (url, init) => {
      const endpoint = new URL(url).pathname
      if (endpoint.endsWith('/upload_all')) {
        const form = init.body as FormData
        const token = `tok_${++uploadCounter}`
        const bytes = Buffer.from(await (form.get('file') as Blob).arrayBuffer())
        uploadedBlobs.set(token, [bytes])
        uploadNames.set(token, String(form.get('file_name')))
        return Response.json({ code: 0, data: { file_token: token } })
      }
      if (endpoint.endsWith('/upload_prepare')) {
        const body = JSON.parse(String(init.body))
        if (!attemptedOriginal) {
          expect(body.file_name).toBe('recording.mp4')
          expect(body.size).toBe(source.length)
          attemptedOriginal = true
          return Response.json({ code: 1061043, msg: 'file size beyond limit' }, { status: 400 })
        }
        const id = `up_${++uploadCounter}`
        uploadedBlobs.set(id, [])
        uploadNames.set(id, body.file_name)
        return Response.json({
          code: 0,
          data: { upload_id: id, block_size: blockSize, block_num: Math.ceil(body.size / blockSize) },
        })
      }
      if (endpoint.endsWith('/upload_part')) {
        const form = init.body as FormData
        const id = String(form.get('upload_id'))
        const seq = Number(form.get('seq'))
        const bytes = Buffer.from(await (form.get('file') as Blob).arrayBuffer())
        const arr = uploadedBlobs.get(id)!
        expect(seq).toBe(arr.length)
        arr.push(bytes)
        return Response.json({ code: 0 })
      }
      if (endpoint.endsWith('/upload_finish')) {
        const body = JSON.parse(String(init.body))
        const token = `tok_${body.upload_id}`
        uploadedBlobs.set(token, uploadedBlobs.get(body.upload_id)!)
        uploadNames.set(token, uploadNames.get(body.upload_id)!)
        return Response.json({ code: 0, data: { file_token: token } })
      }
      if (endpoint.endsWith('/public')) {
        const token = endpoint.split('/').at(-2)!
        if (init.method === 'PATCH') closedTokens.add(token)
        return Response.json({ code: 0, data: { permission_public: { link_share_entity: closedTokens.has(token) ? 'closed' : 'tenant_readable' } } })
      }
      if (endpoint.endsWith('/batch_query')) {
        const body = JSON.parse(String(init.body))
        const docToken = body.request_docs[0].doc_token
        expect(closedTokens.has(docToken)).toBe(true)
        return Response.json({
          code: 0,
          data: { metas: [{ doc_type: 'file', doc_token: docToken, url: `https://example.feishu.cn/file/${docToken}` }] },
        })
      }
      throw new Error(`Unexpected endpoint ${endpoint}`)
    }, {
      splitPartBytes: 22 * 1024 * 1024,
      makePreview: async (input, limit, upload) => {
        expect(input).toBe(path)
        expect(limit).toBe(22 * 1024 * 1024)
        return upload(file(Buffer.from('preview'), 'preview.mp4'))
      },
    }))

    const progresses: any[] = []
    const outcome = await client.uploadDeliverable(path, folder, state => progresses.push(structuredClone(state)))
    expect(outcome.bytes).toBe(source.length)
    expect(outcome.splitKind).toBe('raw')
    expect(outcome.preview?.name).toBe('recording.手机预览.mp4')
    expect(closedTokens.size).toBe(4)
    expect(outcome.totalParts).toBe(3)
    expect(outcome.parts?.map(part => part.name)).toEqual([
      'recording.mp4.001',
      'recording.mp4.002',
      'recording.mp4.003',
    ])
    const reassembled = Buffer.concat(
      outcome.parts!.map(part => Buffer.concat(uploadedBlobs.get(part.token)!)),
    )
    expect(createHash('sha256').update(reassembled).digest('hex')).toBe(createHash('sha256').update(source).digest('hex'))
    expect(progresses.at(-1).parts).toHaveLength(3)
  })
})
