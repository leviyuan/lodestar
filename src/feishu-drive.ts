import { constants, type Stats } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { basename } from 'node:path'
import { networkFetch } from './network'
import { getTenantToken } from './feishu'
import { config } from './config'
import { openApiBaseFor } from './feishu-endpoint'
import { logDiagnostic } from './log'
import { FeishuRequestError, readFeishuResponse, withFeishuRetry } from './feishu-retry'
import type { DeliveredFile, DeliveredFileOutcome, DeliveryFolder, GroupDeliveryFolder } from './file-delivery-types'
import { planDeliverySplitParts, readVirtualPartRange, type VirtualSplitPart } from './zip-split'

const DRIVE_SINGLE_UPLOAD_BYTES = 20 * 1024 * 1024
const MAX_CHUNK_BYTES = 20 * 1024 * 1024
/** 飞书云空间单文件上传上限 1 GB（1 GiB）；超出时自动分包后再逐包上传。 */
export const DRIVE_MAX_SINGLE_FILE_BYTES = 1024 * 1024 * 1024
/** 自动分包的单包目标上限（900 MiB，留足余量并对齐 4 MiB / 20 MiB 分片粒度）。 */
export const DRIVE_SPLIT_PART_BYTES = 900 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 60_000
/** A folder is created once per project; a lost request body must not end the delivery. */
const CREATE_FOLDER_ATTEMPTS = 3

export function requireDriveUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('云空间链接 MISS')
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('云空间链接无效')
  return url.href
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} MISS`)
  return value
}

/** The Drive gateway answers 9499 when it cannot parse the request body at all — an
 * empty body reads as "Missing required parameter: name", a truncated body as "Bad
 * Request". Both mean the bytes never arrived, not that a value was rejected. */
function isRejectedUnparsedBody(error: unknown): boolean {
  return error instanceof FeishuRequestError && String(error.code) === '9499'
}

export interface FeishuDriveDeps {
  fetch(input: string, init: RequestInit): Promise<Response>
  getToken(): Promise<string>
  retry<T>(label: string, operation: () => Promise<T>): Promise<T>
  wait(ms: number): Promise<void>
  intervalMs: number
  maxSingleFileBytes?: number
  splitPartBytes?: number
}

/** Requests are serialized because Drive upload/folder APIs disallow concurrent calls. */
export class FeishuDriveClient {
  private queue: Promise<void> = Promise.resolve()
  private lastStartedAt = 0

  constructor(private readonly deps: FeishuDriveDeps = {
    fetch: networkFetch,
    getToken: getTenantToken,
    retry: withFeishuRetry,
    wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
    intervalMs: 250,
  }) {}

  private request(label: string, path: string, method = 'GET', body?: () => object | FormData, cancelled?: AbortSignal): Promise<any> {
    const run = this.queue.then(() => this.deps.retry(label, async () => {
      cancelled?.throwIfAborted()
      const token = await this.deps.getToken()
      const data = body?.()
      const multipart = data instanceof FormData
      const delay = this.deps.intervalMs - (Date.now() - this.lastStartedAt)
      if (delay > 0) await this.deps.wait(delay)
      cancelled?.throwIfAborted()
      this.lastStartedAt = Date.now()
      const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      const controller = new AbortController()
      const timeout = () => controller.abort(deadline.reason)
      const cancel = () => controller.abort(cancelled!.reason)
      deadline.addEventListener('abort', timeout, { once: true })
      cancelled?.addEventListener('abort', cancel, { once: true })
      const signal = controller.signal
      try {
        const response = await this.deps.fetch(`${openApiBaseFor(config.feishu.domain)}${path}`, {
          method,
          // Match the media type required by Feishu's Drive endpoints exactly.
          headers: { Authorization: `Bearer ${token}`, ...(!multipart && data !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}) },
          ...(data !== undefined ? { body: multipart ? data : JSON.stringify(data) } : {}),
          signal,
        })
        return (await readFeishuResponse(response, label)).data
      } catch (error) {
        if (signal.aborted && signal.reason?.name === 'TimeoutError') throw signal.reason
        throw error
      } finally {
        deadline.removeEventListener('abort', timeout)
        cancelled?.removeEventListener('abort', cancel)
      }
    }))
    // Release the queue on failure without changing the result seen by this caller.
    this.queue = run.then(() => {}, () => {})
    return run
  }

  async createFolder(name: string, signal?: AbortSignal): Promise<DeliveryFolder> {
    const folderName = requiredString(name, '交付文件夹名称')
    const create = () => this.request('创建交付文件夹', '/drive/v1/files/create_folder', 'POST', () => ({ name: folderName, folder_token: '' }), signal)
    let result: any
    for (let attempt = 0; ; attempt++) {
      try {
        result = await create()
        break
      } catch (error) {
        if (!isRejectedUnparsedBody(error) || attempt >= CREATE_FOLDER_ATTEMPTS - 1) throw error
        // The gateway rejects such a request before anything is created, so resending
        // the same body cannot produce a second folder for this delivery.
        logDiagnostic('feishu folder request retried', { code: 9499 })
        await this.deps.wait(attempt === 0 ? 1000 : 2000)
        signal?.throwIfAborted()
      }
    }
    return { token: requiredString(result?.token, '交付文件夹'), url: requireDriveUrl(result?.url) }
  }

  async getChatName(chatId: string, signal?: AbortSignal): Promise<string> {
    const result = await this.request('读取群名称', `/im/v1/chats/${encodeURIComponent(chatId)}`, 'GET', undefined, signal)
    return requiredString(result?.name, '群名称')
  }

  async getFolder(folder: DeliveryFolder, signal?: AbortSignal): Promise<GroupDeliveryFolder> {
    const result = await this.request('读取群文件夹', `/drive/explorer/v2/folder/${encodeURIComponent(folder.token)}/meta`, 'GET', undefined, signal)
    const token = requiredString(result?.token, '群文件夹')
    if (token !== folder.token) throw new Error('群文件夹返回了不同的标识')
    return { token, url: requireDriveUrl(folder.url), name: requiredString(result?.name, '群文件夹名称') }
  }

  async renameFolder(folder: DeliveryFolder, name: string, signal?: AbortSignal): Promise<GroupDeliveryFolder> {
    try {
      await this.request('同步群文件夹名称', `/drive/v1/files/${encodeURIComponent(folder.token)}?type=folder`, 'PATCH', () => ({ new_title: name }), signal)
    } catch (error) {
      if (error instanceof FeishuRequestError && error.code === 99991672) {
        error.message = `同步群文件夹名称需要应用身份权限 drive:file:upload；${error.message}`
      }
      throw error
    }
    const updated = await this.getFolder(folder, signal)
    if (updated.name !== name) throw new Error('群文件夹名称更新未生效')
    return updated
  }

  async grantFolderAccess(folder: DeliveryFolder, chatId: string, managerOpenId: string, signal?: AbortSignal): Promise<void> {
    requiredString(chatId, '交付群')
    requiredString(managerOpenId, '交付发起人')
    const path = `/drive/v1/permissions/${encodeURIComponent(folder.token)}/members?type=folder`
    for (const member of [
      { member_type: 'openid', member_id: managerOpenId, perm: 'full_access', type: 'user' },
      { member_type: 'openchat', member_id: chatId, perm: 'view', type: 'chat' },
    ]) await this.request('设置交付文件夹权限', path, 'POST', () => member, signal)
    const result = await this.request('核对交付文件夹权限', path, 'GET', undefined, signal)
    if (!Array.isArray(result?.items)) throw new Error('交付文件夹权限列表 MISS')
    for (const [memberType, id, permission] of [['openid', managerOpenId, 'full_access'], ['openchat', chatId, 'view']]) {
      const found = result.items.find((item: any) => item.member_type === memberType && item.member_id === id)
      if (found?.perm !== permission) throw new Error(`交付文件夹权限未生效：${memberType} / ${permission}`)
    }
  }

  /** File uploads can default to tenant_readable even inside a closed folder.
   * Disable link-based access before publishing; existing collaborators keep their access. */
  async closeFileLinkSharing(fileToken: string, signal?: AbortSignal): Promise<void> {
    requiredString(fileToken, '交付文件')
    const path = `/drive/v2/permissions/${encodeURIComponent(fileToken)}/public?type=file`
    await this.request('关闭交付文件链接分享', path, 'PATCH', () => ({ link_share_entity: 'closed' }), signal)
    const settings = await this.request('核对交付文件链接分享', path, 'GET', undefined, signal)
    if (settings?.permission_public?.link_share_entity !== 'closed') {
      throw new Error('交付文件链接分享未关闭，不能发布交付链接')
    }
  }

  private async uploadVirtualPart(
    handle: FileHandle,
    initial: Stats,
    part: VirtualSplitPart,
    folder: DeliveryFolder,
    onUploaded: (file: DeliveredFile) => void,
    signal?: AbortSignal,
  ): Promise<DeliveredFile> {
    signal?.throwIfAborted()
    const name = part.name
    const metadata = { file_name: name, parent_type: 'explorer', parent_node: folder.token, size: part.totalBytes }
    let result: any
    if (part.totalBytes <= DRIVE_SINGLE_UPLOAD_BYTES) {
      const bytes = await readVirtualPartRange(handle, part, 0, part.totalBytes, '交付文件在读取时发生变化')
      const current = await handle.stat()
      if (current.size !== initial.size || current.mtimeMs !== initial.mtimeMs || current.ctimeMs !== initial.ctimeMs) {
        throw new Error('交付文件在读取时发生变化')
      }
      result = await this.request('上传交付文件', '/drive/v1/files/upload_all', 'POST', () => {
        const form = new FormData()
        for (const [key, value] of Object.entries(metadata)) form.append(key, String(value))
        form.append('file', new Blob([Uint8Array.from(bytes)]), name)
        return form
      }, signal)
    } else {
      const prepared = await this.request('准备上传交付文件', '/drive/v1/files/upload_prepare', 'POST', () => metadata, signal)
      const uploadId = requiredString(prepared?.upload_id, '分片上传事务')
      const blockSize = prepared?.block_size
      const blockCount = prepared?.block_num
      if (!Number.isSafeInteger(blockSize) || blockSize <= 0 || blockSize > MAX_CHUNK_BYTES
        || !Number.isSafeInteger(blockCount) || blockCount !== Math.ceil(part.totalBytes / blockSize)) {
        throw new Error('云空间返回的分片策略无效')
      }
      for (let seq = 0; seq < blockCount; seq++) {
        signal?.throwIfAborted()
        const size = Math.min(blockSize, part.totalBytes - seq * blockSize)
        const bytes = await readVirtualPartRange(handle, part, seq * blockSize, size)
        await this.request('上传交付文件分片', '/drive/v1/files/upload_part', 'POST', () => {
          const form = new FormData()
          form.append('upload_id', uploadId); form.append('seq', String(seq)); form.append('size', String(size))
          form.append('file', new Blob([Uint8Array.from(bytes)]), name)
          return form
        }, signal)
      }
      const current = await handle.stat()
      if (current.size !== initial.size || current.mtimeMs !== initial.mtimeMs || current.ctimeMs !== initial.ctimeMs) {
        throw new Error('交付文件在上传期间被修改，未完成上传')
      }
      result = await this.request('完成交付文件上传', '/drive/v1/files/upload_finish', 'POST', () => ({ upload_id: uploadId, block_num: blockCount }), signal)
    }
    const fileToken = requiredString(result?.file_token, '已上传文件')
    // Retain the identity before permission/URL checks so any failure remains manageable.
    const uploaded = { token: fileToken, url: '', name, bytes: part.totalBytes }
    const completionErrors: unknown[] = []
    try { onUploaded(uploaded) } catch (error) { completionErrors.push(error) }
    // Uploads can initially be tenant-readable. Once Feishu has created the
    // file, closing that access is mandatory cleanup even if cancellation or
    // receipt persistence failed. Keep the bounded request deadlines/retries,
    // and surface every failure before looking up or publishing its URL.
    try { await this.closeFileLinkSharing(fileToken) } catch (error) { completionErrors.push(error) }
    if (completionErrors.length === 1) throw completionErrors[0]
    if (completionErrors.length > 1) {
      throw new AggregateError(completionErrors, completionErrors.map(error => error instanceof Error ? error.message : String(error)).join('；'))
    }
    signal?.throwIfAborted()
    const meta = await this.request('读取交付文件链接', '/drive/v1/metas/batch_query', 'POST', () => ({
      request_docs: [{ doc_token: fileToken, doc_type: 'file' }], with_url: true,
    }), signal)
    const entry = meta?.metas?.find((item: any) => item.doc_token === fileToken && item.doc_type === 'file')
    if (meta?.failed_list?.length || !entry) throw new Error('已上传文件的元数据 MISS')
    const file = { ...uploaded, url: requireDriveUrl(entry.url) }
    onUploaded(file)
    return file
  }

  async uploadFile(filePath: string, folder: DeliveryFolder, onUploaded: (file: DeliveredFile) => void, signal?: AbortSignal): Promise<DeliveredFile> {
    signal?.throwIfAborted()
    // The caller checked the path earlier; check and read through this one descriptor.
    // O_NONBLOCK keeps a path since replaced by a FIFO from blocking the open, and every
    // read stops at the checked size, so a file that changes is refused, not buffered.
    const handle = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    try {
      const initial = await handle.stat()
      if (!initial.isFile()) throw new Error('交付路径不是普通文件')
      if (!Number.isSafeInteger(initial.size) || initial.size <= 0) throw new Error('不能上传空文件或无效大小的文件')
      const part: VirtualSplitPart = {
        name: basename(filePath),
        sliceOffset: 0,
        sliceLength: initial.size,
        tail: new Uint8Array(0),
        totalBytes: initial.size,
      }
      return await this.uploadVirtualPart(handle, initial, part, folder, onUploaded, signal)
    } finally { await handle.close() }
  }

  /**
   * 云空间文件交付统一入口：单文件不超过 1 GB 原样上传；超过 1 GB 自动分包后逐包上传
   * （标准单卷 .zip 且单条目不超上限时拆为可各自独立解压的 .part1.zip / .part2.zip，其余文件按 .001 / .002 分卷）。
   */
  async uploadDeliverable(
    filePath: string,
    folder: DeliveryFolder,
    onProgress: (progress: DeliveredFileOutcome) => void,
    signal?: AbortSignal,
  ): Promise<DeliveredFileOutcome> {
    signal?.throwIfAborted()
    const handle = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    try {
      const initial = await handle.stat()
      if (!initial.isFile()) throw new Error('交付路径不是普通文件')
      if (!Number.isSafeInteger(initial.size) || initial.size <= 0) throw new Error('不能上传空文件或无效大小的文件')
      const maxSingle = this.deps.maxSingleFileBytes ?? DRIVE_MAX_SINGLE_FILE_BYTES
      if (initial.size <= maxSingle) {
        const part: VirtualSplitPart = {
          name: basename(filePath),
          sliceOffset: 0,
          sliceLength: initial.size,
          tail: new Uint8Array(0),
          totalBytes: initial.size,
        }
        const file = await this.uploadVirtualPart(
          handle,
          initial,
          part,
          folder,
          uploaded => onProgress({ bytes: uploaded.bytes, file: uploaded }),
          signal,
        )
        return { bytes: file.bytes, file }
      }
      const splitPartBytes = this.deps.splitPartBytes ?? DRIVE_SPLIT_PART_BYTES
      if (!Number.isSafeInteger(splitPartBytes) || splitPartBytes <= 0 || splitPartBytes > maxSingle) {
        throw new Error('云空间自动分包大小配置无效')
      }
      const planned = await planDeliverySplitParts(handle, filePath, initial.size, splitPartBytes)
      const afterPlan = await handle.stat()
      if (afterPlan.size !== initial.size || afterPlan.mtimeMs !== initial.mtimeMs || afterPlan.ctimeMs !== initial.ctimeMs) {
        throw new Error('交付文件在读取时发生变化')
      }
      const uploadedParts: DeliveredFile[] = []
      onProgress({
        bytes: initial.size,
        parts: [],
        splitKind: planned.splitKind,
        totalParts: planned.parts.length,
      })
      for (let i = 0; i < planned.parts.length; i++) {
        signal?.throwIfAborted()
        const file = await this.uploadVirtualPart(
          handle,
          initial,
          planned.parts[i],
          folder,
          partState => {
            uploadedParts[i] = { ...partState }
            onProgress({
              bytes: initial.size,
              parts: uploadedParts.map(item => ({ ...item })),
              splitKind: planned.splitKind,
              totalParts: planned.parts.length,
            })
          },
          signal,
        )
        uploadedParts[i] = file
      }
      return {
        bytes: initial.size,
        parts: uploadedParts,
        splitKind: planned.splitKind,
        totalParts: planned.parts.length,
      }
    } finally { await handle.close() }
  }
}

export const feishuDrive = new FeishuDriveClient()
