import { constants, type Stats } from 'node:fs'
import { open, stat, type FileHandle } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { networkFetch } from './network'
import { getTenantToken } from './feishu'
import { boundedErrorResponse, writeBodyToFileAt } from './feishu-download'
import { config } from './config'
import { openApiBaseFor } from './feishu-endpoint'
import { logDiagnostic, logError } from './log'
import { needsVideoPreview, withVideoPreview } from './video-preview'
import {
  FeishuRecoveryWindow, FeishuRequestError, UPLOAD_RECOVERY_MS, UPLOAD_REQUEST_TIMEOUT_MS,
  isTransientFeishuError, readFeishuResponse, withFeishuRetry, type FeishuRetryOptions,
} from './feishu-retry'
import type { DeliveredFile, DeliveredFileOutcome, DeliveryFolder, GroupDeliveryFolder } from './file-delivery-types'
import { SerialQueue } from './serial-queue'
import { planDeliverySplitParts, readVirtualPartRange, type VirtualSplitPart } from './zip-split'

const DRIVE_SINGLE_UPLOAD_BYTES = 20 * 1024 * 1024
const MAX_CHUNK_BYTES = 20 * 1024 * 1024
/** 仅在飞书明确拒绝整文件大小之后用作分包目标，不限制整文件上传。 */
export const DRIVE_SPLIT_PART_BYTES = 900 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 60_000
/** 关闭交付文件链接分享是必做的收尾，不随取消中止；窗口比上传短，免得停止后长时间挂住本轮收尾。 */
const LINK_CLOSE_RECOVERY_MS = 10 * 60_000
/** 对账时只看父目录里最新创建的这一页：丢了响应的那次创建一定排在最前面。 */
const RECONCILE_PAGE_SIZE = 50
/** A folder is created once per project; a lost request body must not end the delivery. */
const CREATE_FOLDER_ATTEMPTS = 3

/**
 * 文件交付期间的每个云空间请求都在自己的恢复窗口里重试瞬态错误（3s、8s、之后 15s，不设次数上限）：
 * WS 重连、代理切换、休眠唤醒这类断网常持续数十秒到几分钟，固定 3 次重试撑不过去，会让已传的文件作废。
 * 窗口与聊天附件上传共用 `UPLOAD_RECOVERY_MS`；分片单次请求放宽到 `UPLOAD_REQUEST_TIMEOUT_MS`，照顾慢上行链路。
 * 明确的拒绝与取消仍立即结束，不会为凑满窗口继续等待。
 */
interface RecoveryPolicy {
  windowMs: number
  requestTimeoutMs: number
}

const DRIVE_RECOVERY: RecoveryPolicy = { windowMs: UPLOAD_RECOVERY_MS, requestTimeoutMs: REQUEST_TIMEOUT_MS }
const PART_RECOVERY: RecoveryPolicy = { windowMs: UPLOAD_RECOVERY_MS, requestTimeoutMs: UPLOAD_REQUEST_TIMEOUT_MS }
const LINK_CLOSE_RECOVERY: RecoveryPolicy = { windowMs: LINK_CLOSE_RECOVERY_MS, requestTimeoutMs: REQUEST_TIMEOUT_MS }

interface DriveListItem {
  token: string
  name: string
  type: string
  url?: string
}

/**
 * 没有幂等键的创建（建文件夹、`upload_all`、`upload_finish`）：响应丢失时服务端可能已经建好了。发送前先记下
 * 父目录里同名同类型的现有条目，瞬态失败后、重发之前再列一次，出现了新的同名条目就认作这次创建的结果，
 * 不再重发；读不了目录（无权限等明确拒绝）时退回直接重发，宁可多一份也不让交付失败。
 */
interface CreateIdentity {
  /** Parent folder token; '' is the app's root folder. */
  parent: string
  name: string
  type: 'file' | 'folder'
  result(item: DriveListItem): any
}

interface RequestOptions {
  method?: string
  body?: () => object | FormData
  signal?: AbortSignal
  policy?: RecoveryPolicy
  create?: CreateIdentity
  download?: DownloadRange
}

interface DownloadRange {
  file: FileHandle
  offset: number
  start: number
  end: number
  total: number
}

async function readDownload(response: Response, range: DownloadRange, label: string): Promise<void> {
  const { file, offset, start, end, total } = range
  if (!response.ok || response.headers.get('content-type')?.includes('application/json')) {
    await readFeishuResponse(await boundedErrorResponse(response), label)
    throw new Error('云盘未返回分卷数据')
  }
  const valid = response.status === 206
    ? response.headers.get('content-range')?.toLowerCase() === `bytes ${start}-${end}/${total}`
    : response.status === 200 && start === 0 && end + 1 === total
  if (!valid || !response.body) {
    await response.body?.cancel()
    throw new Error('云盘分卷大小或下载范围与交付记录不符')
  }
  const length = end - start + 1
  if (await writeBodyToFileAt(response.body, file, offset, length) !== length) throw new Error('云盘分卷下载不完整')
}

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
  retry<T>(label: string, operation: () => Promise<T>, options?: FeishuRetryOptions): Promise<T>
  wait(ms: number): Promise<void>
  intervalMs: number
  splitPartBytes?: number
  makePreview?: typeof withVideoPreview
}

function isFileSizeLimit(error: unknown): boolean {
  return error instanceof FeishuRequestError && String(error.code) === '1061043'
}

function wholePart(name: string, size: number): VirtualSplitPart {
  return { name, sliceOffset: 0, sliceLength: size, tail: new Uint8Array(0), totalBytes: size }
}

function assertUnchanged(current: Stats, initial: Stats): void {
  if (current.dev !== initial.dev || current.ino !== initial.ino || current.size !== initial.size
    || current.mtimeMs !== initial.mtimeMs || current.ctimeMs !== initial.ctimeMs) {
    throw new Error('交付文件在读取时发生变化')
  }
}

/** Requests are serialized because Drive upload/folder APIs disallow concurrent calls. */
export class FeishuDriveClient {
  private readonly queue = new SerialQueue()
  private lastStartedAt = 0

  constructor(private readonly deps: FeishuDriveDeps = {
    fetch: networkFetch,
    getToken: getTenantToken,
    retry: withFeishuRetry,
    wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
    intervalMs: 250,
  }) {}

  private request(label: string, path: string, options: RequestOptions = {}): Promise<any> {
    const { method = 'GET', body, signal, policy = DRIVE_RECOVERY, create } = options
    // Cancelling a request that is still queued must not wait for another chat's transfer ahead of it.
    return this.queue.run(() => {
      // The window starts when this request reaches the head of the serialized queue.
      const recovery = new FeishuRecoveryWindow(policy.windowMs)
      const send = () => this.attempt(label, path, method, body, signal, recovery.timeoutMs(policy.requestTimeoutMs), options.download)
      if (!create) return this.deps.retry(label, send, { recovery, signal })
      let known: Set<string> | undefined
      let snapshotTaken = false
      let sends = 0
      let unconfirmedCreate: unknown
      return this.deps.retry(label, async () => {
        if (!snapshotTaken) {
          known = await this.snapshotNames(create, signal, recovery)
          snapshotTaken = true
        } else if (sends > 0) {
          const found = await this.findCreated(create, known, signal, recovery)
          if (found !== undefined) {
            logDiagnostic('feishu drive create reconciled')
            return found
          }
          // 创建可能已生效但列表尚不可见。第一次空查后沿用原错误和原恢复窗口再退避一次，
          // 下一次仍查不到才重发。不能列目录时不增加等待。
          if (unconfirmedCreate) {
            const failure = unconfirmedCreate
            unconfirmedCreate = undefined
            throw failure
          }
        }
        sends++
        try { return await send() } catch (error) {
          if (known && isTransientFeishuError(error)) unconfirmedCreate = error
          // A replay rejected outright (e.g. an upload already finished) may still have its result in place.
          if (sends > 1 && !isTransientFeishuError(error) && !signal?.aborted) {
            const found = await this.findCreated(create, known, signal, recovery).catch(() => undefined)
            if (found !== undefined) {
              logDiagnostic('feishu drive create reconciled')
              return found
            }
          }
          throw error
        }
      }, { recovery, signal })
    }, signal)
  }

  /** Newest entries of `parent`; runs inside the caller's queue slot. */
  private async listNewest(create: CreateIdentity, signal: AbortSignal | undefined, recovery: FeishuRecoveryWindow): Promise<DriveListItem[]> {
    const params = new URLSearchParams({ page_size: String(RECONCILE_PAGE_SIZE), order_by: 'CreatedTime', direction: 'DESC' })
    if (create.parent) params.set('folder_token', create.parent)
    const data = await this.attempt('核对云空间创建结果', `/drive/v1/files?${params}`, 'GET', undefined, signal, recovery.timeoutMs(REQUEST_TIMEOUT_MS))
    if (!Array.isArray(data?.files)) throw new Error('云空间文件清单 MISS')
    return data.files.filter((item: any) => typeof item?.token === 'string' && item.token
      && item.name === create.name && item.type === create.type)
  }

  /** Transient failures are retried by the caller's window; a definitive refusal disables reconciliation. */
  private async snapshotNames(create: CreateIdentity, signal: AbortSignal | undefined, recovery: FeishuRecoveryWindow): Promise<Set<string> | undefined> {
    try {
      return new Set((await this.listNewest(create, signal, recovery)).map(item => item.token))
    } catch (error) {
      signal?.throwIfAborted()
      if (isTransientFeishuError(error)) throw error
      logDiagnostic('feishu drive reconcile unavailable')
      return undefined
    }
  }

  private async findCreated(
    create: CreateIdentity, known: Set<string> | undefined, signal: AbortSignal | undefined, recovery: FeishuRecoveryWindow,
  ): Promise<any> {
    if (!known) return undefined
    let items: DriveListItem[]
    try { items = await this.listNewest(create, signal, recovery) } catch (error) {
      signal?.throwIfAborted()
      if (isTransientFeishuError(error)) throw error
      return undefined
    }
    const created = items.find(item => !known.has(item.token))
    return created ? create.result(created) : undefined
  }

  private async attempt(
    label: string, path: string, method: string, body: (() => object | FormData) | undefined,
    cancelled: AbortSignal | undefined, timeoutMs: number, download?: DownloadRange,
  ): Promise<any> {
    cancelled?.throwIfAborted()
    const token = await this.deps.getToken()
    const data = body?.()
    const multipart = data instanceof FormData
    const delay = this.deps.intervalMs - (Date.now() - this.lastStartedAt)
    if (delay > 0) await this.deps.wait(delay)
    cancelled?.throwIfAborted()
    this.lastStartedAt = Date.now()
    const deadline = AbortSignal.timeout(timeoutMs)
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
        headers: {
          Authorization: `Bearer ${token}`,
          ...(!multipart && data !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
          ...(download ? { Range: `bytes=${download.start}-${download.end}`, 'Accept-Encoding': 'identity' } : {}),
        },
        ...(data !== undefined ? { body: multipart ? data : JSON.stringify(data) } : {}),
        signal,
      })
      if (download) return await readDownload(response, download, label)
      return (await readFeishuResponse(response, label)).data
    } catch (error) {
      if (signal.aborted && signal.reason?.name === 'TimeoutError') throw signal.reason
      throw error
    } finally {
      deadline.removeEventListener('abort', timeout)
      cancelled?.removeEventListener('abort', cancel)
    }
  }

  async createFolder(name: string, signal?: AbortSignal): Promise<DeliveryFolder> {
    const folderName = requiredString(name, '交付文件夹名称')
    const create = () => this.request('创建交付文件夹', '/drive/v1/files/create_folder', {
      method: 'POST', body: () => ({ name: folderName, folder_token: '' }), signal,
      create: { parent: '', name: folderName, type: 'folder', result: item => ({ token: item.token, url: item.url }) },
    })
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
    const result = await this.request('读取群名称', `/im/v1/chats/${encodeURIComponent(chatId)}`, { signal })
    return requiredString(result?.name, '群名称')
  }

  async getFolder(folder: DeliveryFolder, signal?: AbortSignal): Promise<GroupDeliveryFolder> {
    // Explorer can still return the old name and token for a folder in the trash.
    // Listing one entry checks the folder itself, including when it is empty.
    const params = new URLSearchParams({ folder_token: requiredString(folder.token, '群文件夹'), page_size: '1' })
    const page = await this.request('检查群文件夹状态', `/drive/v1/files?${params}`, { signal })
    if (!Array.isArray(page?.files)) throw new Error('群文件夹清单 MISS')
    return this.readFolderMetadata(folder, signal)
  }

  private async readFolderMetadata(folder: DeliveryFolder, signal?: AbortSignal): Promise<GroupDeliveryFolder> {
    const result = await this.request('读取群文件夹', `/drive/explorer/v2/folder/${encodeURIComponent(folder.token)}/meta`, { signal })
    const token = requiredString(result?.token, '群文件夹')
    if (token !== folder.token) throw new Error('群文件夹返回了不同的标识')
    return { token, url: requireDriveUrl(folder.url), name: requiredString(result?.name, '群文件夹名称') }
  }

  async renameFolder(folder: DeliveryFolder, name: string, signal?: AbortSignal): Promise<GroupDeliveryFolder> {
    try {
      await this.request('同步群文件夹名称', `/drive/v1/files/${encodeURIComponent(folder.token)}?type=folder`, {
        method: 'PATCH', body: () => ({ new_title: name }), signal,
      })
    } catch (error) {
      if (error instanceof FeishuRequestError && error.code === 99991672) {
        error.message = `同步群文件夹名称需要应用身份权限 drive:file:upload；${error.message}`
      }
      throw error
    }
    const updated = await this.readFolderMetadata(folder, signal)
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
    ]) await this.request('设置交付文件夹权限', path, { method: 'POST', body: () => member, signal })
    const result = await this.request('核对交付文件夹权限', path, { signal })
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
    await this.request('关闭交付文件链接分享', path, { method: 'PATCH', body: () => ({ link_share_entity: 'closed' }), signal, policy: LINK_CLOSE_RECOVERY })
    const settings = await this.request('核对交付文件链接分享', path, { signal, policy: LINK_CLOSE_RECOVERY })
    if (settings?.permission_public?.link_share_entity !== 'closed') {
      throw new Error('交付文件链接分享未关闭，不能发布交付链接')
    }
  }

  /** A receipt is historical. Never restore a volume that has moved out of the current group's folder. */
  private async volumeVersions(folder: DeliveryFolder, parts: DeliveredFile[], signal: AbortSignal): Promise<string[]> {
    const missing = new Map(parts.map(part => [part.token, part.name]))
    const versions = new Map<string, string>()
    const params = new URLSearchParams({ folder_token: folder.token, page_size: '200' })
    const seen = new Set<string>()
    for (;;) {
      const page = await this.request('核对云盘分卷', `/drive/v1/files?${params}`, { signal })
      if (!Array.isArray(page?.files)) throw new Error('云盘文件清单 MISS')
      for (const item of page.files) {
        if (item?.type !== 'file' || !missing.has(item.token)) continue
        if (item.name !== missing.get(item.token) || item.parent_token !== folder.token) {
          throw new Error('云盘分卷已改名或移动')
        }
        versions.set(item.token, requiredString(item.modified_time, '分卷修改时间'))
        missing.delete(item.token)
      }
      if (!missing.size) return parts.map(part => versions.get(part.token)!)
      if (!page.has_more) throw new Error('在原群文件夹中找不到全部分卷，请确认文件未被移动或删除')
      const next = requiredString(page.next_page_token, '云盘文件夹分页标记')
      if (seen.has(next)) throw new Error('云盘文件夹分页标记重复')
      seen.add(next)
      params.set('page_token', next)
    }
  }

  async downloadVolumes(folder: DeliveryFolder, parts: DeliveredFile[], file: FileHandle, signal: AbortSignal): Promise<void> {
    const versions = await this.volumeVersions(folder, parts, signal)
    let offset = 0
    const chunk = 16 * 1024 * 1024
    for (const part of parts) {
      for (let start = 0; start < part.bytes; start += chunk) {
        signal.throwIfAborted()
        const end = Math.min(start + chunk, part.bytes) - 1
        await this.request('下载云盘分卷', `/drive/v1/files/${encodeURIComponent(part.token)}/download`, {
          signal, policy: PART_RECOVERY, download: { file, offset: offset + start, start, end, total: part.bytes },
        })
      }
      offset += part.bytes
    }
    const current = await this.volumeVersions(folder, parts, signal)
    if (versions.some((time, i) => time !== current[i]) || (await file.stat()).size !== offset) {
      throw new Error('云盘分卷在合并期间发生变化，未上传')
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
    const created: CreateIdentity = { parent: folder.token, name, type: 'file', result: item => ({ file_token: item.token }) }
    if (part.totalBytes <= DRIVE_SINGLE_UPLOAD_BYTES) {
      const bytes = await readVirtualPartRange(handle, part, 0, part.totalBytes, '交付文件在读取时发生变化')
      const current = await handle.stat()
      if (current.size !== initial.size || current.mtimeMs !== initial.mtimeMs || current.ctimeMs !== initial.ctimeMs) {
        throw new Error('交付文件在读取时发生变化')
      }
      result = await this.request('上传交付文件', '/drive/v1/files/upload_all', {
        method: 'POST',
        body: () => {
          const form = new FormData()
          for (const [key, value] of Object.entries(metadata)) form.append(key, String(value))
          form.append('file', new Blob([Uint8Array.from(bytes)]), name)
          return form
        },
        signal,
        policy: PART_RECOVERY,
        create: created,
      })
    } else {
      // An unused upload transaction is harmless, so preparing again needs no reconciliation.
      const prepared = await this.request('准备上传交付文件', '/drive/v1/files/upload_prepare', { method: 'POST', body: () => metadata, signal })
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
        // upload_id + seq makes a part idempotent: the same bytes can simply be sent again.
        await this.request('上传交付文件分片', '/drive/v1/files/upload_part', {
          method: 'POST',
          body: () => {
            const form = new FormData()
            form.append('upload_id', uploadId); form.append('seq', String(seq)); form.append('size', String(size))
            form.append('file', new Blob([Uint8Array.from(bytes)]), name)
            return form
          },
          signal,
          policy: PART_RECOVERY,
        })
      }
      const current = await handle.stat()
      if (current.size !== initial.size || current.mtimeMs !== initial.mtimeMs || current.ctimeMs !== initial.ctimeMs) {
        throw new Error('交付文件在上传期间被修改，未完成上传')
      }
      result = await this.request('完成交付文件上传', '/drive/v1/files/upload_finish', {
        method: 'POST', body: () => ({ upload_id: uploadId, block_num: blockCount }), signal, create: created,
      })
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
    const meta = await this.request('读取交付文件链接', '/drive/v1/metas/batch_query', {
      method: 'POST',
      body: () => ({ request_docs: [{ doc_token: fileToken, doc_type: 'file' }], with_url: true }),
      signal,
    })
    const entry = meta?.metas?.find((item: any) => item.doc_token === fileToken && item.doc_type === 'file')
    if (meta?.failed_list?.length || !entry) throw new Error('已上传文件的元数据 MISS')
    const file = { ...uploaded, url: requireDriveUrl(entry.url) }
    onUploaded(file)
    return file
  }

  async uploadFile(filePath: string, folder: DeliveryFolder, onUploaded: (file: DeliveredFile) => void, signal?: AbortSignal, name = basename(filePath)): Promise<DeliveredFile> {
    signal?.throwIfAborted()
    // The caller checked the path earlier; check and read through this one descriptor.
    // O_NONBLOCK keeps a path since replaced by a FIFO from blocking the open, and every
    // read stops at the checked size, so a file that changes is refused, not buffered.
    const handle = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    try {
      const initial = await handle.stat()
      if (!initial.isFile()) throw new Error('交付路径不是普通文件')
      if (!Number.isSafeInteger(initial.size) || initial.size <= 0) throw new Error('不能上传空文件或无效大小的文件')
      return await this.uploadVirtualPart(handle, initial, wholePart(name, initial.size), folder, onUploaded, signal)
    } finally { await handle.close() }
  }

  /** 优先在同一上传事务中完成整文件。只有云盘明确拒绝文件大小才按包交付。 */
  async uploadDeliverable(
    filePath: string,
    folder: DeliveryFolder,
    onProgress: (progress: DeliveredFileOutcome) => void,
    signal?: AbortSignal,
    existingParts?: DeliveredFile[],
  ): Promise<DeliveredFileOutcome> {
    signal?.throwIfAborted()
    const handle = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    try {
      const initial = await handle.stat()
      if (!initial.isFile()) throw new Error('交付路径不是普通文件')
      if (!Number.isSafeInteger(initial.size) || initial.size <= 0) throw new Error('不能上传空文件或无效大小的文件')
      const name = basename(filePath)
      const result: DeliveredFileOutcome = { bytes: initial.size }
      try {
        await this.uploadVirtualPart(handle, initial, wholePart(name, initial.size), folder, file => {
          result.file = file
          onProgress({ ...result })
        }, signal)
      } catch (error) {
        signal?.throwIfAborted()
        // 授权、查链接或写回执失败时，文件已经存在，绝不再分包重传。
        if (result.file || !isFileSizeLimit(error) || initial.size <= DRIVE_SINGLE_UPLOAD_BYTES) throw error
        assertUnchanged(await handle.stat(), initial)
        if (existingParts) {
          // 合并历史交付时原分卷仍在云盘。限额未变时只补手机预览，避免再造一套分卷。
          if (!needsVideoPreview(name, initial.size, true)) throw new Error(`合并后的文件仍超出云盘单文件上限，原分卷保留。${String(error)}`)
          Object.assign(result, { splitKind: 'raw', totalParts: existingParts.length, parts: existingParts })
        } else {
          Object.assign(result, await this.uploadSplit(handle, initial, name, folder, onProgress, signal))
        }
      }
      if (needsVideoPreview(name, initial.size, !!result.parts)) {
        const limit = result.parts?.reduce((max, part) => Math.max(max, part.bytes), 0) ?? initial.size
        try {
          assertUnchanged(await stat(filePath), initial)
          const makePreview = this.deps.makePreview ?? withVideoPreview
          await makePreview(filePath, limit, async previewPath => {
            assertUnchanged(await stat(filePath), initial)
            assertUnchanged(await handle.stat(), initial)
            const previewName = basename(name, extname(name)) + '.手机预览.mp4'
            return this.uploadFile(previewPath, folder, preview => {
              result.preview = preview
              onProgress({ ...result })
            }, signal, previewName)
          }, signal)
        } catch (error) {
          // 预览是附加副本。转码或预览上传失败不隐去已交付的原文件，未核对权限的链接不发布。
          if (!signal?.aborted) logError('file delivery: video preview failed', error)
          result.previewError = signal?.aborted ? '已取消' : error instanceof Error ? error.message : String(error)
          if (existingParts && result.parts) throw new Error(`合并后仍超出单文件上限，原分卷保留。手机预览失败：${result.previewError}`)
        }
      }
      return result
    } finally { await handle.close() }
  }

  private async uploadSplit(
    handle: FileHandle, initial: Stats, name: string, folder: DeliveryFolder,
    onProgress: (progress: DeliveredFileOutcome) => void, signal?: AbortSignal,
  ): Promise<DeliveredFileOutcome> {
    const target = this.deps.splitPartBytes ?? DRIVE_SPLIT_PART_BYTES
    if (!Number.isSafeInteger(target) || target <= 0) throw new Error('云空间自动分包大小配置无效')
    // 部分版本只允许 20 MB。第一包也被拒绝且尚未创建文件时，才改用小包。
    let size = initial.size > target ? target : DRIVE_SINGLE_UPLOAD_BYTES
    for (;;) {
      signal?.throwIfAborted()
      const plan = await planDeliverySplitParts(handle, name, initial.size, size)
      assertUnchanged(await handle.stat(), initial)
      const parts: DeliveredFile[] = []
      const outcome = () => ({ bytes: initial.size, parts: parts.slice(), splitKind: plan.splitKind, totalParts: plan.parts.length })
      onProgress(outcome())
      try {
        for (const [i, part] of plan.parts.entries()) {
          await this.uploadVirtualPart(handle, initial, part, folder, file => {
            parts[i] = file
            onProgress(outcome())
          }, signal)
        }
        return outcome()
      } catch (error) {
        if (parts.length || size <= DRIVE_SINGLE_UPLOAD_BYTES || !isFileSizeLimit(error)) throw error
        size = DRIVE_SINGLE_UPLOAD_BYTES
      }
    }
  }
}

export const feishuDrive = new FeishuDriveClient()
