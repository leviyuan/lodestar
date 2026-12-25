/** 自动 BTW 开关：按群名（项目）保存。开着时，这个群里的每条普通消息各开一个 BTW 群处理（`session-temp.ts` 的 `runAutoBtw`）。 */
import { readFileSync } from 'node:fs'
import { logError } from './log'
import { AUTO_BTW_FILE } from './paths'
import { keepUnreadableState, writeJsonStateAtomic } from './state-store'

let enabled: Set<string> | null = null

function names(): Set<string> {
  if (enabled) return enabled
  try {
    const raw: unknown = JSON.parse(readFileSync(AUTO_BTW_FILE, 'utf8'))
    if (!Array.isArray(raw) || raw.some(name => typeof name !== 'string')) throw new Error('auto btw state format invalid')
    enabled = new Set(raw as string[])
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logError('auto btw state load failed', error)
      keepUnreadableState(AUTO_BTW_FILE, error, '自动 BTW 的开关')
    }
    enabled = new Set()
  }
  return enabled
}

export function autoBtwEnabled(sessionName: string): boolean { return names().has(sessionName) }

/** 立即生效并落盘；写入失败时抛错，开关保持原样。 */
export function setAutoBtw(sessionName: string, on: boolean): void {
  if (names().has(sessionName) === on) return
  const next = new Set(names())
  if (on) next.add(sessionName)
  else next.delete(sessionName)
  writeJsonStateAtomic(AUTO_BTW_FILE, [...next].sort())
  enabled = next
}

/** 仅供测试：丢掉内存里的开关，下次重新读文件。 */
export function resetAutoBtwForTest(): void { enabled = null }
