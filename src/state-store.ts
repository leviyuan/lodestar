import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname } from 'node:path'

const PRIVATE_FILE_MODE = 0o600
const PRIVATE_EXECUTABLE_MODE = 0o700
const PRIVATE_DIR_MODE = 0o700

function ensureParent(filePath: string): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE })
}

/**
 * Replace a state file atomically.
 *
 * Direct writeFileSync(path, ...) truncates the live file before writing; a
 * crash or full disk can therefore destroy the previous valid snapshot. This
 * helper writes a sibling temporary file and renames it over the live path.
 * Durable state also syncs the file before rename and the directory afterwards.
 */
function writeFileAtomicWithMode(filePath: string, content: string | Uint8Array, mode: number,
  createParent = true, kind: 'state' | 'cache' = 'state'): void {
  if (createParent) ensureParent(filePath)
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  let fd: number | null = null
  try {
    fd = openSync(tempPath, 'wx', mode)
    writeFileSync(fd, content)
    if (kind === 'state') fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(tempPath, filePath)
    try { chmodSync(filePath, mode) } catch {}

    if (kind === 'state' && process.platform !== 'win32') {
      let dirFd: number | null = null
      try {
        dirFd = openSync(dirname(filePath), 'r')
        fsyncSync(dirFd)
      } catch {
        // Some filesystems do not support directory fsync. The file itself
        // has already been fsynced and atomically renamed, so this is a
        // durability enhancement rather than a reason to report a false
        // transition failure after commit.
      } finally {
        if (dirFd !== null) {
          try { closeSync(dirFd) } catch {}
        }
      }
    }
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd) } catch {}
    }
    try { unlinkSync(tempPath) } catch {}
    throw error
  }
}

export interface AtomicWriteOptions {
  /** false: the parent must already exist. A lock directory another process
   * removed meanwhile is then reported as ENOENT instead of being recreated. */
  createParent?: boolean
  /** Final permission bits (default 0600), e.g. to keep a user file's own mode. */
  mode?: number
}

export function writeStateFileAtomic(filePath: string, content: string | Uint8Array, options: AtomicWriteOptions = {}): void {
  writeFileAtomicWithMode(filePath, content, options.mode ?? PRIVATE_FILE_MODE, options.createParent ?? true)
}

export function writeExecutableFileAtomic(filePath: string, content: string | Uint8Array): void {
  writeFileAtomicWithMode(filePath, content, PRIVATE_EXECUTABLE_MODE)
}

/** 启动后没能读出来的状态文件 → 原件留底的路径。 */
const unreadable = new Map<string, string>()
let unreadableNotices: string[] = []

/**
 * 状态文件在，却读不出来（没有权限、内容损坏、格式不符）：调用方按空白继续，但内存里的表并不完整，
 * 直接写回会把原来的记录全部盖掉。登记后，下一次 `writeJsonStateAtomic` 先把原件改名留底。
 * `holds` 是给用户看的内容名，会生成一条群内说明；省略时只留底、不打扰用户。
 */
export function keepUnreadableState(filePath: string, error: unknown, holds?: string): void {
  if (unreadable.has(filePath)) return
  const kept = `${filePath}.unreadable-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}`
  unreadable.set(filePath, kept)
  if (!holds) return
  // 解析错误的原文可能带着文件里的片段，而看到说明的群不一定与它有关。
  const reason = error instanceof SyntaxError ? '内容不是合法的 JSON'
    : (error as NodeJS.ErrnoException)?.code ?? (error instanceof Error ? error.message : String(error))
  unreadableNotices.push(`⚠️ Lodestar 启动时读不出${holds}（${reason}），先按空白继续。原文件没有丢，会保留为数据目录里的 ${basename(kept)}；修好后换回原名 ${basename(filePath)} 再重启，就能恢复。`)
}

/** 取走还没告诉用户的说明；每个文件只说一次。 */
export function takeUnreadableStateNotices(): string[] {
  const notices = unreadableNotices
  unreadableNotices = []
  return notices
}

/** Worker 有独立的模块状态，将其中产生的留底说明交给主线程，仍由下一条群消息带出。 */
export function forwardUnreadableStateNotices(notices: string[]): void {
  for (const notice of notices) {
    if (!unreadableNotices.includes(notice)) unreadableNotices.push(notice)
  }
}

function preserveUnreadableState(filePath: string): void {
  const kept = unreadable.get(filePath)
  if (kept) {
    // 留不下原件就不写，由调用方报告保存失败。
    try { renameSync(filePath, kept) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    unreadable.delete(filePath)
  }
}

export function writeJsonStateAtomic(filePath: string, value: unknown): void {
  preserveUnreadableState(filePath)
  writeStateFileAtomic(filePath, JSON.stringify(value, null, 2) + '\n')
}

/** 仅用于能从原件完整重建的缓存。保留私有权限、损坏留底和原子替换，
 * 由系统批量落盘，避免初次读取大量历史时为每个缓存文件同步冲刷两次磁盘。 */
export function writeJsonCacheAtomic(filePath: string, value: unknown): void {
  preserveUnreadableState(filePath)
  writeFileAtomicWithMode(filePath, JSON.stringify(value) + '\n', PRIVATE_FILE_MODE, true, 'cache')
}
