import { boundedErrorResponse, writeBodyToFileAt } from './feishu-download'
import { networkFetch } from './network'
import {
  FeishuRecoveryWindow, FeishuRequestError, UPLOAD_RECOVERY_MS, UPLOAD_REQUEST_TIMEOUT_MS,
  feishuRetryAfterMs, isTransientFeishuError, readFeishuResponse, withFeishuRetry,
} from './feishu-retry'
import { feishuErrorDetails, formatFeishuError, redactMemberIds, redactPersonIdentifiers } from './feishu-errors'
import { PerKeyActor } from './card-action-runtime'
import { withChatMessageOrder } from './chat-message-order'
import { SerialQueue } from './serial-queue'
import { AGENT_PROVIDERS, isAgentProvider, isAgyReasoningEffort, isDshReasoningEffort } from './agent-process'
/**
 * Feishu (Lark) primitives: Lark client, tenant token cache, chat
 * directory, sendText/sendCard, reactions, attachment download, project
 * provisioning, and Codex ChatGPT-auth check.
 *
 * Higher layers (cardkit / session / daemon) build on this.
 */

import * as lark from '@larksuiteoapi/node-sdk'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { constants, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
import { config, type ProjectProfile } from './config'
import { isFeishuPathId, openApiBaseFor } from './feishu-endpoint'
import { isCodexReasoningEffort, resolveCodexBin } from './codex-process'
import { buildCodexSpawnPath } from './codex-spawn-path'
import {
  isClaudeReasoningEffort,
  providerFromModel,
  type AgentProvider,
  type AgentReasoningEffort,
} from './agent-process'
import {
  ALIVE_MARKER_FILE,
  SESSION_CHAT_MAP_FILE,
  SESSION_MODEL_MAP_FILE,
  SESSION_RESUME_MAP_FILE,
  SESSION_TURNS_MAP_FILE,
  TEMP_SESSION_LEASES_FILE,
} from './paths'
import { formatLogDiagnostic, log, logDiagnostic, logError, type NoticeType } from './log'
import { attachmentDir } from './attachments'
import { sessionActivity } from './session-activity'
import { setAutoBtw } from './auto-btw'
import { sync as spawnSync } from 'cross-spawn'
import { codexAccounts, DEFAULT_CODEX_ACCOUNT } from './codex-accounts'
import { scrubAgentHostEnv } from './agent-env'
import { keepUnreadableState, writeJsonStateAtomic } from './state-store'
import { profileForWorkspace, resolveWorkspaceDir } from './workspace'
import { SESSION_NAME_MAX, mainSessionName, normalizeTempRole, stripTempSuffix, tempProjectName, tempRoleChatName } from './session-name'
import { initProjectRepository } from './worktree'
import { CARD_JSON_MAX_BYTES, neutralizeMarkdownImagesInCard, sanitizeMarkdownForCardKit } from './cards/elements'
import {
  validateConversationLaunch,
  type ConversationBranchBase,
  type ConversationCheckpoint,
  type ConversationLaunch,
  type ConversationRef,
  type PendingConversationLaunch,
} from './conversation'

const APP_ID = config.feishu.app_id
const APP_SECRET = config.feishu.app_secret
/** 飞书缺省为 `https://open.feishu.cn/open-apis`；[feishu].domain 切换 Lark 或私有化源站。 */
export const OPEN_API_BASE = openApiBaseFor(config.feishu.domain)
/** SDK 与长连接使用的区域。飞书用 Domain.Feishu（与历史默认一致）。 */
export function sdkDomain(): lark.Domain | string {
  const domain = config.feishu.domain
  if (domain === 'lark') return lark.Domain.Lark
  if (domain && domain !== 'feishu') return domain
  return lark.Domain.Feishu
}
export const PROJECTS_ROOT = config.runtime.projects_root

export interface TempSessionLease {
  sessionName: string
  chatId: string
  createdAt: number
}

const tempSessionLeaseByChat = new Map<string, TempSessionLease>()

function saveTempSessionLeases(): void {
  const value: Record<string, TempSessionLease> = {}
  for (const [chatId, lease] of tempSessionLeaseByChat) value[chatId] = lease
  writeJsonStateAtomic(TEMP_SESSION_LEASES_FILE, value)
}

export function loadTempSessionLeases(): void {
  tempSessionLeaseByChat.clear()
  try {
    const value = JSON.parse(readFileSync(TEMP_SESSION_LEASES_FILE, 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('lease file must contain an object')
    for (const [chatId, raw] of Object.entries(value)) {
      const lease = raw as Partial<TempSessionLease>
      if (
        typeof chatId !== 'string' || !chatId
        || lease.chatId !== chatId
        || typeof lease.sessionName !== 'string' || !tempProjectName(lease.sessionName)
        || typeof lease.createdAt !== 'number' || !Number.isFinite(lease.createdAt)
      ) {
        log('feishu temporary-session lease invalid')
        continue
      }
      tempSessionLeaseByChat.set(chatId, {
        chatId,
        sessionName: lease.sessionName,
        createdAt: lease.createdAt,
      })
    }
  } catch (error: any) {
    if (error?.code === 'ENOENT') return
    logError('feishu temporary-session leases load failed', error)
    keepUnreadableState(TEMP_SESSION_LEASES_FILE, error, '临时群登记')
  }
}

export function registerTempSessionLease(sessionName: string, chatId: string): void {
  if (!tempProjectName(sessionName)) throw new Error(`refusing to lease non-temporary session name "${sessionName}"`)
  if (!chatId) throw new Error('cannot lease a temporary session without chat_id')
  for (const lease of tempSessionLeaseByChat.values()) {
    if (lease.sessionName === sessionName && lease.chatId !== chatId) {
      throw new Error(`temporary session name "${sessionName}" is already leased to ${lease.chatId}`)
    }
  }
  const previous = tempSessionLeaseByChat.get(chatId)
  const lease: TempSessionLease = { sessionName, chatId, createdAt: Date.now() }
  tempSessionLeaseByChat.set(chatId, lease)
  try { saveTempSessionLeases() } catch (error) {
    if (previous) tempSessionLeaseByChat.set(chatId, previous)
    else tempSessionLeaseByChat.delete(chatId)
    throw error
  }
}

export function hasTempSessionLease(sessionName: string, chatId: string): boolean {
  const lease = tempSessionLeaseByChat.get(chatId)
  return lease?.sessionName === sessionName && lease.chatId === chatId
}

/** 本机登记的全部临时会话租约，按创建时间倒序（同刻按群名），供 `bl` 列表按项目筛选。
 * 返回副本，调用方不能借此改动持久状态。 */
export function listTempSessionLeases(): TempSessionLease[] {
  return [...tempSessionLeaseByChat.values()]
    .map(lease => ({ ...lease }))
    .sort((a, b) => b.createdAt - a.createdAt || a.sessionName.localeCompare(b.sessionName))
}

/** Per-project launch profile for `sessionName`, or undefined when the
 * project runs with Lodestar defaults. Sourced from `[projects.<name>].*`
 * in config.toml. Lets an external project (e.g. evolving) override cwd,
 * tool set, and MCP loading without touching other projects. */
export function projectProfile(sessionName: string): ProjectProfile | undefined {
  return config.projects[sessionName]
}

/** Session 与 worktree 共用项目目录解析，遵循 [projects.<name>].cwd。 */
export function resolveProjectDir(projectName: string): string {
  return resolveWorkspaceDir(projectName, PROJECTS_ROOT, config.projects)
}

export function projectProfileForDirectory(workDir: string): ProjectProfile | undefined {
  return profileForWorkspace(workDir, PROJECTS_ROOT, config.projects)
}

// Keep response headers until diagnostics have been extracted. The SDK's
// default response interceptor otherwise discards header-only request IDs.
type SdkHttp = NonNullable<ConstructorParameters<typeof lark.Client>[0]['httpInstance']>
const sdkRecovery = new AsyncLocalStorage<{ recovery: FeishuRecoveryWindow; signal?: AbortSignal }>()
const sdkRequest: SdkHttp['request'] = async <T = any, R = T, D = any>(options: Parameters<SdkHttp['request']>[0] & { data?: D }): Promise<R> => {
  const { recovery, signal: cancel } = sdkRecovery.getStore() ?? {}
  // Reserve at dispatch, after SDK token lookup. Use the same chat quota for
  // all message types, retries, and the raw text fallback.
  const chatId = (options.data as { receive_id?: unknown } | undefined)?.receive_id
  if (recovery && options.method === 'POST' && options.url?.endsWith('/im/v1/messages') && typeof chatId === 'string') {
    await waitForMessageSlot(chatId, recovery)
    cancel?.throwIfAborted()
  }
  // Axios itself never gives up on a connection that stays open without an answer, and callers outside a
  // recovery window hold their chat's queue meanwhile. A window only shortens the limit to the time left.
  const timeout = recovery ? recovery.timeoutMs(RAW_FETCH_TIMEOUT_MS) : RAW_FETCH_TIMEOUT_MS
  const signal = AbortSignal.timeout(timeout)
  try {
    // Use the original transport so the SDK's default options and request
    // interceptors (including its User-Agent) remain unchanged.
    const response = await lark.defaultHttpInstance.request({
      ...options,
      timeout, signal,
      $return_headers: true,
    } as any) as any
    const details = feishuErrorDetails({ data: response.data, headers: response.headers })
    if (response.data && typeof response.data === 'object' && !Array.isArray(response.data)) {
      if (details.logId) response.data.log_id = details.logId
      // Business rejections also arrive over HTTP 200. The SDK strips their
      // headers before the generated method returns the body to sdkApiError.
      if (details.retryAfter && response.data.code) response.data.retryAfter = details.retryAfter
    }
    // The SDK token manager turns a 200 business rejection into a plain
    // Error with no code, request ID or cooldown. Preserve them here, before
    // it sees a missing token, so the enclosing operation can recover.
    if (recovery && options.url?.endsWith('/auth/v3/tenant_access_token/internal')
      && response.data?.code !== undefined && response.data.code !== 0) {
      throw sdkApiError('tenant token', response.data)
    }
    return ((options as any).$return_headers ? response : response.data) as R
  } catch (error) {
    if (signal.aborted && signal.reason?.name === 'TimeoutError') throw signal.reason
    // Preserve the SDK/Axios object, including permission scopes and retry data.
    if (error instanceof Error) {
      const details = feishuErrorDetails(error)
      error.message = formatFeishuError(error)
      Object.assign(error, { apiMessage: details.message, logId: details.logId })
    }
    throw error
  }
}
const sdkHttp: SdkHttp = {
  request: sdkRequest,
  get: (url, options) => sdkRequest({ ...options, url, method: 'GET' }),
  delete: (url, options) => sdkRequest({ ...options, url, method: 'DELETE' }),
  head: (url, options) => sdkRequest({ ...options, url, method: 'HEAD' }),
  options: (url, options) => sdkRequest({ ...options, url, method: 'OPTIONS' }),
  post: (url, data, options) => sdkRequest({ ...options, url, data, method: 'POST' }),
  put: (url, data, options) => sdkRequest({ ...options, url, data, method: 'PUT' }),
  patch: (url, data, options) => sdkRequest({ ...options, url, data, method: 'PATCH' }),
}

export const client = new lark.Client({
  appId: APP_ID, appSecret: APP_SECRET, domain: sdkDomain(), disableTokenCache: false,
  httpInstance: sdkHttp,
  // SDK defaults can print request bodies and credentials directly to console.
  logger: {
    error: (...messages: unknown[]) => { for (const message of messages.flat(2)) logError('feishu sdk error', message) },
    warn: (...messages: unknown[]) => { for (const message of messages.flat(2)) logError('feishu sdk warning', message) },
    info: () => {}, debug: () => {}, trace: () => {},
  },
})

function sdkApiError(label: string, raw: unknown): FeishuRequestError {
  const details = feishuErrorDetails(raw)
  return new FeishuRequestError(`${label} failed ${formatFeishuError(raw)}`, details.status, details.code, details.retryAfter, details.logId, details.message)
}

const RAW_FETCH_TIMEOUT_MS = 15_000

function withOutputRecovery<T>(
  label: string, operation: (recovery: FeishuRecoveryWindow) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  const recovery = new FeishuRecoveryWindow()
  // Generated SDK methods do not accept HTTP timeouts. Keep the deadline in
  // this async call tree so token acquisition and every transport request use
  // its remaining budget, without changing concurrent callers' timeouts.
  // `signal` cancels further attempts and retry waits; a request already sent completes.
  return sdkRecovery.run({ recovery, signal }, async () => {
    try { return await withFeishuRetry(label, () => operation(recovery), { recovery, signal }) }
    catch (error) {
      // A definitive upstream rejection is not retried, but it does not need
      // to interrupt the group before the output's one-minute grace period.
      // Caller cancellation remains immediate.
      if (!(error instanceof Error && error.name === 'AbortError')) await recovery.waitUntilDeadline()
      throw error
    }
  })
}

/** File uploads and the attachment messages that follow them: the shared long upload
 * window, transient failures retried without an attempt cap, definitive rejections and
 * cancellation reported at once. SDK calls inside take their deadline from this window. */
function withAttachmentRecovery<T>(
  label: string, operation: (recovery: FeishuRecoveryWindow) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  const recovery = new FeishuRecoveryWindow(UPLOAD_RECOVERY_MS)
  return sdkRecovery.run({ recovery, signal }, () => withFeishuRetry(label, () => operation(recovery), { recovery, signal }))
}

function rawFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  return networkFetch(input, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(RAW_FETCH_TIMEOUT_MS),
  })
}

async function fetchFeishuJson(input: string, init: RequestInit, label: string): Promise<any> {
  const signal = init.signal ?? AbortSignal.timeout(RAW_FETCH_TIMEOUT_MS)
  try {
    return await readFeishuResponse(await rawFetch(input, { ...init, signal }), label)
  } catch (error) {
    // node-fetch reports our deadline as AbortError, including during body reads.
    // Restore only an actual timeout reason; caller cancellation stays permanent.
    if (signal.aborted && signal.reason?.name === 'TimeoutError') throw signal.reason
    throw error
  }
}

// ── Tenant token (cached, used by raw fetch wrappers) ──────────────────
let cachedToken = ''
let tokenExpiry = 0
let tokenInFlight: Promise<string> | null = null
export async function getTenantToken(recovery?: FeishuRecoveryWindow, cancel?: AbortSignal): Promise<string> {
  cancel?.throwIfAborted()
  recovery?.timeoutMs(RAW_FETCH_TIMEOUT_MS)
  if (cachedToken && Date.now() < tokenExpiry) return cachedToken
  tokenInFlight ??= (async () => {
    const data = await fetchFeishuJson(`${OPEN_API_BASE}/auth/v3/tenant_access_token/internal`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET }),
    }, 'tenant token')
    if (typeof data.tenant_access_token !== 'string' || !data.tenant_access_token.trim()) {
      throw new Error('feishu: tenant token MISS')
    }
    cachedToken = data.tenant_access_token
    tokenExpiry = Date.now() + Math.max(0, (data.expire ?? 7200) - 60) * 1000
    return cachedToken
  })().finally(() => { tokenInFlight = null })
  if (!recovery) return tokenInFlight
  // Only stop this caller's read-only wait. The shared refresh retains its own
  // timeout and may still provide a token to other callers after this deadline.
  const pending = tokenInFlight
  const deadline = AbortSignal.timeout(recovery.timeoutMs(60_000))
  const signal = cancel ? AbortSignal.any([deadline, cancel]) : deadline
  return new Promise<string>((resolve, reject) => {
    const onTimeout = (): void => {
      try { recovery.timeoutMs(1) }
      catch (error) { reject(error); return }
      reject(signal.reason)
    }
    signal.addEventListener('abort', onTimeout, { once: true })
    pending.then(token => {
      signal.removeEventListener('abort', onTimeout)
      try {
        recovery.timeoutMs(1)
        resolve(token)
      } catch (error) { reject(error) }
    }, error => {
      signal.removeEventListener('abort', onTimeout)
      reject(error)
    })
  })
}

// ── Chat directory ─────────────────────────────────────────────────────
export const chatNameCache = new Map<string, string>()
export const preferredChatForSession = new Map<string, string>()

export function loadSessionChatMap(): void {
  try {
    const obj = JSON.parse(readFileSync(SESSION_CHAT_MAP_FILE, 'utf8'))
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('chat map must contain an object')
    for (const [name, id] of Object.entries(obj)) {
      if (typeof id === 'string') preferredChatForSession.set(name, id)
    }
  } catch (e: any) {
    if (e?.code === 'ENOENT') return
    logError('feishu chat bindings load failed', e)
    keepUnreadableState(SESSION_CHAT_MAP_FILE, e, '各项目绑定的群')
  }
}

function saveSessionChatMap(): void {
  try { saveSessionChatMapChecked() }
  catch (e) { logError('feishu chat bindings save failed', e) }
}

function saveSessionChatMapChecked(): void {
  const obj: Record<string, string> = {}
  for (const [k, v] of preferredChatForSession) obj[k] = v
  writeJsonStateAtomic(SESSION_CHAT_MAP_FILE, obj)
}

export function bindSessionToChat(sessionName: string, chatId: string): void {
  if (preferredChatForSession.get(sessionName) === chatId) return
  preferredChatForSession.set(sessionName, chatId)
  saveSessionChatMap()
}

export function unbindSessionChat(sessionName: string): void {
  const prev = preferredChatForSession.get(sessionName)
  if (!prev) return
  preferredChatForSession.delete(sessionName)
  saveSessionChatMap()
}

// ── Session resume map ────────────────────────────────────────────────
// `sessionName → provider → last-known backend conversation`. Persisted so
// daemon restarts don't strand the user with a fresh conversation when
// they next type `restart`. Updated when a turn starts, not when it
// finishes, so in-flight turns are resumable after daemon exit.
const lastSessionRefByName = new Map<string, Partial<Record<AgentProvider, ConversationRef>>>()

function setSessionResumeInMemory(sessionName: string, ref: ConversationRef): void {
  const entry = lastSessionRefByName.get(sessionName) ?? {}
  entry[ref.provider] = ref
  lastSessionRefByName.set(sessionName, entry)
}

function parsePersistedResumeRef(value: unknown, expectedProvider?: AgentProvider): ConversationRef | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const provider = isAgentProvider(record.provider)
    ? record.provider
    : expectedProvider ?? null
  if (!provider || (expectedProvider && provider !== expectedProvider)) return null
  const sessionId = typeof record.sessionId === 'string'
    ? record.sessionId.trim()
    : typeof record.session_id === 'string'
      ? record.session_id.trim()
      : ''
  if (!sessionId) return null

  // Missing cwd belongs to a pre-ConversationRef state shape. Preserve it as
  // null so callers can fail closed instead of resuming it in today's cwd.
  if (record.cwd === undefined || record.cwd === null) return { provider, sessionId, cwd: null }
  if (typeof record.cwd !== 'string' || !isAbsolute(record.cwd)) return null
  return { provider, sessionId, cwd: record.cwd }
}

function validateSessionResumeWrite(ref: ConversationRef): ConversationRef {
  const sessionId = ref.sessionId.trim()
  if (!sessionId) throw new Error('cannot bind an empty conversation session id')
  if (!isAgentProvider(ref.provider)) {
    throw new Error(`cannot bind an unknown conversation provider: ${String(ref.provider)}`)
  }
  if (typeof ref.cwd !== 'string' || !isAbsolute(ref.cwd)) {
    throw new Error(`cannot bind a conversation without an absolute cwd: ${String(ref.cwd)}`)
  }
  return { provider: ref.provider, sessionId, cwd: ref.cwd }
}

function sessionResumeRefFromArgs(
  sessionIdOrRef: string | ConversationRef,
  provider?: AgentProvider,
  cwd?: string,
): ConversationRef {
  if (typeof sessionIdOrRef !== 'string') return validateSessionResumeWrite(sessionIdOrRef)
  if (!provider) throw new Error('cannot bind a conversation without a provider')
  return validateSessionResumeWrite({ provider, sessionId: sessionIdOrRef, cwd: cwd ?? null })
}

export function loadSessionResumeMap(): void {
  try {
    const obj = JSON.parse(readFileSync(SESSION_RESUME_MAP_FILE, 'utf8'))
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('resume map must contain an object')
    }
    lastSessionRefByName.clear()
    for (const [name, value] of Object.entries(obj)) {
      if (typeof value === 'string' && value.trim()) {
        setSessionResumeInMemory(name, { provider: 'codex', sessionId: value.trim(), cwd: null })
        continue
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const record = value as Record<string, unknown>
      const singleRef = parsePersistedResumeRef(record)
      if (singleRef) {
        setSessionResumeInMemory(name, singleRef)
        continue
      }
      for (const p of AGENT_PROVIDERS) {
        const persisted = record[p]
        if (typeof persisted === 'string' && persisted.trim()) {
          setSessionResumeInMemory(name, { provider: p, sessionId: persisted.trim(), cwd: null })
          continue
        }
        const ref = parsePersistedResumeRef(persisted, p)
        if (ref) setSessionResumeInMemory(name, ref)
      }
    }
  } catch (e: any) {
    if (e?.code === 'ENOENT') return
    logError('feishu resume bindings load failed', e)
    keepUnreadableState(SESSION_RESUME_MAP_FILE, e, '各群上次对话的位置')
  }
}

function saveSessionResumeMapChecked(): void {
  const obj: Record<string, Partial<Record<AgentProvider, ConversationRef>>> = {}
  for (const [sessionName, refs] of lastSessionRefByName) {
    const persisted: Partial<Record<AgentProvider, ConversationRef>> = {}
    for (const provider of AGENT_PROVIDERS) {
      const ref = refs[provider]
      if (ref) persisted[provider] = { ...ref }
    }
    obj[sessionName] = persisted
  }
  writeJsonStateAtomic(SESSION_RESUME_MAP_FILE, obj)
}

export function bindSessionResumeChecked(sessionName: string, ref: ConversationRef): void
export function bindSessionResumeChecked(
  sessionName: string,
  sessionId: string,
  provider: AgentProvider,
  cwd: string,
): void
export function bindSessionResumeChecked(
  sessionName: string,
  sessionIdOrRef: string | ConversationRef,
  provider?: AgentProvider,
  cwd?: string,
): void {
  const ref = sessionResumeRefFromArgs(sessionIdOrRef, provider, cwd)
  const previous = lastSessionRefByName.get(sessionName)
  const previousCopy = previous ? { ...previous } : undefined
  const previousRef = previous?.[ref.provider]
  if (previousRef?.sessionId === ref.sessionId && previousRef.cwd === ref.cwd) return
  setSessionResumeInMemory(sessionName, ref)
  try { saveSessionResumeMapChecked() } catch (error) {
    if (previousCopy) lastSessionRefByName.set(sessionName, previousCopy)
    else lastSessionRefByName.delete(sessionName)
    throw error
  }
}

export function getSessionResumeRef(
  sessionName: string,
  provider: AgentProvider = 'codex',
): ConversationRef | null {
  const ref = lastSessionRefByName.get(sessionName)?.[provider]
  return ref ? { ...ref } : null
}

/** Session names whose saved resume binding for `provider` is this native conversation. */
export function sessionNamesBoundToConversation(provider: AgentProvider, sessionId: string): string[] {
  const names: string[] = []
  for (const [sessionName, refs] of lastSessionRefByName) {
    if (refs[provider]?.sessionId === sessionId) names.push(sessionName)
  }
  return names
}

/** Remove one provider's resume id, or every provider id when omitted. */
export function clearSessionResumeChecked(sessionName: string, provider?: AgentProvider): void {
  const previous = lastSessionRefByName.get(sessionName)
  if (!previous || (provider && previous[provider] === undefined)) return
  const previousCopy = { ...previous }
  if (!provider) lastSessionRefByName.delete(sessionName)
  else {
    const next = { ...previous }
    delete next[provider]
    if (!AGENT_PROVIDERS.some(p => next[p])) lastSessionRefByName.delete(sessionName)
    else lastSessionRefByName.set(sessionName, next)
  }
  try { saveSessionResumeMapChecked() } catch (error) {
    lastSessionRefByName.set(sessionName, previousCopy)
    throw error
  }
}

// ── Session turns map (fk/bk checkpoints) ──────────────────────────
// V4 persists `sessionName → { base, anchors, pendingLaunch? }`. base describes
// the exact backend-native history immediately before the first retained
// anchor. pendingLaunch keeps a Claude fork durable until its first input
// materializes a new session id. null base is legacy/unknown and must never be
// interpreted as a fresh conversation.
export interface TurnWrite {
  tool: string
  path: string
  body: string
}

export interface TurnAnchor {
  /** Provider-native completed-turn checkpoint, including its source conversation. */
  checkpoint: ConversationCheckpoint
  /** 本 turn 用户输入预览(首条文本,截断) */
  preview: string
  /** 时间戳 ms */
  ts: number
  /** 本 turn 的 Write 类工具记录(Write/Edit/NotebookEdit/MultiEdit),bk 回滚说明用 */
  writes: TurnWrite[]
}

interface SessionTurnsState {
  base: ConversationBranchBase
  anchors: TurnAnchor[]
  pendingLaunch?: PendingConversationLaunch
}

const turnsBySession = new Map<string, SessionTurnsState>()
const TURN_ANCHOR_MAX = 200

function parseConversationRef(value: unknown): ConversationRef | null {
  if (!value || typeof value !== 'object') return null
  const ref = value as Record<string, unknown>
  if (!isAgentProvider(ref.provider)) return null
  const sessionId = typeof ref.sessionId === 'string' ? ref.sessionId.trim() : ''
  if (!sessionId) return null
  let cwd: string | null
  if (ref.cwd === undefined || ref.cwd === null) cwd = null
  else if (typeof ref.cwd === 'string' && ref.cwd.trim()) cwd = ref.cwd
  else return null
  return { provider: ref.provider, sessionId, cwd }
}

function parseCheckpoint(value: unknown): ConversationCheckpoint | null {
  if (!value || typeof value !== 'object') return null
  const checkpoint = value as Record<string, unknown>
  const source = checkpoint.source
  if (!source || typeof source !== 'object') return null
  const parsedSource = parseConversationRef(source)
  const id = typeof checkpoint.id === 'string' ? checkpoint.id.trim() : ''
  if (!id || !parsedSource) return null

  if (checkpoint.provider === 'dsh' && checkpoint.kind === 'event' && parsedSource.provider === 'dsh'
    && /^\d+$/.test(id) && Number.isSafeInteger(Number(id))) {
    return { provider: 'dsh', kind: 'event', id, source: { ...parsedSource, provider: 'dsh' } }
  }
  if (
    checkpoint.provider === 'claude'
    && checkpoint.kind === 'assistant-message'
    && parsedSource.provider === 'claude'
  ) {
    return {
      provider: 'claude',
      kind: 'assistant-message',
      id,
      source: { ...parsedSource, provider: 'claude' },
    }
  }
  if (
    checkpoint.provider === 'codex'
    && checkpoint.kind === 'turn'
    && parsedSource.provider === 'codex'
  ) {
    return {
      provider: 'codex',
      kind: 'turn',
      id,
      source: { ...parsedSource, provider: 'codex' },
    }
  }
  return null
}

function parseConversationLaunch(value: unknown): ConversationLaunch | null {
  if (!value || typeof value !== 'object') return null
  const launch = value as Record<string, unknown>
  if (launch.kind === 'fresh') return { kind: 'fresh' }
  if (launch.kind !== 'resume' && launch.kind !== 'fork') return null
  const source = parseConversationRef(launch.source)
  if (!source) return null
  const parsed: ConversationLaunch | null = launch.kind === 'resume'
    ? { kind: 'resume', source }
    : (() => {
        if (!Object.prototype.hasOwnProperty.call(launch, 'through')) return { kind: 'fork', source }
        const through = parseCheckpoint(launch.through)
        return through ? { kind: 'fork', source, through } : null
      })()
  if (!parsed) return null
  try {
    validateConversationLaunch(parsed, source.provider)
  } catch {
    return null
  }
  return parsed
}

function parseTurnWrites(value: unknown): TurnWrite[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((w: any) => w && typeof w.path === 'string')
    .map((w: any) => ({
      tool: String(w.tool ?? 'Write'),
      path: String(w.path),
      body: String(w.body ?? ''),
    }))
    .filter((w: TurnWrite) => w.path !== '' || w.body !== '')
}

function parseTurnAnchor(value: unknown, legacyProvider: 'claude' | null): TurnAnchor | null {
  if (!value || typeof value !== 'object') return null
  const anchor = value as Record<string, unknown>
  if (typeof anchor.ts !== 'number' || !Number.isFinite(anchor.ts)) return null

  const hasCheckpoint = Object.prototype.hasOwnProperty.call(anchor, 'checkpoint')
  let checkpoint = parseCheckpoint(anchor.checkpoint)
  if (hasCheckpoint && !checkpoint) return null
  if (!checkpoint) {
    // V1 did not persist provider. Older builds also wrote Codex agentMessage
    // item ids into this shape, so only migrate when the provider-aware resume
    // map proves that this whole anchor chain belongs to Claude.
    if (legacyProvider !== 'claude') return null
    const uuid = typeof anchor.uuid === 'string' ? anchor.uuid.trim() : ''
    const sid = typeof anchor.sid === 'string' ? anchor.sid.trim() : ''
    if (!uuid || !sid) return null
    checkpoint = {
      provider: 'claude',
      kind: 'assistant-message',
      id: uuid,
      source: { provider: 'claude', sessionId: sid, cwd: null },
    }
  }

  return {
    checkpoint,
    preview: String(anchor.preview ?? ''),
    ts: anchor.ts,
    writes: parseTurnWrites(anchor.writes),
  }
}

function parsePendingConversationLaunch(value: unknown): PendingConversationLaunch | null {
  if (!value || typeof value !== 'object') return null
  const pending = value as Record<string, unknown>
  const launch = parseConversationLaunch(pending.launch)
  if (
    launch?.kind !== 'fork'
    || launch.source.provider !== 'claude'
    || launch.source.cwd === null
  ) return null
  const previousRaw = pending.previousSessionId
  const previousSessionId = previousRaw === null
    ? null
    : typeof previousRaw === 'string' && previousRaw.trim()
      ? previousRaw.trim()
      : undefined
  if (previousSessionId === undefined) return null
  return { launch: { ...launch, source: { ...launch.source, provider: 'claude' } }, previousSessionId }
}

function clonePendingConversationLaunch(pending: PendingConversationLaunch): PendingConversationLaunch {
  const through = pending.launch.through
  if (
    pending.launch.source.provider !== 'claude'
    || (
      through
      && (
        through.provider !== 'claude'
        || through.kind !== 'assistant-message'
        || through.source.provider !== 'claude'
      )
    )
  ) {
    throw new Error('pending conversation launch is not a Claude fork')
  }
  return {
    launch: {
      kind: 'fork',
      source: { ...pending.launch.source, provider: 'claude' },
      ...(through
        ? {
            through: {
              ...through,
              provider: 'claude',
              kind: 'assistant-message',
              source: { ...through.source, provider: 'claude' },
            },
          }
        : {}),
    },
    previousSessionId: pending.previousSessionId,
  }
}

export function loadSessionTurnsMap(): void {
  try {
    const obj = JSON.parse(readFileSync(SESSION_TURNS_MAP_FILE, 'utf8'))
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('turns map must contain an object')
    }
    turnsBySession.clear()
    let rejected = 0
    let scrubbed = false
    for (const [name, value] of Object.entries(obj)) {
      let arr: unknown[]
      let base: ConversationBranchBase
      let pendingLaunch: PendingConversationLaunch | null = null
      if (Array.isArray(value)) {
        // V1/V2 stored only the anchor array, so its preceding branch baseline
        // is unknowable even when every individual checkpoint is usable.
        arr = value
        base = null
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        const state = value as Record<string, unknown>
        if (!Array.isArray(state.anchors) || !Object.prototype.hasOwnProperty.call(state, 'base')) {
          rejected++
          continue
        }
        arr = state.anchors
        if (state.base === null) base = null
        else {
          const parsedBase = parseConversationLaunch(state.base)
          if (!parsedBase) {
            rejected++
            continue
          }
          base = parsedBase
        }
        if (Object.prototype.hasOwnProperty.call(state, 'pendingLaunch')) {
          const parsedPending = parsePendingConversationLaunch(state.pendingLaunch)
          if (!parsedPending) {
            rejected++
            continue
          }
          pendingLaunch = parsedPending
        }
      } else {
        rejected++
        continue
      }
      const resumes = lastSessionRefByName.get(name)
      // A V1 chain can contain ancestor Claude session ids, so equality with
      // the current resume id proves nothing. Only an unambiguous Claude-only
      // resume binding lets us interpret its provider-less UUID checkpoints.
      const legacyProvider: 'claude' | null = resumes?.claude !== undefined && resumes.codex === undefined
        ? 'claude'
        : null
      const clean: TurnAnchor[] = []
      for (const value of arr) {
        const anchor = parseTurnAnchor(value, legacyProvider)
        if (anchor) {
          const redacted = redactPersonIdentifiers(anchor.preview)
          if (redacted !== anchor.preview) { anchor.preview = redacted; scrubbed = true }
          clean.push(anchor)
        } else rejected++
      }
      if (clean.length || base !== null || pendingLaunch) {
        turnsBySession.set(name, {
          base,
          anchors: clean,
          ...(pendingLaunch ? { pendingLaunch } : {}),
        })
      }
    }
    if (rejected > 0) log('feishu malformed turn anchors rejected')
    if (scrubbed) saveSessionTurnsMapChecked()
  } catch (e: any) {
    // ENOENT(首次启动无文件)静默;其他(JSON 损坏等)要暴露,符合 no-fallbacks。
    if (e?.code === 'ENOENT') return
    logError('feishu turn anchors load failed', e)
    keepUnreadableState(SESSION_TURNS_MAP_FILE, e, ' fk、bk 用的历史轮次')
  }
}

function saveSessionTurnsMapChecked(): void {
  const obj: Record<string, SessionTurnsState> = {}
  for (const [k, v] of turnsBySession) obj[k] = v
  writeJsonStateAtomic(SESSION_TURNS_MAP_FILE, obj)
}

export function appendTurnAnchorChecked(sessionName: string, anchor: TurnAnchor): void {
  const current = turnsBySession.get(sessionName)
  const anchors = [...(current?.anchors ?? []), anchor]
  let base = current?.base ?? null
  if (anchors.length > TURN_ANCHOR_MAX) {
    const discarded = anchors.splice(0, anchors.length - TURN_ANCHOR_MAX)
    const checkpoint = discarded[discarded.length - 1]!.checkpoint
    base = { kind: 'fork', source: checkpoint.source, through: checkpoint }
  }
  turnsBySession.set(sessionName, {
    base,
    anchors,
    ...(current?.pendingLaunch ? { pendingLaunch: current.pendingLaunch } : {}),
  })
  try { saveSessionTurnsMapChecked() } catch (error) {
    if (current) turnsBySession.set(sessionName, current)
    else turnsBySession.delete(sessionName)
    throw error
  }
}

export function getTurnAnchors(sessionName: string): TurnAnchor[] {
  return turnsBySession.get(sessionName)?.anchors ?? []
}

export function getSessionBranchBase(sessionName: string): ConversationBranchBase {
  return turnsBySession.get(sessionName)?.base ?? null
}

export function getPendingConversationLaunch(sessionName: string): PendingConversationLaunch | null {
  const pending = turnsBySession.get(sessionName)?.pendingLaunch
  return pending ? clonePendingConversationLaunch(pending) : null
}

export function setPendingConversationLaunchChecked(
  sessionName: string,
  pendingLaunch: PendingConversationLaunch | null,
): void {
  if (pendingLaunch) {
    if (pendingLaunch.launch.source.cwd === null) {
      throw new Error('pending conversation launch source cwd is missing')
    }
    validateConversationLaunch(
      pendingLaunch.launch,
      'claude',
      pendingLaunch.launch.source.cwd,
    )
  }
  const previous = turnsBySession.get(sessionName)
  const base = previous?.base ?? null
  const anchors = previous?.anchors.slice() ?? []
  if (!pendingLaunch && anchors.length === 0 && base === null) turnsBySession.delete(sessionName)
  else {
    turnsBySession.set(sessionName, {
      base,
      anchors,
      ...(pendingLaunch ? { pendingLaunch: clonePendingConversationLaunch(pendingLaunch) } : {}),
    })
  }
  try { saveSessionTurnsMapChecked() } catch (error) {
    if (previous) turnsBySession.set(sessionName, previous)
    else turnsBySession.delete(sessionName)
    throw error
  }
}

/** Atomically replace a branch's baseline and anchors with one checked state write. */
export function replaceTurnAnchors(
  sessionName: string,
  anchors: TurnAnchor[],
  base: ConversationBranchBase,
  pendingLaunch?: PendingConversationLaunch | null,
): void {
  const previous = turnsBySession.get(sessionName)
  const nextPendingRaw = pendingLaunch === undefined ? previous?.pendingLaunch : pendingLaunch ?? undefined
  const nextPending = nextPendingRaw ? clonePendingConversationLaunch(nextPendingRaw) : undefined
  if (anchors.length === 0 && base === null && !nextPending) turnsBySession.delete(sessionName)
  else {
    turnsBySession.set(sessionName, {
      base,
      anchors: anchors.slice(),
      ...(nextPending ? { pendingLaunch: nextPending } : {}),
    })
  }
  try {
    saveSessionTurnsMapChecked()
  } catch (error) {
    if (previous) turnsBySession.set(sessionName, previous)
    else turnsBySession.delete(sessionName)
    throw error
  }
}

export { SESSION_NAME_MAX, mainSessionName, normalizeTempRole, stripTempSuffix, tempProjectName, tempRoleChatName }

// ── 临时群名(*后缀,同目录多会话) ───────────────────────────────────
// 与 worktree 的 [slug](独立目录 + git 分支)区分:*后缀 = 同一项目目录、新群、
// 新会话。默认用 *MMDD-HHMM；`btw 备注` 用 *备注 代替时间。workDir 解析靠
// tempProjectName 剥后缀回原目录。

/** 拼临时群名:projectName*MMDD-HHMM 或 projectName*备注。重名则加 -2、-3… 去重。 */
export function tempChatName(projectName: string, additionallyUsed: Iterable<string> = [], role = ''): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  const suffix = normalizeTempRole(role) || stamp
  const base = `${projectName}*${suffix}`
  const used = new Set<string>([...chatNameCache.values(), ...turnsBySession.keys(), ...additionallyUsed])
  let name = base
  for (let seq = 2; used.has(name); seq++) name = `${base}-${seq}`
  return name
}

// ── Session model map ────────────────────────────────────────────────
// `sessionName → selected provider+model+effort`. This is a Lodestar
// preference, not a global CLI config edit: each Feishu group can choose
// independently and the selection is reapplied on thread start/resume.
// Loader accepts the older string value shape for compatibility; saver
// writes the provider-aware structured shape.
export interface SessionModelSelection {
  provider: AgentProvider
  /** token source 路径保存用户选中的真实 model slug；旧 Codex 记录可为 null。 */
  model: string | null
  effort: AgentReasoningEffort | null
  /** token source id(账号);新字段,旧数据无(构造时从 provider/model 推导)。 */
  tokenSourceId?: string | null
}

const selectedModelByName = new Map<string, SessionModelSelection>()

export function loadSessionModelMap(): void {
  try {
    const obj = JSON.parse(readFileSync(SESSION_MODEL_MAP_FILE, 'utf8'))
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('model map must contain an object')
    for (const [name, selection] of Object.entries(obj)) {
      if (typeof selection === 'string' && selection.trim()) {
        selectedModelByName.set(name, {
          provider: providerFromModel(selection),
          model: selection,
          effort: null,
        })
        continue
      }
      if (!selection || typeof selection !== 'object') continue
      const model = (selection as { model?: unknown }).model
      const providerRaw = (selection as { provider?: unknown }).provider
      const provider: AgentProvider = isAgentProvider(providerRaw)
        ? providerRaw
        : (typeof model === 'string' && model.trim() ? providerFromModel(model) : 'claude')
      const modelStr = typeof model === 'string' && model.trim() ? model : null
      // 兼容旧 Codex 空 model；Claude 必须有具体 model，否则丢弃。
      if (provider === 'claude' && !modelStr) continue
      const effort = (selection as { effort?: unknown }).effort
      const tokenSourceIdRaw = (selection as { tokenSourceId?: unknown }).tokenSourceId
      const tokenSourceId = typeof tokenSourceIdRaw === 'string' && tokenSourceIdRaw.trim()
        ? tokenSourceIdRaw.trim()
        : null
      const normalizedEffort = provider === 'dsh'
        ? isDshReasoningEffort(effort) ? effort : null
        : provider === 'agy'
        ? isAgyReasoningEffort(effort) ? effort : null
        : provider === 'claude'
        ? isClaudeReasoningEffort(effort) ? effort : null
        : isCodexReasoningEffort(effort) ? effort : null
      selectedModelByName.set(name, {
        provider,
        model: modelStr,
        effort: normalizedEffort,
        ...(tokenSourceId ? { tokenSourceId } : {}),
      })
    }
  } catch (e: any) {
    if (e?.code === 'ENOENT') return
    logError('feishu model bindings load failed', e)
    keepUnreadableState(SESSION_MODEL_MAP_FILE, e, '各群选用的模型和账号')
  }
}

function saveSessionModelMap(): void {
  try { saveSessionModelMapChecked() }
  catch (e) { logError('feishu model bindings save failed', e) }
}

function saveSessionModelMapChecked(): void {
  const obj: Record<string, SessionModelSelection> = {}
  for (const [k, v] of selectedModelByName) obj[k] = v
  writeJsonStateAtomic(SESSION_MODEL_MAP_FILE, obj)
}

export function bindSessionModel(
  sessionName: string,
  provider: AgentProvider,
  model: string | null,
  effort: AgentReasoningEffort | null,
  tokenSourceId?: string | null,
): void {
  const prev = selectedModelByName.get(sessionName)
  if (prev?.provider === provider && prev.model === model && prev.effort === effort && (prev.tokenSourceId ?? null) === (tokenSourceId ?? null)) return
  selectedModelByName.set(sessionName, { provider, model, effort, ...(tokenSourceId ? { tokenSourceId } : {}) })
  saveSessionModelMap()
}

export function bindSessionModelChecked(
  sessionName: string,
  provider: AgentProvider,
  model: string | null,
  effort: AgentReasoningEffort | null,
  tokenSourceId?: string | null,
): void {
  const previous = selectedModelByName.get(sessionName)
  const next = { provider, model, effort, ...(tokenSourceId ? { tokenSourceId } : {}) }
  if (
    previous?.provider === provider && previous.model === model
    && previous.effort === effort && (previous.tokenSourceId ?? null) === (tokenSourceId ?? null)
  ) return
  selectedModelByName.set(sessionName, next)
  try { saveSessionModelMapChecked() } catch (error) {
    if (previous) selectedModelByName.set(sessionName, previous)
    else selectedModelByName.delete(sessionName)
    throw error
  }
}

export function getSessionModelSelection(sessionName: string): SessionModelSelection | null {
  // 临时群先查 direct routing snapshot（创建事务会写，bye 后清理）；旧临时群
  // 没有 direct 记录时才转发主群名，保持升级兼容。
  const direct = selectedModelByName.get(sessionName)
  if (direct) return direct
  const parent = tempProjectName(sessionName)
  return parent ? (selectedModelByName.get(parent) ?? null) : null
}

/** Sessions whose saved selection is `model` on token source `tokenSourceId`, loaded or not
 * (`claude:` prefix and `[1m]` suffix ignored, as in Session.currentModelLabel). */
export function sessionNamesSelectingModel(tokenSourceId: string, model: string): string[] {
  const bare = (value: string) => value.replace(/^claude:/i, '').replace(/\[1m\]$/i, '')
  return [...selectedModelByName].filter(([, selection]) => selection.tokenSourceId === tokenSourceId
    && selection.model !== null && bare(selection.model) === bare(model)).map(([name]) => name)
}

/**
 * Remove conversation-scoped state after a session has been permanently
 * deleted. Callers must not use this for ordinary provider switches/restarts.
 */
export function clearSessionConversationState(sessionName: string, chatIdHint?: string): void {
  const previousChat = preferredChatForSession.get(sessionName)
  const activityChatId = previousChat ?? chatIdHint
  const previousResume = lastSessionRefByName.get(sessionName)
  const previousModel = selectedModelByName.get(sessionName)
  const previousTurns = turnsBySession.get(sessionName)
  const previousLeases = [...tempSessionLeaseByChat.entries()]
    .filter(([, lease]) => lease.sessionName === sessionName)

  preferredChatForSession.delete(sessionName)
  lastSessionRefByName.delete(sessionName)
  selectedModelByName.delete(sessionName)
  turnsBySession.delete(sessionName)
  for (const [chatId] of previousLeases) tempSessionLeaseByChat.delete(chatId)

  try {
    // The activity store is a separate file; drop the chat timestamp before
    // the map writes so a permanently deleted conversation leaves no residue.
    if (activityChatId) sessionActivity.forget(activityChatId)
    setAutoBtw(sessionName, false)
    saveSessionChatMapChecked()
    saveSessionResumeMapChecked()
    saveSessionModelMapChecked()
    saveSessionTurnsMapChecked()
    saveTempSessionLeases()
  } catch (error) {
    if (previousChat) preferredChatForSession.set(sessionName, previousChat)
    if (previousResume) lastSessionRefByName.set(sessionName, previousResume)
    if (previousModel) selectedModelByName.set(sessionName, previousModel)
    if (previousTurns) turnsBySession.set(sessionName, previousTurns)
    for (const [chatId, lease] of previousLeases) tempSessionLeaseByChat.set(chatId, lease)
    const failures: unknown[] = [error]
    for (const save of [
      saveSessionChatMapChecked,
      saveSessionResumeMapChecked,
      saveSessionModelMapChecked,
      saveSessionTurnsMapChecked,
      saveTempSessionLeases,
    ]) {
      try { save() } catch (restoreError) { failures.push(restoreError) }
    }
    throw failures.length === 1
      ? failures[0]
      : new AggregateError(failures, `failed to clear and restore conversation state for ${sessionName}`)
  }
}

/**
 * 群已不存在（解散，或外部群里机器人已退群）时只清这个 chat 自己的状态：活跃时间、该 chat_id 的临时会话
 * 租约，以及群名与群类型缓存（群名缓存不清的话 `chatIdForSession` 会按群名兜底解析到已解散的群）。
 * 绑定、resume、模型与 turns 按群名保存，可能属于同名的另一个群：只有群名绑定确实指向本群时，
 * 调用方才另用 `clearSessionConversationState` 清理（见 `chat-disband.ts`）。
 */
export function forgetChatState(chatId: string): void {
  if (!chatId) return
  chatNameCache.delete(chatId)
  externalChatCache.delete(chatId)
  const lease = tempSessionLeaseByChat.get(chatId)
  if (lease) {
    tempSessionLeaseByChat.delete(chatId)
    try { saveTempSessionLeases() } catch (error) {
      tempSessionLeaseByChat.set(chatId, lease)
      throw error
    }
  }
  sessionActivity.forget(chatId)
}

// ── Alive-on-shutdown marker ──────────────────────────────────────────
// Persists the list of session names that were still running when the
// daemon went down. Next boot reads the file and auto-spawns
// (via session.restart(true)) only those — sessions that were already
// `stop`ped before shutdown are deliberately NOT in this list, so they
// stay stopped after restart.

export function writeAliveMarker(sessionNames: string[]): void {
  writeJsonStateAtomic(ALIVE_MARKER_FILE, sessionNames)
}

/** Read without unlinking. The daemon keeps this marker current while
 * running, so a rapid second restart cannot lose the revive list after
 * the first boot consumes it but exits before a clean shutdown. */
export function readAliveMarker(): string[] {
  let raw: string
  try { raw = readFileSync(ALIVE_MARKER_FILE, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const data: unknown = JSON.parse(raw)
  if (!Array.isArray(data) || data.some(name => typeof name !== 'string' || !name.trim())) {
    throw new Error('invalid alive session marker: expected non-empty session names')
  }
  return data
}

export function chatIdForSession(sessionName: string): string | null {
  const preferred = preferredChatForSession.get(sessionName)
  if (preferred) {
    return preferred
  }
  const matches: string[] = []
  for (const [id, name] of chatNameCache) if (name === sessionName) matches.push(id)
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) {
    log('feishu chat binding ambiguous')
  }
  return null
}

/** 只看已保存的项目群绑定（`bindSessionToChat`），不按缓存群名猜测、不写日志。
 * 单聊面板据此锚定群主：改名后留下的同名群不能冒认原项目。 */
export function boundChatIdForSession(sessionName: string): string | null {
  return preferredChatForSession.get(sessionName) ?? null
}

/** Resolve the main group's chat id while keeping the current chat as a safe
 * fallback for a main session whose binding has not been persisted yet. */
export function mainChatIdForSession(sessionName: string, fallbackChatId?: string): string | null {
  const mainName = mainSessionName(sessionName)
  return chatIdForSession(mainName) ?? (mainName === sessionName ? fallbackChatId ?? null : null)
}

export async function refreshChatList(): Promise<void> {
  try {
    let pageToken: string | undefined
    do {
      const res = await client.im.chat.list({
        params: { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
      })
      if (res.code && res.code !== 0) throw sdkApiError('feishu chat.list', res)
      for (const chat of res.data?.items ?? []) {
        if (chat.chat_id && chat.name) chatNameCache.set(chat.chat_id, chat.name)
      }
      pageToken = res.data?.page_token
    } while (pageToken)
  } catch (e) { logError('feishu chat list refresh failed', e) }
}

export async function listNormalChatIdsByName(): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  let pageToken: string | undefined
  do {
    const res = await client.im.chat.list({
      params: { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
    })
    if (res.code && res.code !== 0) throw sdkApiError('feishu chat.list', res)
    for (const chat of res.data?.items ?? []) {
      if (!chat.chat_id || !chat.name) continue
      if (chat.chat_status && chat.chat_status !== 'normal') continue
      chatNameCache.set(chat.chat_id, chat.name)
      const ids = out.get(chat.name) ?? []
      ids.push(chat.chat_id)
      out.set(chat.name, ids)
    }
    pageToken = res.data?.page_token
  } while (pageToken)
  return out
}

export async function findNormalChatIdByName(sessionName: string): Promise<string | null> {
  const cachedPreferred = preferredChatForSession.get(sessionName)
  if (cachedPreferred && chatNameCache.get(cachedPreferred) === sessionName) {
    const status = await fetchChatStatus(cachedPreferred)
    if (status.name === sessionName && isNormalChatStatus(status.status)) return cachedPreferred
    chatNameCache.delete(cachedPreferred)
    unbindSessionChat(sessionName)
  }
  const byName = await listNormalChatIdsByName()
  const matches = byName.get(sessionName) ?? []
  if (matches.length === 0) return null
  const preferred = preferredChatForSession.get(sessionName)
  if (preferred && matches.includes(preferred)) return preferred
  if (matches.length === 1) return matches[0]
  throw new Error(`multiple Feishu groups named "${sessionName}": ${matches.join(', ')}`)
}

// ── External contacts ──────────────────────────────────────────────────
// 外部联系人（其他租户的用户）发起的临时群是外部群：机器人不能当群主，
// 群主须是本企业的真人。白话提示只在外部联系人流程里追加；
// 临时群建群/拉人的报错一律去掉飞书回显的成员 ID，这些文本会留在群里。

/** 按拒绝码和飞书拒绝原文（可能列出成员 ID）挑一句白话提示；没有对应提示时返回 undefined。 */
type TempChatHint = (code: string, rejection: string) => string | undefined

const EXTERNAL_CONTACT_UNAVAILABLE_HINT = '外部联系人须先点开机器人发起单聊并确认，应用也须在「对外共享」中开启「允许外部用户与机器人单聊」；完成后重试。'
const TEMP_OWNER_UNAVAILABLE_HINT = '群主不在应用的可用范围内：请在开发者后台的「可用范围」里加入群主后重试。'
const MEMBERS_UNAVAILABLE_HINT = '机器人看不到请求里的成员：外部联系人须先点开机器人发起单聊并确认（应用须在「对外共享」中开启「允许外部用户与机器人单聊」），群主须在应用的「可用范围」内；完成后重试。'
const EXTERNAL_JOIN_INTERNAL_GROUP_HINT = '外部联系人不能加入内部群；请换一个备注新建临时群。'
const EXTERNAL_JOIN_INTERNAL_WT_HINT = '外部联系人不能加入内部群：这个 WT 群建成时是内部群，群类型之后不能再改；需要的话请本企业成员解散后重新 wt。'
const EXTERNAL_GROUP_UNAVAILABLE_HINT = '机器人没有外部群权限：应用须在「对外共享」中允许机器人被添加到外部群（企业管理员也可能已关闭该功能）；完成后重试。'

/**
 * 外部联系人流程的拒绝提示。232043 按飞书列出的不可见成员区分：只列发起人时提示先单聊确认，
 * 只列群主时提示把群主加入可用范围，其余情况两条都给。加入既有群遇 232028（内部群）给 `joinHint`，
 * 新建时为 null。成员 ID 只在这里比较，不保留、不展示。
 */
function externalRequesterHint(requesterOpenId: string, ownerOpenId: string | undefined, joinHint: string | null): TempChatHint {
  return (code, rejection) => {
    if (code === '232043') {
      const requesterListed = requesterOpenId !== '' && rejection.includes(requesterOpenId)
      const ownerListed = ownerOpenId !== undefined && ownerOpenId !== '' && rejection.includes(ownerOpenId)
      if (requesterListed && !ownerListed) return EXTERNAL_CONTACT_UNAVAILABLE_HINT
      if (ownerListed && !requesterListed) return TEMP_OWNER_UNAVAILABLE_HINT
      return MEMBERS_UNAVAILABLE_HINT
    }
    return joinHint !== null && code === '232028' ? joinHint : undefined
  }
}

/** 外部群请求（指定了群主，或发起人是外部联系人）的拒绝提示：232033 说明机器人没有外部群权限，
 * 其余按外部联系人的规则；本企业成员发起时不给外部联系人的提示。 */
function externalGroupHint(
  requesterOpenId: string,
  ownerOpenId: string | undefined,
  joinHint: string | null,
  externalRequester: boolean,
): TempChatHint | undefined {
  if (!externalRequester && ownerOpenId === undefined) return undefined
  const requester = externalRequester ? externalRequesterHint(requesterOpenId, ownerOpenId, joinHint) : undefined
  return (code, rejection) => code === '232033' ? EXTERNAL_GROUP_UNAVAILABLE_HINT : requester?.(code, rejection)
}

/** 临时群请求失败：去掉成员 ID，需要时在原诊断（code/原因/log_id）之后追加白话提示。
 * 原错误不挂到新错误上，避免带请求体的 SDK 错误对象继续传递成员 ID。 */
async function withTempChatErrors<T>(hint: TempChatHint | undefined, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const details = feishuErrorDetails(error)
    const original = error instanceof Error ? error.message : formatFeishuError(error)
    // 拒绝原文可能列出成员 ID：只用来挑提示，展示前去掉。
    const extra = hint?.(String(details.code ?? ''), `${original}\n${details.message}`)
    const message = redactMemberIds(original)
    if (!extra && message === original) throw error
    throw new FeishuRequestError(
      extra ? `${message}；${extra}` : message,
      details.status, details.code, details.retryAfter, details.logId, redactMemberIds(details.message),
    )
  }
}

/** 建群请求体。不指定群主时与原请求逐字段一致（机器人当群主的内部群）。指定群主只用于外部群
 * （机器人不能当外部群群主）：群主也要在成员列表里，并显式要求外部群——本企业成员在外部群里发起时
 * 初始成员全是本企业的人，不声明就会建成内部群，之后外部成员再也进不来。 */
function chatCreateData(sessionName: string, userOpenId: string, ownerOpenId?: string) {
  if (!ownerOpenId) return { name: sessionName, user_id_list: [userOpenId], group_message_type: 'chat' as const }
  return {
    name: sessionName,
    owner_id: ownerOpenId,
    user_id_list: ownerOpenId === userOpenId ? [userOpenId] : [userOpenId, ownerOpenId],
    group_message_type: 'chat' as const,
    external: true,
  }
}

/** 发出建群请求，返回新群 ID。超时不等于没建成：飞书可能已经处理，只是应答没有回来，如实告诉用户。 */
async function requestChatCreate(sessionName: string, userOpenId: string, ownerOpenId?: string): Promise<string> {
  const res = await client.im.chat.create({
    params: { user_id_type: 'open_id', uuid: randomUUID() },
    data: chatCreateData(sessionName, userOpenId, ownerOpenId),
  }).catch((error: unknown) => {
    // The request signal and Axios both time the same limit; either may fire first.
    const { name, code } = error as { name?: unknown; code?: unknown }
    if (name !== 'TimeoutError' && code !== 'ECONNABORTED') throw error
    throw new Error('飞书没有及时回应建群请求，群可能已经建好；请先看看飞书里有没有这个群，没有再重试', { cause: error })
  })
  if (res.code && res.code !== 0) throw sdkApiError('feishu chat.create', res)
  const chatId = res.data?.chat_id
  if (!chatId) throw new Error('feishu chat.create returned no chat_id')
  return chatId
}

const TEMP_OWNER_REQUIREMENT = '外部联系人新建的群须由本企业成员当群主'
const TEMP_OWNER_REMEDY = '请把当前群转让给本企业成员后重试，或由本企业成员发起。'

/**
 * 外部联系人建临时群时的群主：取当前群（命令来源群）的群主。群主必须是机器人所在
 * 企业的真人且不是发起人本人，否则抛出面向用户的中文说明（不含成员 ID），调用方不得建群。
 */
export async function resolveTempGroupOwner(
  sourceChatId: string,
  requesterOpenId: string,
  appTenantKey: string,
): Promise<string> {
  if (!sourceChatId) throw new Error(`找不到当前群，无法确定临时群群主；${TEMP_OWNER_REMEDY}`)
  if (!appTenantKey) throw new Error('无法确认机器人所在企业，不能确定临时群群主；请稍后重试。')
  return await withTempChatErrors(undefined, async () => {
    const res = await client.im.chat.get({ path: { chat_id: sourceChatId }, params: { user_id_type: 'open_id' } })
    if (res.code && res.code !== 0) throw sdkApiError('feishu chat.get', res)
    const ownerId = res.data?.owner_id
    const ownerIdType = res.data?.owner_id_type
    // 机器人自己建的群，群主是应用而不是 ou_ 开头的用户。
    if (typeof ownerId !== 'string' || !ownerId.startsWith('ou_') || (ownerIdType && ownerIdType !== 'open_id')) {
      throw new Error(`${TEMP_OWNER_REQUIREMENT}，但当前群的群主不是用户（可能是机器人）；${TEMP_OWNER_REMEDY}`)
    }
    if (ownerId === requesterOpenId) {
      throw new Error(`${TEMP_OWNER_REQUIREMENT}，但当前群的群主就是发起人本人；${TEMP_OWNER_REMEDY}`)
    }
    const ownerTenant = await chatMemberTenantKey(sourceChatId, ownerId)
    if (ownerTenant !== appTenantKey) {
      const reason = ownerTenant === null
        ? '当前群的群主不在成员列表中，无法确认其所属企业'
        : ownerTenant === '' ? '无法确认当前群群主的所属企业' : '当前群的群主不属于机器人所在企业'
      throw new Error(`${TEMP_OWNER_REQUIREMENT}，但${reason}；${TEMP_OWNER_REMEDY}`)
    }
    return ownerId
  })
}

/** 群成员的租户：成员不在群里为 null，飞书未返回租户为空串。只比对、不保留成员列表。 */
async function chatMemberTenantKey(chatId: string, openId: string): Promise<string | null> {
  let pageToken: string | undefined
  do {
    const res = await client.im.chatMembers.get({
      path: { chat_id: chatId },
      params: { member_id_type: 'open_id', page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
    })
    if (res.code && res.code !== 0) throw sdkApiError('feishu chatMembers.get', res)
    for (const item of res.data?.items ?? []) {
      if (item.member_id === openId) return typeof item.tenant_key === 'string' ? item.tenant_key.trim() : ''
    }
    pageToken = res.data?.page_token
  } while (pageToken)
  return null
}

export async function ensureChatForSession(
  sessionName: string,
  userOpenId: string,
  ownerOpenId?: string,
  joinOnly = false,
): Promise<{ chatId: string; created: boolean; joined: boolean }> {
  if (!userOpenId) throw new Error('missing sender open_id; cannot add user to worktree group')
  const existing = await findNormalChatIdByName(sessionName)
  if (existing) {
    const joined = await ensureUserInChat(existing, userOpenId)
    bindSessionToChat(sessionName, existing)
    return { chatId: existing, created: false, joined }
  }
  // 外部联系人只有在同名群已存在时才加入（新建须由本企业成员当群主）：若预检后群被并发删除，
  // 这里只会建一个仅含外部用户的内部群——与本意相反，宁可报错让用户重试。
  if (joinOnly) throw new Error(`同名群已不存在，请重试：${sessionName}`)

  const chatId = await requestChatCreate(sessionName, userOpenId, ownerOpenId)
  chatNameCache.set(chatId, sessionName)
  bindSessionToChat(sessionName, chatId)
  return { chatId, created: true, joined: true }
}

/** Create a brand-new temporary chat; never join/reuse an existing same-name chat.
 * `ownerOpenId` is only set when the group must be external: for an external requester
 * (the source group's owner) or for a member of the bot's tenant asking from an external
 * group (the requester). The bot cannot own an external group, so that person owns it. */
export async function createTempChatForSession(
  sessionName: string,
  userOpenId: string,
  ownerOpenId?: string,
  externalRequester = ownerOpenId !== undefined,
): Promise<{ chatId: string; created: true; joined: true }> {
  if (!userOpenId) throw new Error('missing sender open_id; cannot create temporary group')
  const existing = await findNormalChatIdByName(sessionName)
  if (existing) throw new Error(`temporary group name already exists: ${sessionName}`)
  const hint = externalGroupHint(userOpenId, ownerOpenId, null, externalRequester)
  const chatId = await withTempChatErrors(hint, () => requestChatCreate(sessionName, userOpenId, ownerOpenId))
  chatNameCache.set(chatId, sessionName)
  bindSessionToChat(sessionName, chatId)
  return { chatId, created: true, joined: true }
}

const chatNameTails = new Map<string, Promise<void>>()

/**
 * Serialize ensure/create/join for one exact Feishu group name. Two members
 * sending the same `btw` note race on `im.chat.list` + `chat.create`, and
 * Feishu does not enforce unique group names, so without this they can end up
 * in two groups that every later lookup reports as ambiguous. Distinct names
 * stay concurrent.
 */
export async function withChatNameLock<T>(name: string, run: () => Promise<T>): Promise<T> {
  const previous = chatNameTails.get(name) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>(resolveGate => { release = resolveGate })
  const tail = previous.catch(() => {}).then(() => gate)
  chatNameTails.set(name, tail)
  await previous.catch(() => {})
  try {
    return await run()
  } finally {
    release()
    if (chatNameTails.get(name) === tail) chatNameTails.delete(name)
  }
}

/**
 * 临时群入口。`create` 必须新建(时间后缀 btw / fk / bk);`reuse` 复用同名群并把
 * 发起人拉进去(带备注的 btw 同名即同一个群)。`externalRequester` 表示发起人是外部联系人，
 * 拒绝码附加处理提示；`ownerOpenId` 只在新群必须是外部群时传入（外部联系人发起，或本企业成员
 * 在外部群里发起），新群由该成员当群主（加入已存在的同名群不需要群主）。报错不含成员 ID。
 */
export async function ensureTempChatForSession(
  sessionName: string,
  userOpenId: string,
  mode: 'create' | 'reuse' = 'create',
  ownerOpenId?: string,
  externalRequester = ownerOpenId !== undefined,
): Promise<{ chatId: string; created: boolean; joined: boolean }> {
  if (mode === 'create') return await createTempChatForSession(sessionName, userOpenId, ownerOpenId, externalRequester)
  if (!userOpenId) throw new Error('missing sender open_id; cannot join temporary group')
  const hint = externalGroupHint(userOpenId, ownerOpenId, EXTERNAL_JOIN_INTERNAL_GROUP_HINT, externalRequester)
  // 外部联系人预检到同名群存在才不带群主：群在加锁前被并发删除时不能改建仅含外部用户的内部群。
  const joinOnly = externalRequester && ownerOpenId === undefined
  return await withChatNameLock(sessionName, () => withTempChatErrors(
    hint,
    () => ensureChatForSession(sessionName, userOpenId, ownerOpenId, joinOnly),
  ))
}

/**
 * WT 群入口：同名群已存在就把发起人拉进去，否则新建。群类型规则与临时群相同（`ownerOpenId` 只在新群
 * 必须是外部群时传入，见 `session-group-owner.ts`）；同名串行，拒绝码附加提示，报错不含成员 ID。
 */
export async function ensureWorktreeChatForSession(
  sessionName: string,
  userOpenId: string,
  ownerOpenId?: string,
  externalRequester = false,
): Promise<{ chatId: string; created: boolean; joined: boolean }> {
  if (!userOpenId) throw new Error('missing sender open_id; cannot add user to worktree group')
  const hint = externalGroupHint(userOpenId, ownerOpenId, EXTERNAL_JOIN_INTERNAL_WT_HINT, externalRequester)
  // 外部联系人预检到同名群存在才不带群主：群在加锁前被并发删除时不能改建仅含外部用户的内部群。
  const joinOnly = externalRequester && ownerOpenId === undefined
  return await withChatNameLock(sessionName, () => withTempChatErrors(
    hint,
    () => ensureChatForSession(sessionName, userOpenId, ownerOpenId, joinOnly),
  ))
}

/** 按群名解散（wt 删除）。外部群机器人不能解散（chat.delete 返回 232033）：改为退群并返回 `left`，
 * 群留给群主手动解散。 */
export async function disbandChatForSession(sessionName: string): Promise<{ chatId: string | null; disbanded: boolean; left?: boolean }> {
  const chatId = await findNormalChatIdByName(sessionName)
  if (!chatId) {
    clearSessionConversationState(sessionName)
    return { chatId: null, disbanded: false }
  }
  if (await isExternalChat(chatId)) {
    await leaveChatAsBot(chatId)
    clearSessionConversationState(sessionName, chatId)
    return { chatId, disbanded: false, left: true }
  }
  const res = await client.im.chat.delete({ path: { chat_id: chatId } })
  if (res.code && res.code !== 0) {
    throw sdkApiError('feishu chat.delete', res)
  }
  chatNameCache.delete(chatId)
  clearSessionConversationState(sessionName, chatId)
  return { chatId, disbanded: true }
}

/** Delete one already-resolved chat only after confirming its current name.
 * An external group cannot be deleted by the bot (chat.delete returns 232033):
 * the bot leaves it instead and reports `left`, leaving the group to its owner. */
export async function disbandChatForSessionExact(
  sessionName: string,
  chatId: string,
): Promise<{ chatId: string; disbanded: boolean; left?: boolean }> {
  if (!chatId) throw new Error('cannot disband a temporary session without an exact chat_id')
  const status = await fetchChatStatus(chatId)
  if (status.name !== sessionName) {
    throw new Error(`refusing to delete chat ${chatId}: expected name "${sessionName}", got "${status.name ?? ''}"`)
  }
  if (!isNormalChatStatus(status.status)) {
    throw new Error(`refusing to delete chat ${chatId}: status=${status.status ?? 'unknown'}`)
  }
  if (status.external) {
    await leaveChatAsBot(chatId)
    return { chatId, disbanded: false, left: true }
  }
  const res = await client.im.chat.delete({ path: { chat_id: chatId } })
  if (res.code && res.code !== 0) {
    throw sdkApiError('feishu chat.delete', res)
  }
  chatNameCache.delete(chatId)
  return { chatId, disbanded: true }
}

async function ensureUserInChat(chatId: string, userOpenId: string): Promise<boolean> {
  let pageToken: string | undefined
  do {
    const res = await client.im.chatMembers.get({
      path: { chat_id: chatId },
      params: { member_id_type: 'open_id', page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
    })
    if (res.code && res.code !== 0) {
      throw sdkApiError('feishu chatMembers.get', res)
    }
    for (const item of res.data?.items ?? []) {
      if (item.member_id === userOpenId) return false
    }
    pageToken = res.data?.page_token
  } while (pageToken)

  const add = await client.im.chatMembers.create({
    path: { chat_id: chatId },
    params: { member_id_type: 'open_id' },
    data: { id_list: [userOpenId] },
  })
  if (add.code && add.code !== 0) {
    throw sdkApiError('feishu chatMembers.create', add)
  }
  // code 为 0 也不一定进了群：群开了入群审批时成员进待审批列表，ID 无效或不存在时进对应列表。
  // 这些情况如实报错，不能报“已加入”；只请求了发起人一个人，报错不需要带成员 ID。
  const listed = (ids: string[] | undefined) => (ids ?? []).includes(userOpenId)
  if (listed(add.data?.pending_approval_id_list)) {
    throw new Error('飞书已提交入群申请：该群开启了入群审批，须群主或群管理员通过后才会进群')
  }
  if (listed(add.data?.invalid_id_list) || listed(add.data?.not_existed_id_list)) {
    throw new Error('飞书未能把发起人拉进群：成员 ID 无效或不存在')
  }
  return true
}

/**
 * 群里的人类成员 open_id（不含机器人）；分页读完，失败直接抛出。
 * 临时群的「最后一个人退出就解散」以此为准。
 */
export async function chatMemberOpenIds(chatId: string): Promise<string[]> {
  if (!chatId) throw new Error('cannot list members without chat_id')
  const ids: string[] = []
  let pageToken: string | undefined
  do {
    const res = await client.im.chatMembers.get({
      path: { chat_id: chatId },
      params: { member_id_type: 'open_id', page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
    })
    if (res.code && res.code !== 0) throw sdkApiError('feishu chatMembers.get', res)
    for (const item of res.data?.items ?? []) if (item.member_id) ids.push(item.member_id)
    pageToken = res.data?.page_token
  } while (pageToken)
  return ids
}

/**
 * 把成员本人移出群聊：加入者在临时群发 bye 就是自己退出。
 * 机器人移出其他成员需要群主/管理员或 `im:chat:operate_as_owner`，权限不足时
 * 保留飞书的原始拒绝原因，由调用方提示用户手动退出。
 */
export async function leaveChatForMember(chatId: string, userOpenId: string): Promise<{ left: boolean }> {
  if (!chatId) throw new Error('cannot leave a temporary group without chat_id')
  if (!userOpenId) throw new Error('missing sender open_id; cannot leave temporary group')
  const res = await client.im.chatMembers.delete({
    path: { chat_id: chatId },
    params: { member_id_type: 'open_id' },
    data: { id_list: [userOpenId] },
  })
  if (res.code && res.code !== 0) {
    throw sdkApiError('feishu chatMembers.delete', res)
  }
  if ((res.data?.invalid_id_list ?? []).includes(userOpenId)) {
    throw new Error('飞书拒绝移出该成员：member_id 无效或不在群内')
  }
  return { left: true }
}

/**
 * 机器人自己退群。外部群里机器人不能解散群、也不能移出他人，但任何情况下都能自己退出；
 * 群本身留给群主处理。用应用自己的 app_id 移出自己。
 */
export async function leaveChatAsBot(chatId: string): Promise<{ left: true }> {
  if (!chatId) throw new Error('cannot leave a group without chat_id')
  const res = await client.im.chatMembers.delete({
    path: { chat_id: chatId },
    params: { member_id_type: 'app_id' },
    data: { id_list: [APP_ID] },
  })
  if (res.code && res.code !== 0) {
    throw sdkApiError('feishu chatMembers.delete', res)
  }
  if ((res.data?.invalid_id_list ?? []).includes(APP_ID)) {
    throw new Error('飞书拒绝机器人退群：app_id 无效或机器人不在群内')
  }
  chatNameCache.delete(chatId)
  return { left: true }
}

/** 群类型在建群时就定了（飞书没有把内部群改成外部群的接口）：读到确定值后按 chat_id 记住，
 * 之后的临时群判断不再依赖这次网络请求。飞书没返回该字段时不记。 */
const externalChatCache = new Map<string, boolean>()

/** 外部群（成员含其他企业的用户）：机器人不能解散，也不能移出他人。btw / fk / wt 每次建群前都要读，
 * 所以瞬态错误在查询窗口内按既有退避重试，确定的拒绝或窗口到期才抛出。 */
export async function isExternalChat(chatId: string): Promise<boolean> {
  if (!chatId) throw new Error('cannot inspect a group without chat_id')
  const known = externalChatCache.get(chatId)
  if (known !== undefined) return known
  const { external } = await inLookupWindow(lookupWindow(undefined), 'feishu chat.get', () => fetchChatStatus(chatId))
  if (external !== null) return external
  // 飞书没返回群类型（文档写明调用方不在群里时只返回群名、头像、人数和群状态，内部群同样会缺）：
  // 沿用原行为按内部群处理、不缓存，下次再读；记一条固定字面量的诊断。
  logDiagnostic('feishu chat type missing')
  return false
}

export interface ChatOwner {
  chatId: string
  name: string
  /** 群主不是 open_id 用户（如机器人建的群）时为 null。 */
  ownerOpenId: string | null
}

/** 单聊面板查询在调用方没给期限时的整体上限。 */
const LOOKUP_WINDOW_MS = 20_000
/** 读「最后一条用户消息的发送者」时最多翻的页数：要找回的是任务开始前那条
 * 指令，通常就贴着群尾；翻完仍只有机器人消息时按未知处理，不无限翻页。 */
const LAST_SENDER_MAX_PAGES = 5
const LAST_SENDER_PAGE_SIZE = 50

/**
 * 单聊面板的群主/成员查询共用一个截止到 `deadlineAt` 的恢复窗口：每个请求（含 SDK 取令牌）的超时取单次上限与
 * 窗口剩余时间的较小值，到点即中止；已知瞬态错误只按既有退避在窗口内重试；窗口到期后不再翻页、直接抛出。
 */
function lookupWindow(deadlineAt: number | undefined): FeishuRecoveryWindow {
  return new FeishuRecoveryWindow(deadlineAt === undefined ? LOOKUP_WINDOW_MS : Math.max(0, deadlineAt - Date.now()))
}

function inLookupWindow<T>(recovery: FeishuRecoveryWindow, label: string, request: () => Promise<T>): Promise<T> {
  return sdkRecovery.run({ recovery }, () => withFeishuRetry(label, request, { recovery }))
}

/**
 * 机器人所在的正常群及群主（分页读完一次 `im.chat.list`）。单聊面板只在本次请求里拿它比较，
 * 不写 `chatNameCache`、不缓存群主；读取失败或到了 `deadlineAt` 直接抛出。
 */
export async function listChatOwners(deadlineAt?: number): Promise<ChatOwner[]> {
  const recovery = lookupWindow(deadlineAt)
  const out: ChatOwner[] = []
  let pageToken: string | undefined
  do {
    const token = pageToken
    const res = await inLookupWindow(recovery, 'feishu chat.list', async () => {
      const page = await client.im.chat.list({
        params: { user_id_type: 'open_id', page_size: 100, ...(token ? { page_token: token } : {}) },
      })
      if (page.code && page.code !== 0) throw sdkApiError('feishu chat.list', page)
      return page
    })
    for (const chat of res.data?.items ?? []) {
      if (!chat.chat_id || !chat.name) continue
      if (chat.chat_status && chat.chat_status !== 'normal') continue
      const ownerId = chat.owner_id
      const userOwner = typeof ownerId === 'string' && ownerId.startsWith('ou_')
        && (!chat.owner_id_type || chat.owner_id_type === 'open_id')
      out.push({ chatId: chat.chat_id, name: chat.name, ownerOpenId: userOwner ? ownerId : null })
    }
    pageToken = res.data?.page_token
  } while (pageToken)
  return out
}

/** 会话的群模式（`im.chat.get` 的 `chat_mode`：`group`、`topic`、单聊 `p2p`），没返回时为 null；读取失败直接抛出。
 * 单聊面板据此核对按钮还没绑定单聊的旧面板是不是在单聊里刷新。 */
export async function fetchChatMode(chatId: string): Promise<string | null> {
  if (!chatId) throw new Error('cannot read chat mode without chat_id')
  const res = await inLookupWindow(lookupWindow(undefined), 'feishu chat.get', async () => {
    const chat = await client.im.chat.get({ path: { chat_id: chatId } })
    if (chat.code && chat.code !== 0) throw sdkApiError('feishu chat.get', chat)
    return chat
  })
  return typeof res.data?.chat_mode === 'string' ? res.data.chat_mode : null
}

/** `openId` 当前是否在群里（实时分页 `chatMembers.get`）。只比较、不保留成员列表；读取失败或到了 `deadlineAt` 直接抛出。 */
export async function isChatMember(chatId: string, openId: string, deadlineAt?: number): Promise<boolean> {
  if (!chatId) throw new Error('cannot check group membership without chat_id')
  if (!openId) throw new Error('cannot check group membership without open_id')
  const recovery = lookupWindow(deadlineAt)
  let pageToken: string | undefined
  do {
    const token = pageToken
    const res = await inLookupWindow(recovery, 'feishu chatMembers.get', async () => {
      const page = await client.im.chatMembers.get({
        path: { chat_id: chatId },
        params: { member_id_type: 'open_id', page_size: 100, ...(token ? { page_token: token } : {}) },
      })
      if (page.code && page.code !== 0) throw sdkApiError('feishu chatMembers.get', page)
      return page
    })
    if ((res.data?.items ?? []).some(item => item.member_id === openId)) return true
    pageToken = res.data?.page_token
  } while (pageToken)
  return false
}

/**
 * 群名绑定改绑前读原绑定群（`chat-binding.ts`）：实时群名与 `chat_status`，并确认机器人仍在群里。`im.chat.get` 对不在群里的
 * 调用方不报错，只返回群名、头像、人数和群状态，所以群没解散时另取一条 `chatMembers.get`（机器人不在群里时飞书拒绝为 232011）。
 * 两次请求共用单聊面板同款的查询窗口，瞬态错误按既有退避重试；失败原样抛出（标签和错误不带 chat_id），由调用方按错误码分类。
 */
export async function readBoundChat(chatId: string): Promise<{ name: string | null; status: string | null }> {
  if (!chatId) throw new Error('cannot read a group without chat_id')
  const recovery = lookupWindow(undefined)
  const chat = await inLookupWindow(recovery, 'feishu chat.get', async () => {
    const res = await client.im.chat.get({ path: { chat_id: chatId } })
    if (res.code && res.code !== 0) throw sdkApiError('feishu chat.get', res)
    return res
  })
  const name = typeof chat.data?.name === 'string' ? chat.data.name : null
  const status = typeof chat.data?.chat_status === 'string' ? chat.data.chat_status : null
  if (isNormalChatStatus(status)) {
    await inLookupWindow(recovery, 'feishu chatMembers.get', async () => {
      const page = await client.im.chatMembers.get({ path: { chat_id: chatId }, params: { member_id_type: 'open_id', page_size: 1 } })
      if (page.code && page.code !== 0) throw sdkApiError('feishu chatMembers.get', page)
      return page
    })
  }
  return { name, status }
}

/** Resolve ONE chat's name by chat_id via `im.chat.get`, bypassing the
 * eventually-consistent `im.chat.list` that {@link refreshChatList} walks.
 * A group the bot was just added to can lag the list endpoint by several
 * seconds — exactly the window in which the user fires their first message
 * — so a direct point-lookup is what lets a freshly-created group resolve
 * on the first try instead of bouncing off "无法识别群名". Caches the name
 * on hit. Returns null when the API errors OR the chat genuinely has no
 * name (an unnamed group — the caller must surface that, since group-name
 * → project-dir is load-bearing and an empty name can't map anywhere).
 * Raw fetch + tenant token, same shape as urgentApp / sendTextRaw. */
export async function fetchChatName(chatId: string): Promise<string | null> {
  try {
    const token = await getTenantToken()
    const res = await rawFetch(`${OPEN_API_BASE}/im/v1/chats/${encodeURIComponent(chatId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    const json = await readFeishuResponse(res, `fetchChatName ${chatId}`)
    const name = json.data?.name
    if (typeof name === 'string' && name) {
      chatNameCache.set(chatId, name)
      return name
    }
    log('feishu chat name unavailable')
    return null
  } catch (e) {
    logError('feishu chat name read failed', e)
    return null
  }
}

// ── Outbound: text + card ──────────────────────────────────────────────
// Feishu limits IM creation to five requests per second in one chat. Slots
// expire lazily so a busy daemon keeps only the recent chats, without timers.
const messageStarts = new Map<string, number[]>()
let nextMessageSweep = 0
async function waitForMessageSlot(chatId: string, recovery: FeishuRecoveryWindow): Promise<void> {
  for (;;) {
    const now = Date.now()
    if (now >= nextMessageSweep) {
      for (const [key, starts] of messageStarts) if (starts.at(-1)! <= now - 1000) messageStarts.delete(key)
      nextMessageSweep = now + 1000
    }
    const starts = messageStarts.get(chatId) ?? []
    while (starts.length && (starts[0]! <= now - 1000 || starts[0]! > now)) starts.shift()
    if (starts.length < 5) {
      starts.push(now)
      messageStarts.set(chatId, starts)
      return
    }
    const delay = recovery.timeoutMs(starts[0]! + 1000 - now)
    await new Promise(resolve => setTimeout(resolve, delay))
  }
}

async function sendViaSdkWithRetry(
  what: 'Text' | 'Card' | 'Image' | 'File',
  chatId: string,
  msgType: 'text' | 'interactive' | 'image' | 'file',
  content: string,
  onFailure?: (error: unknown) => void,
  signal?: AbortSignal,
): Promise<string | null> {
  // Same uuid across retries → Feishu dedupes on its side so a successful-
  // but-response-lost first attempt doesn't produce a duplicate message.
  const uuid = randomUUID()
  // An attachment message follows an upload that may have taken many minutes: it keeps
  // the upload's long window (well inside the 1-hour uuid dedupe) instead of the
  // one-minute output grace, and reports a definitive rejection at once.
  const recover = what === 'Image' || what === 'File' ? withAttachmentRecovery : withOutputRecovery
  try {
    return await recover(`send${what} chat=${chatId}`, async () => {
      const res: any = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, msg_type: msgType, content, uuid },
      })
      if (res?.code !== 0) {
        throw sdkApiError(`send${what}`, res)
      }
      const messageId = res?.data?.message_id
      if (!isFeishuPathId(messageId)) throw new Error(`send${what} message_id MISS`)
      return messageId
    }, signal)
  } catch (error) {
    onFailure?.(error)
    return null
  } // withFeishuRetry logs the final failure; callers surface null.
}

async function fetchChatStatus(chatId: string): Promise<{ name: string | null; status: string | null; external: boolean | null }> {
  const res = await client.im.chat.get({ path: { chat_id: chatId } })
  if (res.code && res.code !== 0) {
    throw sdkApiError('feishu chat.get', res)
  }
  if (typeof res.data?.external === 'boolean') externalChatCache.set(chatId, res.data.external)
  return {
    name: res.data?.name ?? null,
    status: res.data?.chat_status ?? null,
    // 飞书没返回群类型时为 null；使用方按内部群处理，与原行为一致。
    external: typeof res.data?.external === 'boolean' ? res.data.external : null,
  }
}

function isNormalChatStatus(status: string | null): boolean {
  return status === null || status === 'normal'
}

/** 文本消息（`msg_type: text`）会把内容里的 `<at user_id="all">`、`<at user_id="ou_…">` 解析成真实提及，
 * 而发出的文本常带用户回复、Agent 输出、路径或上游错误原文：两个文本出口都在这类 `<` 后插一个零宽空格，
 * 看起来不变，只是不再是提及标签，不能借机 @所有人或 @某人。Lodestar 不在文本消息里 @人（提醒用卡片的 `<at id=…>`）；
 * 以后真要在文本里提及，另加显式参数，不能放开这里。 */
export function neutralizeTextMentions(text: string): string {
  return text.replace(/<(?=at(?:[\s/>]|$))/gi, `<${String.fromCodePoint(0x200b)}`)
}

// A text fallback can contain a whole turn. Allow space below the 150 KB IM
// limit and count the escaped JSON bytes, including invisible mention guards.
// Keep every part in the same chat-order transaction. A partial delivery cannot
// supply a completion/urgent id and must not replay the parts already posted.
function* textContents(text: string): Generator<string> {
  const safe = neutralizeTextMentions(text)
  const maxBytes = 140_000
  let start = 0, end = 0, bytes = 0
  for (const character of safe) {
    const code = character.codePointAt(0)!
    const size = code < 32 || (code >= 0xd800 && code <= 0xdfff) ? JSON.stringify(character).length - 2
      : code === 34 || code === 92 ? 2 : Buffer.byteLength(character)
    if (bytes + size > maxBytes) {
      yield JSON.stringify({ text: safe.slice(start, end) })
      start = end
      bytes = 0
    }
    bytes += size
    end += character.length
  }
  yield JSON.stringify({ text: safe.slice(start) })
}

function sendTextParts(chatId: string, text: string, send: (content: string) => Promise<string | null>): Promise<string | null> {
  return withChatMessageOrder(chatId, async () => {
    let messageId: string | null = null
    for (const content of textContents(text)) {
      messageId = await send(content)
      if (!messageId) return null
    }
    return messageId
  })
}

export async function sendText(chatId: string, text: string, onFailure?: (error: unknown) => void): Promise<string | null> {
  return sendTextParts(chatId, text, content => sendViaSdkWithRetry('Text', chatId, 'text', content, onFailure))
}

function cardContent(card: object): string {
  const content = JSON.stringify(neutralizeMarkdownImagesInCard(card))
  if (Buffer.byteLength(content) > CARD_JSON_MAX_BYTES) throw new Error('卡片 JSON 超过 30 KB，未提交飞书')
  return content
}

export async function sendCard(chatId: string, card: object, onFailure?: (error: unknown) => void): Promise<string | null> {
  let content: string
  try { content = cardContent(card) }
  catch (error) {
    logError('feishu card preparation failed', error)
    onFailure?.(error)
    return null
  }
  return withChatMessageOrder(chatId, () => sendViaSdkWithRetry('Card', chatId, 'interactive', content, onFailure))
}

/** Read the actual chat tail, including messages sent by users/other apps. */
export async function getChatTailMessageId(chatId: string): Promise<string | null> {
  return withOutputRecovery(`message.list chat=${chatId}`, async () => {
    const response = await client.im.message.list({ params: {
      container_id_type: 'chat', container_id: chatId, sort_type: 'ByCreateTimeDesc', page_size: 1,
    } })
    if (response.code !== 0) throw sdkApiError('feishu message.list', response)
    if (!Array.isArray(response.data?.items)) throw new Error('feishu message.list items MISS')
    if (response.data.items.length === 0) return null
    const messageId = response.data.items[0]?.message_id
    if (typeof messageId !== 'string' || !messageId.trim()) throw new Error('feishu message.list message_id MISS')
    return messageId
  })
}

/** open_id of the last person who wrote in this chat: the newest non-deleted
 * message from a human sender in the real chat tail. A host-started turn
 * (the daemon-restart continuation in particular) has no sender of its own,
 * and a restart clears the in-memory one, but the phone push when the work
 * finishes still belongs to whoever asked for it. Reading it back from
 * Feishu keeps person identity out of local state; app/other-bot messages
 * are skipped. Returns null when the scanned tail holds no human message. */
export async function lastUserMessageSender(chatId: string): Promise<string | null> {
  if (!chatId.trim()) throw new Error('cannot read the last message sender without chat_id')
  // Same bounded read as the other identity lookups: one shared deadline, no
  // page advertised past it, transient failures retried inside the window.
  const recovery = lookupWindow(undefined)
  let pageToken: string | undefined
  for (let page = 0; page < LAST_SENDER_MAX_PAGES; page++) {
    const token = pageToken
    const listed = await inLookupWindow(recovery, 'feishu message.list', async () => {
      const response = await client.im.message.list({ params: {
        container_id_type: 'chat',
        container_id: chatId,
        sort_type: 'ByCreateTimeDesc',
        page_size: LAST_SENDER_PAGE_SIZE,
        ...(token ? { page_token: token } : {}),
      } })
      if (response.code && response.code !== 0) throw sdkApiError('feishu message.list', response)
      return response
    })
    if (!Array.isArray(listed.data?.items)) throw new Error('feishu message.list items MISS')
    for (const item of listed.data.items) {
      if (item.deleted === true) continue
      if (item.sender?.sender_type !== 'user') continue
      const sender = item.sender.id
      if (typeof sender === 'string' && sender.startsWith('ou_')) return sender
    }
    pageToken = listed.data?.page_token
    if (!pageToken) break
  }
  return null
}

// A slow retry of a processing card must never overwrite a newer result.
const messagePatches = new PerKeyActor()
function cardPatch(messageId: string, card: object): () => Promise<void> {
  if (!isFeishuPathId(messageId)) throw new Error('feishu message.patch invalid message_id')
  const content = cardContent(card)
  return async () => {
    const res = await client.im.v1.message.patch({ path: { message_id: messageId }, data: { content } })
    if (res?.code !== 0) throw sdkApiError('feishu message.patch', res)
  }
}

export async function updateCard(messageId: string, card: object): Promise<void> {
  const patch = cardPatch(messageId, card)
  await messagePatches.enqueue(messageId, () => withOutputRecovery('feishu message.patch', patch))
}

/** 单聊刷新和失败收尾用短窗口。明确拒绝时立即交给调用方处理。 */
export async function updateCardFailFast(messageId: string, card: object): Promise<void> {
  const patch = cardPatch(messageId, card)
  await messagePatches.enqueue(messageId, () => inLookupWindow(lookupWindow(undefined), 'feishu message.patch', patch))
}

/** IM accepted the streaming shell, but id_convert failed. No Card Kit owner
 * exists to close it. Never let a failed cleanup hide the original error. */
export async function closeUninitializedCard(messageId: string, reason: string): Promise<void> {
  try {
    await updateCardFailFast(messageId, {
      schema: '2.0',
      config: { update_multi: true, streaming_mode: false, summary: { content: '⚠️ 卡片初始化失败' } },
      body: { elements: [{ tag: 'markdown', content: sanitizeMarkdownForCardKit(reason) }] },
    })
  } catch (error) { logError('feishu uninitialized card cleanup failed', error) }
}

/** Last-resort text send that bypasses the lark SDK and uses raw fetch
 * (which is what cardkit.ts uses and has never had stability issues on
 * this runtime). Used by callers that need to *surface a failure when
 * the SDK send path itself is the broken thing* — e.g. `openTurnCard`'s
 * `sendCard` exhausted retries on ECONNREFUSED and we still owe the
 * user a visible "your message was lost, please retry" notice. Do not
 * use this as a general-purpose send; it's the failure-surfacing
 * channel, not a silent fallback. */
export async function sendTextRaw(chatId: string, text: string): Promise<string | null> {
  return sendTextParts(chatId, text, async content => {
    const recovery = new FeishuRecoveryWindow(20_000, 2)
    const body = JSON.stringify({ receive_id: chatId, msg_type: 'text', content, uuid: randomUUID() })
    try {
      return await withFeishuRetry('sendTextRaw', async () => {
        const token = await getTenantToken(recovery)
        await waitForMessageSlot(chatId, recovery)
        const json = await fetchFeishuJson(`${OPEN_API_BASE}/im/v1/messages?receive_id_type=chat_id`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(recovery.timeoutMs(RAW_FETCH_TIMEOUT_MS)),
        }, 'sendTextRaw')
        const id = json.data?.message_id
        if (!isFeishuPathId(id)) throw new Error('sendTextRaw message_id MISS')
        return id
      }, { recovery })
    } catch { return null } // withFeishuRetry logs the final error.
  })
}

/** 把一条消息原样转发到另一个群（机器人须在两边）。飞书明确拒绝（类型不能转发、已撤回、防泄密群）时立即返回 null。 */
async function forwardMessage(messageId: string, chatId: string, onFailure: (error: unknown) => void): Promise<string | null> {
  return withChatMessageOrder(chatId, async () => {
    const recovery = new FeishuRecoveryWindow(20_000, 2)
    // 重试沿用同一个 uuid，由飞书去重，不会转发两次。
    const query = `receive_id_type=chat_id&uuid=${randomUUID()}`
    try {
      return await withFeishuRetry('forwardMessage', async () => {
        const token = await getTenantToken(recovery)
        await waitForMessageSlot(chatId, recovery)
        const json = await fetchFeishuJson(`${OPEN_API_BASE}/im/v1/messages/${encodeURIComponent(messageId)}/forward?${query}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ receive_id: chatId }),
          signal: AbortSignal.timeout(recovery.timeoutMs(RAW_FETCH_TIMEOUT_MS)),
        }, 'forwardMessage')
        const id = json.data?.message_id
        if (!isFeishuPathId(id)) throw new Error('forwardMessage message_id MISS')
        return id as string
      }, { recovery })
    } catch (error) {
      onFailure(error)
      return null
    } // withFeishuRetry logs the final error.
  })
}

/** 自动 BTW：新群的第一条消息是需求原文。逐条原样转发，图片和文件也在；有一条转发不了就改发原文文字和附件名。 */
export async function postRequirement(
  chatId: string, { text, files, messageIds }: { text: string; files: readonly string[]; messageIds: readonly string[] },
): Promise<void> {
  let failure: unknown
  let forwarded = messageIds.length > 0
  for (const id of messageIds) {
    if (await forwardMessage(id, chatId, error => { failure = error })) continue
    forwarded = false
    break
  }
  // 附件存盘时在原文件名前加了「时间戳-UUID-」（`downloadAttachment`）。
  const original = [...files.map(file => `[附件] ${basename(file).replace(/^\d+-[0-9a-f-]{36}-/, '')}`), text].filter(Boolean).join('\n')
  if (forwarded || await sendText(chatId, original, error => { failure = error })) return
  throw new Error(`需求原文没有发到新群：${failure instanceof Error ? failure.message : String(failure)}`)
}

// ── Reactions ──────────────────────────────────────────────────────────
/** Add an emoji reaction. Returns the new reaction_id on success (needed
 * to delete the reaction later via {@link deleteReaction}) or null on
 * failure. Failures are logged and swallowed — reactions are non-load-
 * bearing UX, not worth bubbling errors. */
export async function addReaction(messageId: string, emojiType: string): Promise<string | null> {
  if (!messageId) return null
  try {
    const res: any = await client.im.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emojiType } },
    })
    if (res?.code && res.code !== 0) throw sdkApiError('feishu messageReaction.create', res)
    return res?.data?.reaction_id ?? null
  } catch (e) { logError('feishu reaction add failed', e); return null }
}

/** Remove a previously-added reaction by its reaction_id (returned from
 * {@link addReaction}). Used for the "queued → released" lifecycle: the
 * OneSecond placed on arrival is *removed* when the daemon hands the
 * message off to the SDK's batch / system-reminder pipeline, instead of
 * stacking a second CheckMark on top — keeps the message's reaction row
 * uncluttered. Quiet on failure. */
export async function deleteReaction(messageId: string, reactionId: string): Promise<void> {
  if (!messageId || !reactionId) return
  try {
    const res = await client.im.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId },
    })
    if (res?.code && res.code !== 0) throw sdkApiError('feishu messageReaction.delete', res)
  } catch (e) { logError('feishu reaction delete failed', e) }
}

// ── Urgent push ───────────────────────────────────────────────────────
/** Fire Feishu's "加急 — 应用内" push for an already-sent message.
 * Bypasses chat-level mute and pops a full-screen prompt on the
 * recipient's phone. Bot must be the original sender of the message
 * AND must still be a member of the chat.
 *
 * Endpoint:
 *   PATCH /open-apis/im/v1/messages/{message_id}/urgent_app
 *   ?user_id_type=open_id
 *   body: { user_id_list: ["ou_..."] }
 *
 * Required app scope (either one):
 *   - `im:message.urgent`            (「发送应用内加急消息」)
 *   - `im:message.urgent:app_send`   (「…（历史版本）」)
 *
 * Limits: 50 QPS app-wide; per-recipient cap is 200 unread urgent
 * messages (230023). No daily quota.
 *
 * Common error codes:
 *   230012 — message not sent by this bot
 *   230023 — recipient has 200 unread urgent already
 *   230052 — missing scope / chat restricts urgent */
export async function urgentApp(
  messageId: string,
  openIds: string[],
  stillRelevant?: () => boolean,
  context?: { notice: NoticeType; provider?: AgentProvider; trigger?: string },
): Promise<boolean> {
  // Keep diagnostics separate from both the request and the target. Count
  // only actual PATCH attempts, excluding token lookup and obsolete sends.
  const fields = { notice: context?.notice, provider: context?.provider, trigger: context?.trigger, attempt: 0 }
  if (!messageId) { logDiagnostic('feishu urgent delivery missing message', fields); return false }
  if (openIds.length === 0) { logDiagnostic('feishu urgent delivery missing recipients', fields); return false }
  if (!isFeishuPathId(messageId)) { logDiagnostic('feishu urgent delivery invalid message', fields); return false }
  const url = `${OPEN_API_BASE}/im/v1/messages/${encodeURIComponent(messageId)}/urgent_app?user_id_type=open_id`
  try {
    // Callers fire this without awaiting it; a failed token refresh must be logged here
    // like every other delivery failure instead of surfacing as an unhandled rejection.
    const body = JSON.stringify({ user_id_list: openIds })
    const json = await withFeishuRetry('urgentApp', async () => {
      const token = await getTenantToken()
      // 等待令牌或重试期间，问题可能已答完、会话可能已停止。过时的加急不再发送。
      if (stillRelevant && !stillRelevant()) return null
      fields.attempt++
      return fetchFeishuJson(url, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body,
      }, 'urgentApp')
    })
    if (!json) { logDiagnostic('feishu urgent delivery superseded', fields); return false }
    if (json.data?.invalid_user_id_list?.length) { logDiagnostic('feishu urgent delivery partially rejected', fields); return false }
    log(formatLogDiagnostic('feishu urgent delivery accepted', fields))
    return true
  } catch (e) { logError('feishu urgent delivery failed', e, fields); return false }
}

/** 飞书消息资源接口单次 Range 分片上限为 32 MB（超限返回 234046）；取 16 MiB 留足边界余量，单分片重试开销也小。 */
export const ATTACHMENT_RANGE_CHUNK_BYTES = 16 * 1024 * 1024
const IMAGE_DOWNLOAD_TIMEOUT_MS = 60_000
const FILE_DOWNLOAD_TIMEOUT_MS = 5 * 60_000
const DOWNLOAD_RETRY_DELAYS_MS = [1000, 4000]

function isFeishuRangeRequiredError(error: unknown): boolean {
  const { code } = feishuErrorDetails(error)
  return code === 234037 || code === '234037'
}

function isFeishuRangeNotSatisfiableError(error: unknown): boolean {
  const { code, status } = feishuErrorDetails(error)
  return status === 416 || code === 234046 || code === '234046'
}

interface ParsedContentRange {
  start: number
  end: number
  total?: number
}

function parseContentRange(header: string | null): ParsedContentRange | null {
  if (!header || !header.trim()) return null
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim())
  if (!match) throw new Error(`附件分片 Content-Range 格式无效: ${header.slice(0, 100)}`)
  const start = Number(match[1])
  const end = Number(match[2])
  const total = match[3] === '*' ? undefined : Number(match[3])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    throw new Error(`附件分片 Content-Range 范围无效: ${header.slice(0, 100)}`)
  }
  if (total !== undefined && (!Number.isSafeInteger(total) || total <= end)) {
    throw new Error(`附件分片 Content-Range 总长度无效: ${header.slice(0, 100)}`)
  }
  return { start, end, ...(total !== undefined ? { total } : {}) }
}

function expectedUnencodedContentLength(headers: Headers): number | undefined {
  const encoding = headers.get('content-encoding')?.trim().toLowerCase()
  if (encoding && encoding !== 'identity') return undefined
  const raw = headers.get('content-length')?.trim()
  if (!raw || !/^\d+$/.test(raw)) return undefined
  const length = Number(raw)
  return Number.isSafeInteger(length) ? length : undefined
}

async function withDownloadTimeout<T>(timeoutMs: number, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs)
  try {
    return await operation(signal)
  } catch (error) {
    // node-fetch surfaces a timed-out request or body stream as AbortError; preserve TimeoutError for retry classification.
    if (signal.aborted && signal.reason?.name === 'TimeoutError') throw signal.reason
    throw error
  }
}

async function retryDownloadStep<T>(operation: () => Promise<T>): Promise<T> {
  const startedAt = Date.now()
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await operation()
      if (attempt > 0) logDiagnostic('feishu request recovered', { attempt: attempt + 1, durationMs: Date.now() - startedAt })
      return result
    } catch (error) {
      const delay = Math.max(DOWNLOAD_RETRY_DELAYS_MS[attempt] ?? 0, feishuRetryAfterMs(error))
      if (!isTransientFeishuError(error) || attempt >= DOWNLOAD_RETRY_DELAYS_MS.length || delay > 60_000) {
        throw error
      }
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
}

// ── Attachment download (image/file) ───────────────────────────────────
export async function downloadAttachment(
  messageId: string,
  key: string,
  type: 'image' | 'file',
  name?: string,
  onError?: (error: unknown) => void,
): Promise<string | undefined> {
  let path: string | undefined
  let created = false
  let file: FileHandle | undefined
  const timeoutMs = type === 'file' ? FILE_DOWNLOAD_TIMEOUT_MS : IMAGE_DOWNLOAD_TIMEOUT_MS
  const ensureFile = async (): Promise<FileHandle> => {
    if (file) return file
    const dir = attachmentDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const safeName = name
      ? name.replace(/[^a-zA-Z0-9._-]/g, '_')
      : `${key.replace(/[^a-zA-Z0-9_-]/g, '_')}.png`
    // The directory is shared by every chat in this process. Timestamps and
    // sanitized names can collide when simultaneous attachments arrive, so
    // never overwrite a previous message's bytes (including a pre-existing
    // symlink), and keep new files private to the owner.
    path = join(dir, `${Date.now()}-${randomUUID()}-${safeName}`)
    file = await open(path, 'wx', 0o600)
    created = true
    return file
  }
  const closeFile = async (): Promise<void> => {
    if (!file) return
    const openFile = file
    file = undefined
    await openFile.close()
  }

  try {
    if (!isFeishuPathId(messageId) || !isFeishuPathId(key)) throw new Error('附件的消息 ID 或资源 key 格式无效')
    const url = `${OPEN_API_BASE}/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}?type=${type}`

    const downloadFull = async (): Promise<number> => retryDownloadStep(() =>
      withDownloadTimeout(timeoutMs, async signal => {
        const token = await getTenantToken()
        const res = await rawFetch(url, { headers: { Authorization: `Bearer ${token}` }, signal })
        if (!res.ok) {
          await readFeishuResponse(await boundedErrorResponse(res), `download ${type}`)
        }
        if (!res.body) throw new Error('附件响应正文 MISS')
        const handle = await ensureFile()
        await handle.truncate(0)
        const written = await writeBodyToFileAt(res.body, handle, 0)
        const expectedLength = expectedUnencodedContentLength(res.headers)
        if (expectedLength !== undefined && written !== expectedLength) {
          throw Object.assign(new Error(`附件下载连接中断 (${written}/${expectedLength} bytes)`), { code: 'ECONNRESET' })
        }
        return written
      }),
    )

    const downloadByRanges = async (): Promise<number> => {
      let start = 0
      let totalBytes: number | undefined
      let openEndedTail = false
      for (;;) {
        const end = openEndedTail
          ? undefined
          : totalBytes !== undefined
            ? Math.min(start + ATTACHMENT_RANGE_CHUNK_BYTES - 1, totalBytes - 1)
            : start + ATTACHMENT_RANGE_CHUNK_BYTES - 1
        const rangeHeader = end === undefined ? `bytes=${start}-` : `bytes=${start}-${end}`
        const requestedBytes = end === undefined ? undefined : end - start + 1
        let step: {
          wholeFile?: boolean
          contentRange: ParsedContentRange | null
          written: number
        }
        try {
          step = await retryDownloadStep(() =>
            withDownloadTimeout(timeoutMs, async signal => {
              const token = await getTenantToken()
              const res = await rawFetch(url, {
                headers: { Authorization: `Bearer ${token}`, Range: rangeHeader },
                signal,
              })
              if (!res.ok) {
                await readFeishuResponse(await boundedErrorResponse(res), `download ${type}`)
              }
              if (!res.body) throw new Error('附件响应正文 MISS')
              if (res.status === 200) {
                if (start > 0) {
                  await res.body.cancel().catch(() => {})
                  throw new Error('附件分片响应未按 Range 返回 206')
                }
                const handle = await ensureFile()
                await handle.truncate(0)
                const written = await writeBodyToFileAt(res.body, handle, 0)
                const expectedLength = expectedUnencodedContentLength(res.headers)
                if (expectedLength !== undefined && written !== expectedLength) {
                  throw Object.assign(new Error(`附件下载连接中断 (${written}/${expectedLength} bytes)`), { code: 'ECONNRESET' })
                }
                return { wholeFile: true, contentRange: null, written }
              }
              if (res.status !== 206) {
                await res.body.cancel().catch(() => {})
                throw new Error(`附件分片响应状态异常 (HTTP ${res.status})`)
              }
              let contentRange: ParsedContentRange | null
              try {
                contentRange = parseContentRange(res.headers.get('content-range'))
                if (contentRange) {
                  if (contentRange.start !== start) {
                    throw new Error(`附件分片起始偏移不匹配 (${contentRange.start} !== ${start})`)
                  }
                  if (end !== undefined && contentRange.end > end) {
                    throw new Error(`附件分片超出请求范围 (${contentRange.end} > ${end})`)
                  }
                  if (contentRange.total !== undefined && totalBytes !== undefined && contentRange.total !== totalBytes) {
                    throw new Error('附件分片总大小不一致')
                  }
                }
              } catch (rangeError) {
                await res.body.cancel().catch(() => {})
                throw rangeError
              }
              const handle = await ensureFile()
              const written = await writeBodyToFileAt(res.body, handle, start)
              const expectedChunkBytes = contentRange
                ? contentRange.end - contentRange.start + 1
                : expectedUnencodedContentLength(res.headers)
              if (expectedChunkBytes !== undefined && written !== expectedChunkBytes) {
                throw Object.assign(new Error(`附件分片连接中断 (${written}/${expectedChunkBytes} bytes)`), { code: 'ECONNRESET' })
              }
              return { contentRange, written }
            }),
          )
        } catch (chunkError) {
          // 若上游未在 Content-Range 暴露总大小且末尾固定区间因越界返回 234046/416，退回 bytes=<start>- 拉取剩余尾部（< 16 MiB）。
          if (totalBytes === undefined && start > 0 && !openEndedTail && isFeishuRangeNotSatisfiableError(chunkError)) {
            openEndedTail = true
            continue
          }
          throw chunkError
        }

        if (step.wholeFile) return step.written
        if (step.contentRange?.total !== undefined) totalBytes = step.contentRange.total
        start += step.written
        if (totalBytes !== undefined && start >= totalBytes) break
        if (openEndedTail) break
        if (!step.contentRange && requestedBytes !== undefined && step.written < requestedBytes) break
        if (step.written <= 0) throw new Error('附件分片返回空数据')
      }
      return start
    }

    let finalSize: number
    try {
      finalSize = await downloadFull()
    } catch (fullError) {
      if (type !== 'file' || !isFeishuRangeRequiredError(fullError)) throw fullError
      finalSize = await downloadByRanges()
    }
    const handle = await ensureFile()
    await handle.truncate(finalSize)
    await closeFile()
    return path
  } catch (e) {
    await closeFile().catch(() => {})
    // Remove only a partial file this download created, never a pre-existing path.
    if (path && created) {
      try { rmSync(path, { force: true }) } catch (error) { logError('feishu attachment partial cleanup failed', error) }
    }
    logError('feishu attachment download failed', e)
    onError?.(e)
    return undefined
  }
}

// ── Outbound: upload + send file/image ────────────────────────────────
// 飞书图片接口（/im/v1/images）单图上限 10 MB；超过 10 MB、不超过 30 MB 的图片改走文件接口（/im/v1/files）；超过 30 MB 由 Session 路由到云空间。
export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024
export const MAX_UPLOAD_BYTES = 30 * 1024 * 1024
/** 超过这个大小的附件排队传；走图片接口的图片不排队。 */
export const QUEUED_UPLOAD_BYTES = 5 * 1024 * 1024
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.tiff', '.tif', '.ico'])

function looksLikeImage(filePath: string): boolean {
  return IMAGE_EXTS.has(extname(filePath).toLowerCase())
}

/** A local file that is not uploaded; `reason` selects the fixed log literal. */
class UploadFileRejected extends Error {
  constructor(readonly reason: 'not a file' | 'size limit', message: string) { super(message) }
}

/** Validate and read an outbound upload through one descriptor, so the file that
 * passed the checks is the one whose bytes are sent: O_NONBLOCK keeps a FIFO from
 * blocking the open, and reads stop at the checked size. Local errors surface
 * before upstream recovery; retries reuse these immutable bytes. */
async function readUploadFile(filePath: string, maxBytes = MAX_UPLOAD_BYTES): Promise<Blob> {
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const initial = await handle.stat()
    if (!initial.isFile()) throw new UploadFileRejected('not a file', '路径不是普通文件')
    if (initial.size > maxBytes) {
      const limitMb = Math.round(maxBytes / 1024 / 1024)
      throw new UploadFileRejected('size limit', `${basename(filePath)} 超过 ${limitMb} MB (${(initial.size / 1024 / 1024).toFixed(1)} MB)`)
    }
    const bytes = new Uint8Array(initial.size)
    let read = 0
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, read)
      if (!bytesRead) break
      read += bytesRead
    }
    const current = await handle.stat()
    if (read !== initial.size || current.size !== initial.size
      || current.mtimeMs !== initial.mtimeMs || current.ctimeMs !== initial.ctimeMs) {
      throw new Error(`${basename(filePath)} 在读取时发生变化`)
    }
    return new Blob([bytes])
  } finally { await handle.close() }
}

const largeUploads = new SerialQueue()
/** 队里最近一次传成功的时间。 */
let largeUploadedAt = 0

/**
 * 大附件在整个 daemon 里排一条队，一次传一个：上行慢时一起传会平分带宽，个个传到单次超时又从头再来，最后一个都发不出。
 * 每次请求占一个位置，失败后重新排到队尾，传不动的文件不会一直挡住后面的。轮到了才计单次超时；恢复窗口从第一次
 * 轮到、或队里最近一次有文件传成功算起，所以排队再久也不会超时，网络真不通时各文件仍各自按窗口报失败，不会逐个拖下去。
 */
function queuedUpload(
  upload: (recovery: FeishuRecoveryWindow) => Promise<string>, signal?: AbortSignal,
): (recovery: FeishuRecoveryWindow) => Promise<string> {
  let startedAt = 0
  return recovery => largeUploads.run(async () => {
    startedAt ||= Date.now()
    recovery.restart(Math.max(startedAt, largeUploadedAt))
    const key = await upload(recovery)
    largeUploadedAt = Date.now()
    return key
  }, signal)
}

async function uploadMultipart(
  filePath: string, type: 'image' | 'file', file: Blob, signal?: AbortSignal, inline = false,
): Promise<string> {
  const label = `upload${type === 'image' ? 'Image' : 'File'}`
  const upload = async (recovery: FeishuRecoveryWindow): Promise<string> => {
    const token = await getTenantToken(recovery, signal)
    signal?.throwIfAborted()
    // Rebuild the multipart body; the immutable Blob can be reused.
    const form = new FormData()
    if (type === 'image') form.append('image_type', 'message')
    else {
      form.append('file_type', 'stream')
      form.append('file_name', basename(filePath))
    }
    form.append(type, file, basename(filePath))
    // Uploads have their own longer per-request deadline (inline formula images keep the
    // short output one). Token acquisition, upload, response reads and retry waits still
    // consume the same recovery budget.
    const timeoutMs = recovery.timeoutMs(inline ? RAW_FETCH_TIMEOUT_MS : UPLOAD_REQUEST_TIMEOUT_MS)
    // The caller's cancellation aborts the transfer itself; the deadline still reports as a timeout.
    const deadline = AbortSignal.timeout(timeoutMs)
    const data = await fetchFeishuJson(`${OPEN_API_BASE}/im/v1/${type}s`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    }, label)
    const key = data.data?.[`${type}_key`]
    if (typeof key !== 'string' || !key.trim()) throw new Error(`${label} ${type}_key MISS`)
    return key
  }
  // A formula rendered into a streaming card is not a delivered file: keep the one-minute output policy.
  if (inline) return withOutputRecovery(`${label} ${filePath}`, upload, signal)
  // Unlike message/card recovery, rejected uploads must report immediately
  // instead of waiting out the entire long upload window.
  const queued = type === 'file' && file.size > QUEUED_UPLOAD_BYTES
  return withAttachmentRecovery(`${label} ${filePath}`, queued ? queuedUpload(upload, signal) : upload, signal)
}

/** Upload a local image for embedding inside a Card Kit card. Returns the
 * Feishu-accessible `image_key`, or null on any failure (missing/oversize
 * file, API rejection). Mirrors `uploadAndSend`'s validation but yields the
 * key so the caller can place an `{tag:'image'}` element instead of sending
 * a standalone image message. `inline` (formula images in a streaming card) keeps the
 * one-minute output policy; everything else gets the long upload window. */
export async function uploadImageKey(
  filePath: string, onFailure?: (error: unknown) => void, options: { inline?: boolean; signal?: AbortSignal } = {},
): Promise<string | null> {
  options.signal?.throwIfAborted()
  let file: Blob
  try {
    file = await readUploadFile(filePath, MAX_IMAGE_UPLOAD_BYTES)
  } catch (e) {
    if (!(e instanceof UploadFileRejected)) logError('feishu image validation failed', e)
    else log(e.reason === 'size limit' ? 'feishu image upload rejected: size limit' : 'feishu image upload rejected: not a file')
    onFailure?.(e)
    return null
  }
  try { return await uploadMultipart(filePath, 'image', file, options.signal, options.inline === true) }
  catch (error) {
    options.signal?.throwIfAborted()
    onFailure?.(error)
    return null
  } // Final upload diagnostics are logged by withFeishuRetry.
}

export async function sendImage(chatId: string, imageKey: string, onFailure?: (error: unknown) => void, signal?: AbortSignal): Promise<string | null> {
  return withChatMessageOrder(chatId, () => sendViaSdkWithRetry('Image', chatId, 'image', JSON.stringify({ image_key: imageKey }), onFailure, signal))
}

export async function sendFile(chatId: string, fileKey: string, onFailure?: (error: unknown) => void, signal?: AbortSignal): Promise<string | null> {
  return withChatMessageOrder(chatId, () => sendViaSdkWithRetry('File', chatId, 'file', JSON.stringify({ file_key: fileKey }), onFailure, signal))
}

/** 单文件报告直接用内存快照，沿用附件上传与发送的两段恢复窗口，不另外在磁盘留下 HTML。 */
export async function sendHtmlFile(chatId: string, filename: string, html: string): Promise<void> {
  const file = new Blob([html], { type: 'text/html;charset=utf-8' })
  if (file.size > MAX_UPLOAD_BYTES) throw new Error('HTML 报告超过附件大小限制')
  const key = await uploadMultipart(filename, 'file', file)
  let failure: unknown
  const sent = await sendFile(chatId, key, error => { failure = error })
  if (!sent) throw failure ?? new Error('HTML 文件消息发送失败')
}

/** Upload a local file and post it as an image or file message in the
 * chat.  Type is inferred from extension.  Returns true on success.
 * All failures (missing file, oversize, upload reject, send reject)
 * log and surface an inline error message in the chat so the user
 * knows. `signal` cancels the upload (the transfer and its retry waits) and
 * the send before it goes out; a message already sent stays. Cancellation
 * rejects with the abort reason and posts nothing: the caller reports it. */
export async function uploadAndSend(chatId: string, filePath: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  let file: Blob
  try {
    file = await readUploadFile(filePath)
  } catch (e) {
    if (e instanceof UploadFileRejected && e.reason === 'not a file') {
      log('feishu attachment upload rejected: not a file')
      await sendText(chatId, `❌ 出站文件: 路径不是文件 — ${filePath}`)
    } else if (e instanceof UploadFileRejected) {
      log('feishu attachment upload rejected: size limit')
      await sendText(chatId, `❌ 出站文件: ${e.message}`)
    } else {
      logError('feishu attachment validation failed', e)
      await sendText(chatId, `❌ 出站文件: 无法读取 ${filePath} (${e})`)
    }
    return false
  }
  const type = looksLikeImage(filePath) && file.size <= MAX_IMAGE_UPLOAD_BYTES ? 'image' : 'file'
  const label = type === 'image' ? '出站图片' : '出站文件'
  try {
    signal?.throwIfAborted()
    const key = await uploadMultipart(filePath, type, file, signal)
    signal?.throwIfAborted()
    let sendError: unknown
    const onFailure = (error: unknown) => { sendError = error }
    const msgId = await (type === 'image' ? sendImage(chatId, key, onFailure, signal) : sendFile(chatId, key, onFailure, signal))
    if (!msgId) {
      signal?.throwIfAborted()
      logError('feishu attachment delivery failed after upload', sendError)
      // 群内提示：飞书拒绝原文可能回显成员 ID，与其他群内错误同样先去掉。
      await sendText(chatId, `❌ ${label}发送失败: ${basename(filePath)}（上传已完成）\n${redactMemberIds(formatFeishuError(sendError))}`)
      return false
    }
    log('feishu attachment delivered')
    return true
  } catch (e) {
    if (signal?.aborted) throw signal.reason
    logError('feishu attachment upload failed', e)
    await sendText(chatId, `❌ ${label}上传失败: ${basename(filePath)} — ${redactMemberIds(formatFeishuError(e))}`)
    return false
  }
}

// ── Project provisioning ──────────────────────────────────────────────
// Bootstrap ~/{name}: create the directory and `git init`. Codex project trust
// is passed per launch with `-c` (codex-process.ts); it must not be accumulated
// in the shared ~/.codex/config.toml, which the backend Agent can read.
export async function provisionProject(workDir: string): Promise<void> {
  mkdirSync(workDir, { recursive: true })
  await initProjectRepository(workDir)
}

export function isOpenAIChatGPTAuthenticated(accountId = DEFAULT_CODEX_ACCOUNT): boolean {
  const result = spawnSync(resolveCodexBin(), ['login', 'status', ...codexAccounts.cliArgs(accountId)], {
    timeout: 10_000, shell: false, encoding: 'utf8',
    env: codexAccounts.env(accountId, scrubAgentHostEnv({ ...process.env, PATH: buildCodexSpawnPath(), ...config.codex.env })),
  })
  if (result.error) logError('codex login status failed', result.error)
  return result.status === 0 && /Logged in using ChatGPT/i.test(`${result.stdout}\n${result.stderr}`)
}

// 纯函数，放在 session-name.ts，单聊面板与测试可以直接用。
export { sanitizeSessionName } from './session-name'
