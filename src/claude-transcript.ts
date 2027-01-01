import { constants, realpathSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { isClaudeReasoningEffort, type ClaudeReasoningEffort } from './agent-process'

/** Native history naming: canonical cwd, ASCII path encoding, and the native long-path hash. */
export interface ClaudeTranscriptOptions {
  /** Effective child CONFIG_DIR; explicit empty string uses the native default. */
  configDir?: string
  /** Effective child PROJECT_DIR_NAME; explicit empty string disables an inherited override. */
  projectDirName?: string
}

export function claudeTranscriptDir(workDir: string, options: ClaudeTranscriptOptions = {}): string {
  const configuredDir = options.configDir ?? process.env.CLAUDE_CONFIG_DIR
  const configDir = (configuredDir || join(homedir(), '.claude')).normalize('NFC')
  const override = options.projectDirName ?? process.env.CLAUDE_CODE_PROJECT_DIR_NAME
  if (configuredDir && override && /^[A-Za-z0-9_-]{1,64}$/.test(override)
    && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(override)) {
    return join(configDir, 'projects', override)
  }
  let canonical = resolve(workDir)
  // The native catalog falls back to the absolute spelling if realpath is unavailable.
  try { canonical = realpathSync(canonical) } catch {}
  if (process.platform === 'darwin') canonical = canonical.normalize('NFC')
  const encoded = canonical.replace(/[^a-zA-Z0-9]/g, '-')
  // Claude Code uses a signed 32-bit string hash, then abs/base36, past 200 chars.
  let hash = 0
  if (encoded.length > 200) for (let i = 0; i < canonical.length; i++) hash = ((hash << 5) - hash + canonical.charCodeAt(i)) | 0
  return join(configDir, 'projects', encoded.length > 200 ? `${encoded.slice(0, 200)}-${Math.abs(hash).toString(36)}` : encoded)
}

export function claudeTranscriptPath(workDir: string, sessionId: string, options: ClaudeTranscriptOptions = {}): string {
  return join(claudeTranscriptDir(workDir, options), `${sessionId}.jsonl`)
}

const TAIL_BYTES = 256 * 1024
const NATIVE_ID = /^[a-zA-Z0-9_-]{1,128}$/

async function tailLines(path: string): Promise<string[]> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || !stat.size) return []
    const start = Math.max(0, stat.size - TAIL_BYTES)
    const buffer = Buffer.alloc(stat.size - start)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n')
    return start ? lines.slice(1) : lines
  } finally {
    await file.close()
  }
}

/** The SDK result names the last notification in a merged input. Walk
 * only the directly linked notification parents in this main transcript.
 * Replies, ordinary inputs, branches and missing records break the chain. */
export async function readClaudeNotificationBatch(dir: string, sessionId: string, runId: string): Promise<string[]> {
  if (!NATIVE_ID.test(sessionId) || !runId) return []
  const notifications = new Map<string, { run: string; parent: string }>()
  let anchor: string | undefined
  for (const line of await tailLines(join(dir, `${sessionId}.jsonl`))) {
    if (!line.includes('"task-notification"')) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (row?.sessionId !== sessionId || row.type !== 'user' || row.isSidechain || row.agentId
      || row.origin?.kind !== 'task-notification' || row.origin.subkind
      || typeof row.origin.runId !== 'string' || !row.origin.runId || typeof row.uuid !== 'string' || !row.uuid) continue
    if (notifications.has(row.uuid)) return []
    if (row.origin.runId === runId) {
      if (anchor) return []
      anchor = row.uuid
    }
    notifications.set(row.uuid, { run: row.origin.runId, parent: row.parentUuid })
  }
  const runs = new Set<string>()
  while (anchor) {
    const item = notifications.get(anchor)
    if (!item) break
    if (runs.has(item.run)) return []
    runs.add(item.run)
    anchor = item.parent
  }
  return [...runs]
}

/** The CLI appends api-request before the child gets its first response.
 * Only that child's own request/assistant rows carry the applied setting.
 * Skip schema, prompt and tool content, and never look up a different file. */
export async function readClaudeChildSettings(
  dir: string, sessionId: string, agentId: string, startedAt: number, assistantUuid?: string,
): Promise<{ model?: string; effort: ClaudeReasoningEffort } | undefined> {
  if (!NATIVE_ID.test(sessionId) || !NATIVE_ID.test(agentId)) return
  const path = join(dir, sessionId, 'subagents', `agent-${agentId}.jsonl`)
  const lines = await tailLines(path)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line.includes('"api-request"') && !line.includes('"assistant"')) continue
    let row
    try { row = JSON.parse(line) } catch { continue } // concurrent append
    if (row?.sessionId !== sessionId || row.agentId !== agentId) continue
    const request = row.type === 'api-request'
    if (!request && row.type !== 'assistant') continue
    // A resumed worker appends to its previous file. The SDK's written_at
    // and the request timestamp are both on the CLI's clock.
    const exact = !request && assistantUuid && row.uuid === assistantUuid
    if (!exact && !(typeof row.timestamp === 'string' && Date.parse(row.timestamp) >= startedAt)) continue
    if (request && row.querySource && !String(row.querySource).startsWith('agent:')) continue
    const model = request ? row.params?.model : row.message?.model
    if (model === '<synthetic>') continue
    const level = request ? row.params?.output_config?.effort : row.effort ?? row.perTurnEffort
    if (isClaudeReasoningEffort(level)) {
      return { effort: level, model: typeof model === 'string' ? model.trim() || undefined : undefined }
    }
    // A real request with no effort parameter uses the model default.
    // Absence of a record or an unrecognized value cannot establish this.
    if (request && level == null && typeof model === 'string' && model.trim()) {
      return { model: model.trim(), effort: 'default' }
    }
  }
}
