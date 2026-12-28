/** A delivery is scoped to one chat and one turn; URLs refer to persistent Drive files. */
export interface DeliveryFolder {
  token: string
  url: string
  /** Only on the receipt of the delivery that replaced a missing folder, never on the saved binding. */
  recreated?: true
}

export interface GroupDeliveryFolder extends DeliveryFolder {
  name: string
}

export interface DeliveredFile {
  token: string
  url: string
  name: string
  bytes: number
}

export type FileDeliverySplitKind = 'zip' | 'raw'

export interface DeliveredFileOutcome {
  bytes: number
  file?: DeliveredFile
  parts?: DeliveredFile[]
  splitKind?: FileDeliverySplitKind
  totalParts?: number
  /** Additional, independently permission-checked copy for mobile playback. */
  preview?: DeliveredFile
  previewError?: string
}

export interface FileDeliveryEntry extends Partial<DeliveredFileOutcome> {
  id: string
  path: string
  name: string
  status: 'pending' | 'ready' | 'failed'
  error?: string
}

export interface FileDeliverySnapshot {
  version: 1
  id: string
  chatId: string
  /** Legacy receipts only; new receipts do not persist the initiator. */
  managerOpenId?: string
  projectName: string
  createdAt: number
  folder?: DeliveryFolder
  folderAccessReady: boolean
  files: FileDeliveryEntry[]
  messageId?: string
  completedAt?: number
  error?: string
}

export interface FileDeliveryContext {
  chatId: string
  managerOpenId: string
  projectName: string
  createdAt: number
}

export interface FileDeliveryRequest extends FileDeliveryContext {
  /** Reads the initiator when the turn has none of its own (a backend-started turn);
   * called at most once, when the folder is first needed. Never persisted. */
  lookupManagerOpenId?: () => Promise<string>
}

export interface ChatAttachmentHandle {
  add(path: string): void
  cancel(reason: string): boolean
  /** 目前已经发到群里的路径：`stop` 或进程退出的那一轮不等其余文件，先按这些计数。 */
  readonly sent: readonly string[]
  /** 等在途的文件都有结果，返回发到群里的本地路径。 */
  finish(): Promise<string[]>
}

/** 一张云空间交付卡：传完就自己发，`finish` 等它发完；取消的由 `finish` 发。 */
export interface FileDeliveryHandle extends ChatAttachmentHandle {
  /** 交付卡已经开始发，后面的文件要另开一批。 */
  readonly closed: boolean
}
