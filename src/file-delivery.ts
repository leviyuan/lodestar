import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type { ChatAttachmentHandle, DeliveredFile, DeliveredFileOutcome, DeliveryFolder, FileDeliveryContext, FileDeliveryEntry, FileDeliveryHandle, FileDeliveryRequest, FileDeliverySnapshot } from './file-delivery-types'
import { formatFeishuError, redactMemberIds } from './feishu-errors'

export interface FileDeliveryDeps {
  resolveFolder(context: FileDeliveryContext, signal: AbortSignal): Promise<DeliveryFolder>
  uploadFile(path: string, folder: DeliveryFolder, onUploaded: (file: DeliveredFile) => void, signal: AbortSignal): Promise<DeliveredFile>
  uploadDeliverable?(path: string, folder: DeliveryFolder, onProgress: (progress: DeliveredFileOutcome) => void, signal: AbortSignal): Promise<DeliveredFileOutcome>
  sendCard(snapshot: FileDeliverySnapshot, onFailure?: (error: unknown) => void): Promise<string | null>
  persist(snapshot: FileDeliverySnapshot): void
  reportError(message: string): Promise<void>
}

/** 一张云空间交付卡、一份回执。手上的文件都有结果就发卡，不等这一轮结束；之后再来的文件由 Session 另开一批。 */
export class FileDeliveryBatch implements FileDeliveryHandle {
  readonly snapshot: FileDeliverySnapshot
  sent: readonly string[] = []
  private queue: Promise<void> = Promise.resolve()
  private readonly managerOpenId: string
  private readonly lookupManagerOpenId?: () => Promise<string>
  private folderPromise?: Promise<DeliveryFolder>
  private finishPromise?: Promise<string[]>
  private persistenceError?: string
  private readonly abort = new AbortController()

  constructor(context: FileDeliveryRequest, private readonly deps: FileDeliveryDeps) {
    // The delivery receipt is long-lived local history; keep the delivery
    // context's open_id out of it and use it only for the access grant.
    const { managerOpenId, lookupManagerOpenId, ...receiptContext } = context
    if (!context.chatId.trim() || (!managerOpenId.trim() && !lookupManagerOpenId)) throw new Error('无法确认交付群或本次交付发起人')
    this.managerOpenId = managerOpenId
    this.lookupManagerOpenId = lookupManagerOpenId
    this.snapshot = { ...receiptContext, version: 1, id: randomUUID(), folderAccessReady: false, files: [] }
  }

  get closed(): boolean { return this.finishPromise !== undefined }

  add(path: string): void {
    if (this.finishPromise) throw new Error('本次文件交付已结束')
    this.abort.signal.throwIfAborted()
    // 同段重复标记已由 Session 过滤。跨段再次请求时，即使上一份仍在排队，也单独交付、单独记回执。
    const entry: FileDeliveryEntry = { id: randomUUID(), path, name: basename(path), status: 'pending' }
    this.snapshot.files.push(entry)
    try { this.save() } catch (error) {
      entry.status = 'failed'
      entry.error = error instanceof Error ? error.message : String(error)
      this.publishWhenSettled()
      throw error
    }
    this.queue = this.queue.then(async () => {
      try {
        this.abort.signal.throwIfAborted()
        if (this.persistenceError) throw new Error(this.persistenceError)
        const folder = await this.getFolder()
        const applyOutcome = (outcome: DeliveredFileOutcome): void => {
          entry.bytes = outcome.bytes
          if (outcome.file !== undefined) entry.file = { ...outcome.file }
          if (outcome.parts !== undefined) entry.parts = outcome.parts.map(item => ({ ...item }))
          if (outcome.splitKind !== undefined) entry.splitKind = outcome.splitKind
          if (outcome.totalParts !== undefined) entry.totalParts = outcome.totalParts
          if (outcome.preview !== undefined) entry.preview = { ...outcome.preview }
          if (outcome.previewError !== undefined) entry.previewError = redactMemberIds(outcome.previewError)
        }
        const outcome = this.deps.uploadDeliverable
          ? await this.deps.uploadDeliverable(path, folder, progress => {
              applyOutcome(progress)
              this.save()
            }, this.abort.signal)
          : await this.deps.uploadFile(path, folder, uploaded => {
              applyOutcome({ bytes: uploaded.bytes, file: uploaded })
              this.save()
            }, this.abort.signal).then(file => ({ bytes: file.bytes, file }))
        applyOutcome(outcome)
        entry.status = 'ready'
        this.save()
      } catch (error) {
        entry.status = 'failed'
        // Persisted in the receipt and posted to the chat: Feishu rejections can echo member ids.
        const uploadedPrefix = entry.file
          ? '文件已上传，后续处理失败：'
          : entry.parts?.length
            ? `已上传 ${entry.parts.length}/${entry.totalParts ?? entry.parts.length} 个分包，后续处理失败：`
            : ''
        entry.error = `${uploadedPrefix}${redactMemberIds(error instanceof Error ? error.message : String(error))}`
        try { this.save() } catch (persistError) {
          this.snapshot.error = persistError instanceof Error ? persistError.message : String(persistError)
        }
        if (!this.abort.signal.aborted) {
          try { await this.deps.reportError(`❌ 文件交付失败：${entry.name}\n${entry.error}`) }
          catch (noticeError) { this.snapshot.error = `错误提示发送失败：${String(noticeError)}` }
        }
      }
      this.publishWhenSettled()
    })
  }

  finish(): Promise<string[]> {
    this.finishPromise ??= this.publish()
    return this.finishPromise
  }

  cancel(reason: string): boolean {
    if (this.abort.signal.aborted || !this.uploading()) return false
    this.snapshot.error = `未完成的文件上传已取消：${reason}`
    this.abort.abort(new DOMException(reason, 'AbortError'))
    return true
  }

  private uploading(): boolean { return this.snapshot.files.some(file => file.status === 'pending') }

  /** 取消的批次留给收尾发卡：群已解散时不收尾，也就不往里发。 */
  private publishWhenSettled(): void {
    if (this.abort.signal.aborted || this.uploading()) return
    // 失败由收尾时的 finish() 报告；这里不接住就成了未处理的拒绝，daemon 会因此退出。
    this.finish().catch(() => {})
  }

  private save(): void {
    try { this.deps.persist(this.snapshot) }
    catch (error) {
      this.persistenceError = `保存文件交付记录失败：${error instanceof Error ? error.message : String(error)}`
      throw new Error(this.persistenceError)
    }
  }

  private getFolder(): Promise<DeliveryFolder> {
    this.folderPromise ??= (async () => {
      // A turn without a sender of its own reads the initiator once, here; it stays in memory.
      const managerOpenId = this.managerOpenId.trim() ? this.managerOpenId : (await this.lookupManagerOpenId?.()) ?? ''
      this.abort.signal.throwIfAborted()
      if (!managerOpenId.trim()) throw new Error('无法确认本次交付发起人：本群最近没有可识别的用户消息，或读取失败')
      const folder = await this.deps.resolveFolder({ ...this.snapshot, managerOpenId }, this.abort.signal)
      this.snapshot.folder = folder
      this.snapshot.folderAccessReady = true
      this.save()
      return folder
    })()
    return this.folderPromise
  }

  private async publish(): Promise<string[]> {
    await this.queue
    if (!this.snapshot.files.length) return []
    this.snapshot.completedAt = Date.now()
    try { this.save() } catch (error) {
      this.snapshot.error = error instanceof Error ? error.message : String(error)
    }
    let messageId: string | null
    try {
      let sendFailure: unknown
      messageId = await this.deps.sendCard(this.snapshot, error => { sendFailure = error })
      if (!messageId) throw new Error(`飞书未返回交付卡消息 ID：${formatFeishuError(sendFailure)}`)
    } catch (error) {
      const message = `交付卡发送失败：${redactMemberIds(error instanceof Error ? error.message : String(error))}`
      this.snapshot.error = message
      try { this.save() } catch (persistError) { this.snapshot.error += `；${String(persistError)}` }
      await this.deps.reportError(`❌ ${this.snapshot.error}${this.snapshot.folderAccessReady ? `\n已上传文件所在文件夹：${this.snapshot.folder!.url}` : ''}`)
      return []
    }
    this.snapshot.messageId = messageId
    try { this.save() } catch (error) { await this.deps.reportError(`❌ 交付卡已发送，但${String(error)}`) }
    return this.sent = this.snapshot.files.filter(file => file.status === 'ready').map(file => file.path)
  }
}

export interface ChatAttachmentDeps {
  /** 上传并发出一个聊天附件（`feishu.uploadAndSend`）：发出为 true，失败为 false（失败它自己在群里报）；取消时以取消原因拒绝。 */
  send(path: string, signal: AbortSignal): Promise<boolean>
  /** 取消让这些文件没有发出（文件名）：在群里说一次，不等待。 */
  reportCancelled(names: string[]): void
  logError(event: string, error: unknown): void
}

/**
 * 一轮里不超过 30 MB 的聊天附件，与云空间交付一样归本轮管理：各文件各自上传（大的在 `uploadAndSend` 里排队），收尾（`finish`）等在途的上传与发送落定，
 * 只返回实际发到群里的路径（footer 的 📎 只计这些）；`kill`、重启和群解散经会话交付集合 `cancel`，取消信号一路传进上传、
 * 重试等待与发送环节，已发出的不撤回。上传自身的超时与重试窗口照旧，收尾不另设上限。
 */
export class ChatAttachmentBatch implements ChatAttachmentHandle {
  private readonly abort = new AbortController()
  private readonly uploads: Promise<void>[] = []
  private readonly delivered: string[] = []
  private readonly unsent: string[] = []
  private pending = 0
  private finishPromise?: Promise<string[]>

  constructor(private readonly deps: ChatAttachmentDeps) {}

  get sent(): readonly string[] { return this.delivered }

  add(path: string): void {
    if (this.finishPromise) throw new Error('本轮的聊天附件已收尾')
    this.abort.signal.throwIfAborted()
    this.pending++
    this.uploads.push(this.deps.send(path, this.abort.signal).then(
      sent => { if (sent) this.delivered.push(path) },
      error => {
        // uploadAndSend 只在取消时拒绝；其他意外照常算没发出，只记日志。
        if (this.abort.signal.aborted) this.unsent.push(basename(path))
        else this.deps.logError('file delivery: chat attachment failed', error)
      },
    ).finally(() => { this.pending-- }))
  }

  cancel(reason: string): boolean {
    if (this.abort.signal.aborted || this.pending === 0) return false
    this.abort.abort(new DOMException(reason, 'AbortError'))
    return true
  }

  finish(): Promise<string[]> {
    this.finishPromise ??= (async () => {
      await Promise.all(this.uploads)
      if (this.unsent.length) this.deps.reportCancelled([...this.unsent])
      return [...this.delivered]
    })()
    return this.finishPromise
  }
}
