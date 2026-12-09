import { join } from 'node:path'
import { readFileSync, readdirSync } from 'node:fs'
import * as feishu from './feishu'
import { feishuDrive } from './feishu-drive'
import { ChatAttachmentBatch, FileDeliveryBatch } from './file-delivery'
import { fileDeliveryCard } from './cards/files'
import { FILE_DELIVERIES_DIR, FILE_DELIVERY_GROUPS_FILE } from './paths'
import { writeJsonStateAtomic } from './state-store'
import { logError } from './log'
import type { FileDeliveryHandle, FileDeliveryRequest } from './file-delivery-types'
import { GroupFileDelivery } from './group-file-delivery'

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

export function createFileDelivery(context: FileDeliveryRequest): FileDeliveryHandle {
  return new FileDeliveryBatch(context, {
    resolveFolder: (context, signal) => groupFileDelivery.resolveFolder(context, signal),
    uploadFile: (path, folder, onUploaded, signal) => feishuDrive.uploadFile(path, folder, onUploaded, signal),
    uploadDeliverable: (path, folder, onProgress, signal) => feishuDrive.uploadDeliverable(path, folder, onProgress, signal),
    sendCard: (snapshot, onFailure) => feishu.sendCard(context.chatId, fileDeliveryCard(snapshot), onFailure),
    persist: snapshot => writeJsonStateAtomic(join(FILE_DELIVERIES_DIR, `${snapshot.id}.json`), snapshot),
    reportError: async message => {
      logError('file delivery: failed', message)
      if (!await feishu.sendText(context.chatId, message)) throw new Error(message)
    },
  })
}

/** 一轮的聊天附件（不超过 30 MB）；`reportCancelled` 收到被取消、没有发出的文件名。 */
export function createChatAttachmentDelivery(chatId: string, reportCancelled: (names: string[]) => void): FileDeliveryHandle {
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
