import { mkdtemp, open, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { logError } from './log'
import type { DeliveredFile, DeliveryFolder, FileDeliverySnapshot } from './file-delivery-types'
import type { FeishuDriveClient } from './feishu-drive'

export interface VolumeSource {
  name: string
  parts: DeliveredFile[]
}

/** Only a reply to the original card identifies a set of volumes. Never open a receipt's old local path. */
export async function findVolumeSource(
  directory: string, chatId: string, messageId: string, folder: DeliveryFolder, choice: number | undefined, signal: AbortSignal,
): Promise<VolumeSource> {
  const missing = '找不到本群这张交付卡的记录，请回复原来的「交付文件」卡片'
  if (!chatId || !messageId || !folder.token) throw new Error(missing)
  const files = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') throw new Error(missing)
    throw error
  })
  for (const item of files) {
    signal.throwIfAborted()
    if (!item.isFile() || !item.name.endsWith('.json')) continue
    let receipt: FileDeliverySnapshot
    try { receipt = JSON.parse(await readFile(join(directory, item.name), { encoding: 'utf8', signal })) }
    catch (error) {
      signal.throwIfAborted()
      logError('file delivery: unreadable receipt', error)
      continue
    }
    if (receipt?.chatId !== chatId || receipt.messageId !== messageId) continue
    if (receipt.version !== 1 || !receipt.folderAccessReady || receipt.folder?.token !== folder.token || !Array.isArray(receipt.files)) {
      throw new Error('原交付记录无效或已不属于当前群文件夹')
    }
    const volumes = receipt.files.filter(file => file.status === 'ready' && file.splitKind === 'raw')
    if (!volumes.length) throw new Error('这张卡没有可合并的 .001 分卷，独立的 .partN.zip 可分别解压')
    const selected = choice === undefined && volumes.length === 1 ? volumes[0] : volumes[(choice ?? 0) - 1]
    if (!selected) {
      const names = volumes.map((file, i) => `${i + 1}. ${file.name}`).join('\n')
      throw new Error(`请回复原交付卡发送「合并分卷 序号」，例如「合并分卷 1」\n${names}`)
    }
    const { name, bytes, parts, totalParts } = selected
    if (typeof name !== 'string' || !name || /[\\/\0]/.test(name) || name === '.' || name === '..'
      || (process.platform === 'win32' && name.includes(':'))) throw new Error('原文件名无效')
    if (!Array.isArray(parts) || parts.length < 2 || parts.length !== totalParts) throw new Error('交付记录缺少分卷')
    const width = Math.max(3, String(parts.length).length)
    const tokens = new Set<string>()
    let size = 0
    for (const [i, part] of parts.entries()) {
      if (part?.name !== `${name}.${String(i + 1).padStart(width, '0')}` || !Number.isSafeInteger(part.bytes) || part.bytes <= 0
        || typeof part.token !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(part.token) || tokens.has(part.token)) {
        throw new Error('分卷编号、标识或大小无效')
      }
      tokens.add(part.token)
      size += part.bytes
    }
    if (!Number.isSafeInteger(size) || size !== bytes) throw new Error('分卷总大小与原件不符')
    return { name, parts }
  }
  throw new Error(missing)
}

export async function withMergedVolumes(
  drive: Pick<FeishuDriveClient, 'downloadVolumes'>, folder: DeliveryFolder, source: VolumeSource,
  deliver: (path: string) => Promise<void>, signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  const dir = await mkdtemp(join(tmpdir(), 'lodestar-merge-'))
  try {
    const path = join(dir, source.name)
    const handle = await open(path, 'wx', 0o600)
    try { await drive.downloadVolumes(folder, source.parts, handle, signal) }
    finally { await handle.close() }
    signal.throwIfAborted()
    await deliver(path)
  } finally { await rm(dir, { recursive: true, force: true }) }
}
