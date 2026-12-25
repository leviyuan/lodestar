import { join } from 'node:path'
import { readFileSync, readdirSync } from 'node:fs'
import * as feishu from './feishu'
import { feishuDrive } from './feishu-drive'
import { ChatAttachmentBatch, FileDeliveryBatch } from './file-delivery'
import { fileDeliveryCard } from './cards/files'
import { FILE_DELIVERIES_DIR, FILE_DELIVERY_GROUPS_FILE } from './paths'
import { writeJsonStateAtomic } from './state-store'
import { logError } from './log'
import type { ChatAttachmentHandle, DeliveredFile, DeliveryFolder, FileDeliveryContext, FileDeliveryHandle, FileDeliveryRequest } from './file-delivery-types'
import { GroupFileDelivery } from './group-file-delivery'
import { findVolumeSource, withMergedVolumes } from './volume-merge'

export const groupFileDelivery = new GroupFileDelivery({
  read: () => {
    try { return readFileSync(FILE_DELIVERY_GROUPS_FILE, 'utf8') }
    catch (error: any) { if (error?.code === 'ENOENT') return undefined; throw error }
  },
  write: value => writeJsonStateAtomic(FILE_DELIVERY_GROUPS_FILE, value),
  mainChatId: context => feishu.mainChatIdForSession(context.projectName, context.chatId),
  getChatName: (chatId, signal) => feishuDrive.getChatName(chatId, signal),
  createFolder: (name, signal) => feishuDrive.createFolder(name, signal),
  getFolder: (folder, signal) => feishuDrive.getFolder(folder, signal),
  renameFolder: (folder, name, signal) => feishuDrive.renameFolder(folder, name, signal),
  grantFolderAccess: (folder, chatId, managerOpenId, signal) => feishuDrive.grantFolderAccess(folder, chatId, managerOpenId, signal),
})

export function createFileDelivery(context: FileDeliveryRequest, restore?: { folder: DeliveryFolder, parts: DeliveredFile[] }): FileDeliveryHandle {
  return new FileDeliveryBatch(context, {
    // A reply to a previous card must never create a folder or grant new permissions.
    resolveFolder: async (context, signal) => restore?.folder ?? groupFileDelivery.resolveFolder(context, signal),
    uploadFile: (path, folder, onUploaded, signal) => feishuDrive.uploadFile(path, folder, onUploaded, signal),
    uploadDeliverable: (path, folder, onProgress, signal) => feishuDrive.uploadDeliverable(path, folder, onProgress, signal, restore?.parts),
    sendCard: (snapshot, onFailure) => feishu.sendCard(context.chatId, fileDeliveryCard(snapshot), onFailure),
    persist: snapshot => writeJsonStateAtomic(join(FILE_DELIVERIES_DIR, `${snapshot.id}.json`), snapshot),
    reportError: async message => {
      logError('file delivery: failed', message)
      if (!await feishu.sendText(context.chatId, message)) throw new Error(message)
    },
  })
}

export async function mergeDeliveryVolumes(
  context: FileDeliveryContext, messageId: string, choice: number | undefined, signal: AbortSignal,
): Promise<void> {
  const { projectName, chatId, managerOpenId } = context
  if (!messageId) throw new Error('请回复原来的「交付文件」卡片，发送「合并分卷」')
  if (!managerOpenId) throw new Error('无法确认合并发起人')
  const owner = feishu.mainChatIdForSession(projectName, chatId)
  const folder = owner && groupFileDelivery.get(owner)
  if (!folder) throw new Error('找不到本群的云盘交付文件夹')
  const source = await findVolumeSource(FILE_DELIVERIES_DIR, chatId, messageId, folder, choice, signal)
  signal.throwIfAborted()
  await feishu.sendText(chatId, `正在合并 ${source.name} 的 ${source.parts.length} 个分卷，原分卷会保留。可发 stop 取消。`)
  await withMergedVolumes(feishuDrive, folder, source, async path => {
    if (feishu.mainChatIdForSession(projectName, chatId) !== owner || groupFileDelivery.get(owner)?.token !== folder.token) {
      throw new Error('合并期间群文件夹绑定改变，未上传')
    }
    const batch = createFileDelivery(context, { folder, parts: source.parts })
    const cancel = () => batch.cancel('已停止合并分卷')
    signal.addEventListener('abort', cancel, { once: true })
    try {
      batch.add(path)
      await batch.finish()
    } finally { signal.removeEventListener('abort', cancel) }
  }, signal)
}

/** 一轮的聊天附件（不超过 30 MB）；`reportCancelled` 收到被取消、没有发出的文件名。 */
export function createChatAttachmentDelivery(chatId: string, reportCancelled: (names: string[]) => void): ChatAttachmentHandle {
  return new ChatAttachmentBatch({
    send: (path, signal) => feishu.uploadAndSend(chatId, path, signal),
    reportCancelled,
    logError,
  })
}

/** One-time migration: old receipts persisted the initiator's open_id.
 * New receipts omit it; strip it from existing files so local history carries
 * no user identity. */
export function scrubLegacyDeliveryReceipts(dir = FILE_DELIVERIES_DIR): number {
  let names: string[]
  try { names = readdirSync(dir).filter(name => name.endsWith('.json')) } catch { return 0 }
  let scrubbed = 0
  for (const name of names) {
    const path = join(dir, name)
    let value: any
    try { value = JSON.parse(readFileSync(path, 'utf8')) }
    catch { continue }
    if (!value || typeof value !== 'object' || Array.isArray(value) || !('managerOpenId' in value)) continue
    delete value.managerOpenId
    writeJsonStateAtomic(path, value)
    scrubbed++
  }
  return scrubbed
}
