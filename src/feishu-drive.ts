import { constants, type Stats } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { basename } from 'node:path'
import { networkFetch } from './network'
import { getTenantToken } from './feishu'
import { config } from './config'
import { openApiBaseFor } from './feishu-endpoint'
import { logDiagnostic } from './log'
import {
  FeishuRecoveryWindow, FeishuRequestError, UPLOAD_RECOVERY_MS, UPLOAD_REQUEST_TIMEOUT_MS,
  isTransientFeishuError, readFeishuResponse, withFeishuRetry, type FeishuRetryOptions,
} from './feishu-retry'
import type { DeliveredFile, DeliveredFileOutcome, DeliveryFolder, GroupDeliveryFolder } from './file-delivery-types'
import { planDeliverySplitParts, readVirtualPartRange, type VirtualSplitPart } from './zip-split'

const DRIVE_SINGLE_UPLOAD_BYTES = 20 * 1024 * 1024
const MAX_CHUNK_BYTES = 20 * 1024 * 1024
/** 飞书云空间单文件上传上限 1 GB（1 GiB）；超出时自动分包后再逐包上传。 */
export const DRIVE_MAX_SINGLE_FILE_BYTES = 1024 * 1024 * 1024
/** 自动分包的单包目标上限（900 MiB，留足余量并对齐 4 MiB / 20 MiB 分片粒度）。 */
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

  private request(label: string, path: string, options: RequestOptions = {}): Promise<any> {
    const { method = 'GET', body, signal, policy = DRIVE_RECOVERY, create } = options
    const run = this.queue.then(() => {
      // The window starts when this request reaches the head of the serialized queue.
      const recovery = new FeishuRecoveryWindow(policy.windowMs)
      const send = () => this.attempt(label, path, method, body, signal, recovery.timeoutMs(policy.requestTimeoutMs))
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
    })
    // Release the queue on failure without changing the result seen by this caller.
    this.queue = run.then(() => {}, () => {})
    return run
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
    cancelled: AbortSignal | undefined, timeoutMs: number,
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
