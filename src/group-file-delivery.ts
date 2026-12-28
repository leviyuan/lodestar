import type { DeliveryFolder, FileDeliveryContext, GroupDeliveryFolder } from './file-delivery-types'
import { FeishuRequestError } from './feishu-retry'

interface GroupFolderBinding {
  folder: GroupDeliveryFolder
}

export interface FileDeliveryGroupsState {
  version: 3
  groups: Record<string, GroupFolderBinding>
}

export interface GroupFileDeliveryDeps {
  read(): string | undefined
  write(value: FileDeliveryGroupsState): void
  /** Chat that owns the cloud folder: the project's main group for WT and BTW/FK sessions. */
  mainChatId(context: Pick<FileDeliveryContext, 'chatId' | 'projectName'>): string | null
  getChatName(chatId: string, signal?: AbortSignal): Promise<string>
  createFolder(name: string, signal?: AbortSignal): Promise<DeliveryFolder>
  getFolder(folder: DeliveryFolder, signal?: AbortSignal): Promise<GroupDeliveryFolder>
  renameFolder(folder: DeliveryFolder, name: string, signal?: AbortSignal): Promise<GroupDeliveryFolder>
  grantFolderAccess(folder: DeliveryFolder, chatId: string, managerOpenId: string, signal?: AbortSignal): Promise<void>
}

/** One folder per project main group. WT and BTW/FK groups deliver into it, so a
 * temporary group never creates a second folder named after its own chat. */
export class GroupFileDelivery {
  private state?: FileDeliveryGroupsState
  private readonly locks = new Map<string, Promise<void>>()

  constructor(private readonly deps: GroupFileDeliveryDeps) {}

  get(chatId: string): GroupDeliveryFolder | undefined {
    const folder = this.load().groups[chatId]?.folder
    return folder ? structuredClone(folder) : undefined
  }

  /** Only a new delivery can create or replace the main group's folder. */
  resolveFolder(context: FileDeliveryContext, signal: AbortSignal): Promise<GroupDeliveryFolder> {
    let owner: string
    try { owner = this.ownerChatId(context) } catch (error) { return Promise.reject(error) }
    return this.exclusive(`chat:${owner}`, () => this.prepare(context, owner, true, signal))
  }

  /** Explicit adoption for known existing deliverables; never searches or merges folders by name. */
  bindExisting(chatId: string, managerOpenId: string, existing: DeliveryFolder, projectName = chatId): Promise<GroupDeliveryFolder> {
    return this.exclusive(`chat:${chatId}`, async () => {
      const owner = this.ownerChatId({ chatId, projectName })
      if (owner !== chatId) throw new Error('临时群不单独绑定云空间文件夹')
      const current = this.load().groups[owner]
      if (current?.folder && current.folder.token !== existing.token) throw new Error('本群已经绑定其他文件夹')
      const folder = await this.readFolder(existing)
      this.commitFolder(owner, folder)
      return this.prepare({ chatId, managerOpenId, projectName }, owner, false)
    })
  }

  private ownerChatId(context: Pick<FileDeliveryContext, 'chatId' | 'projectName'>): string {
    const owner = this.deps.mainChatId(context)
    if (typeof owner !== 'string' || !owner.trim()) throw new Error('无法找到主群，不能创建交付文件夹')
    return owner
  }

  private async readFolder(folder: DeliveryFolder, signal?: AbortSignal): Promise<GroupDeliveryFolder> {
    const remote = await this.deps.getFolder(folder, signal)
    if (remote.token !== folder.token) throw new Error('云空间返回的文件夹与本群绑定不一致')
    return remote
  }

  private async prepare(
    context: Pick<FileDeliveryContext, 'chatId' | 'managerOpenId' | 'projectName'>,
    owner: string,
    create: boolean,
    signal?: AbortSignal,
  ): Promise<GroupDeliveryFolder> {
    signal?.throwIfAborted()
    const { chatId, managerOpenId } = context
    if (!chatId.trim() || !managerOpenId.trim()) throw new Error('无法确认交付群或管理权限接收人')
    const name = await this.deps.getChatName(owner, signal)
    if (!name.trim()) throw new Error('群名称 MISS')
    const bound = this.load().groups[owner]?.folder
    let folder: GroupDeliveryFolder | undefined
    if (bound) {
      try {
        folder = await this.readFolder(bound, signal)
      } catch (error) {
        if (!create || !isMissingFolder(error)) throw error
      }
    }
    const recreated = !!bound && !folder
    if (!folder) {
      if (!create) throw new Error('本群尚未绑定云空间文件夹')
      signal?.throwIfAborted()
      const created = { ...await this.deps.createFolder(name, signal), name }
      // Save the remote identity before granting access; a retry must reuse this exact folder.
      this.commitFolder(owner, created)
      // A failed check on a newly created folder must never start another creation.
      folder = await this.readFolder(created, signal)
    }
    if (folder.name !== name) folder = await this.deps.renameFolder(folder, name, signal)
    if (folder.name !== name) throw new Error('文件夹名称尚未与群名同步')
    this.commitFolder(owner, folder)
    // The main group keeps access to its project folder; a temporary group that
    // delivered here can view it too, without owning a folder of its own.
    await this.deps.grantFolderAccess(folder, owner, managerOpenId, signal)
    if (chatId !== owner) await this.deps.grantFolderAccess(folder, chatId, managerOpenId, signal)
    return recreated ? { ...folder, recreated: true } : folder
  }

  private exclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    const result = previous.then(action)
    const settled = result.then(() => {}, () => {})
    this.locks.set(key, settled)
    void settled.then(() => { if (this.locks.get(key) === settled) this.locks.delete(key) })
    return result
  }

  private load(): FileDeliveryGroupsState {
    if (this.state) return this.state
    const raw = this.deps.read()
    if (raw === undefined) return this.state = { version: 3, groups: {} }
    const parsed = JSON.parse(raw)
    if (![1, 2, 3].includes(parsed?.version) || !record(parsed.groups)) throw new Error('文件交付目录记录格式无效')
    const state: FileDeliveryGroupsState = { version: 3, groups: {} }
    for (const [chatId, value] of Object.entries(parsed.groups)) {
      if (!chatId || !record(value)) throw new Error('群文件夹绑定无效')
      // Legacy switches no longer affect delivery. Keep every bound folder, including
      // disabled or unresolvable old chats; entries with only a switch can be dropped.
      if (value.folder === undefined && parsed.version !== 3) continue
      validateFolder(value.folder)
      state.groups[chatId] = { folder: structuredClone(value.folder) }
    }
    const owners = new Map<string, string>()
    for (const [chatId, group] of Object.entries(state.groups)) {
      const owner = owners.get(group.folder.token)
      if (owner !== undefined) throw new Error(`云空间文件夹重复绑定到多个群：${owner} / ${chatId}`)
      owners.set(group.folder.token, chatId)
    }
    if (parsed.version !== 3) this.deps.write(state)
    return this.state = state
  }

  private commitFolder(chatId: string, folder: GroupDeliveryFolder): void {
    for (const [owner, group] of Object.entries(this.load().groups)) {
      if (owner !== chatId && group.folder?.token === folder.token) {
        throw new Error('云空间文件夹已绑定其他群，不能共用交付目录')
      }
    }
    const next = structuredClone(this.load())
    next.groups[chatId] = { folder }
    this.commit(next)
  }

  private commit(next: FileDeliveryGroupsState): void {
    this.deps.write(next)
    this.state = next
  }
}

/** A bare HTTP 404 (e.g. from a gateway) is not evidence that the folder is gone. */
function isMissingFolder(error: unknown): boolean {
  return error instanceof FeishuRequestError
    && (error.status === 404 || error.status === 200 || error.status === 400)
    && (String(error.code) === '1061007' || String(error.code) === '1061003')
}

function record(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validateFolder(folder: unknown): asserts folder is GroupDeliveryFolder {
  if (!record(folder) || typeof folder.token !== 'string' || !folder.token.trim()
    || typeof folder.name !== 'string' || !folder.name.trim() || typeof folder.url !== 'string') throw new Error('群文件夹绑定无效')
  const url = new URL(folder.url)
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('群文件夹链接无效')
}
