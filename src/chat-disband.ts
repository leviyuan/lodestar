/**
 * 群没了之后的本地清理：飞书群解散事件（`im.chat.disbanded_v1`）、启动后的解散核对，以及 wt 删除 WT 群
 * （外部群机器人不能解散、只能退群，退群后收不到解散事件）。daemon.ts 导入即启动服务，逻辑放在这里
 * 注入依赖单测，daemon 只做接线。
 *
 * 同名群各有自己的 Session（registry 按 chat_id），但绑定、resume、模型与 turns 按群名保存；群名绑定只在
 * 原绑定群已不在、改名或机器人退群时改绑，或由 `bind` 显式接管（`chat-binding.ts`）。所以只有群名绑定确实
 * 指向被清理的群时才清群名级状态；否则只停止并释放该群自己的
 * Session、清它自己的活跃时间/租约/群名缓存，不碰同名的另一个群。项目目录与云空间文件不删。
 * 临时群最后一个人从客户端直接退出时，群可能还在。核实无人后只停进程、取消自动恢复，保留绑定和历史。
 */

export interface ChatDisbandSession {
  readonly sessionName: string
  isRunning(): boolean
  shouldRevive(): boolean
  /** `chatGone`：群已不存在或已无人接收消息，只做本地清理，不等飞书输出的恢复窗口。 */
  stop(reason: string, opts: { announce: boolean; chatGone?: boolean }): Promise<void>
  dispose(): void
}

interface ChatLookup {
  getChat(chatId: string): Promise<{ code?: number; data?: { chat_status?: string; name?: string; user_count?: string } }>
  getMembers(chatId: string): Promise<{ code?: number; data?: { member_total?: number; has_more?: boolean; items?: unknown[] } }>
  errorCode(error: unknown): unknown
  timeoutMs?: number
  logError(event: string, error: unknown): void
}

export interface ChatDisbandDeps<TSession extends ChatDisbandSession> extends ChatLookup {
  /** daemon 的 Session registry（key = chat_id）。 */
  registry: {
    get(chatId: string): TSession | undefined
    delete(chatId: string): unknown
  }
  /** 已保存的群名 → chat_id 绑定（只读，`feishu.preferredChatForSession`）。 */
  bindings: ReadonlyMap<string, string>
  hasTempSessionLease(sessionName: string, chatId: string): boolean
  /** 群名绑定指向本群时清群名级会话状态。 */
  clearSessionConversationState(sessionName: string, chatId: string): void
  /** 只清本群自己的状态：活跃时间、该 chat_id 的租约、群名缓存。 */
  forgetChatState(chatId: string): void
  /** 刷新 alive marker。 */
  persistRecovery(): void
  /** 与该群的消息、卡片操作串行（daemon 的 chatActor）。 */
  runExclusive<T>(chatId: string, task: () => Promise<T>): Promise<T>
  log(event: string): void
}

/** 群怎么没的：飞书解散，或（外部群）机器人已退群。只决定停止原因与日志字面量。 */
export type ChatGoneKind = 'disbanded' | 'left'

export interface ChatDisbandRuntime {
  /** `im.chat.disbanded_v1` 入口；当前 SDK 把事件体拍平，旧形态在 `event` 下。失败只记日志。 */
  handleDisbandedEvent(data: unknown): Promise<void>
  /** 用户主动退出或被移出。事件仅触发复查，不能直接据此停会话。 */
  handleMemberDeletedEvent(data: unknown): Promise<void>
  /** 恢复任务已持有目标群 actor，在创建进程前核对临时群。 */
  skipTempRestore(chatId: string, sessionName: string): Promise<boolean>
  /** 补漏只查有进程或恢复意图的临时群。 */
  reconcileTempChats(): Promise<void>
  /** 清理一个已经不存在的群；同群串行，失败只记日志。`locked`：调用方已在该群的 actor 里（wt 删除 WT 群），
   *  直接执行，不再排队（PerKeyActor 不可重入）。 */
  forgetGoneChat(chatId: string, kind: ChatGoneKind, opts?: { locked?: boolean }): Promise<void>
  /** 启动核对：逐个检查已绑定的群，已解散的按解散清理。 */
  reconcileDissolvedChats(): Promise<void>
}

export function disbandedChatId(data: unknown): string {
  const event = data as { chat_id?: unknown; event?: { chat_id?: unknown } } | null | undefined
  return String(event?.chat_id ?? event?.event?.chat_id ?? '').trim()
}

export function createChatDisbandRuntime<TSession extends ChatDisbandSession>(
  deps: ChatDisbandDeps<TSession>,
): ChatDisbandRuntime {
  const forget = async (chatId: string, kind: ChatGoneKind, reason: string): Promise<void> => {
    const session = deps.registry.get(chatId)
    if (session) {
      try { await session.stop(reason, { announce: false, chatGone: true }) }
      catch (e) { deps.logError('daemon.chat.disbanded_stop_failed', e) }
      deps.registry.delete(chatId)
      session.dispose()
    }
    // 绑定在排队期间、以及 stop 打断/杀进程的几秒里都可能被同名的另一个群改走，而
    // clearSessionConversationState 按群名无条件清理：stop 结束后才挑名字，清每个名字前再核对一次。
    const boundNames = [...deps.bindings].filter(([, id]) => id === chatId).map(([name]) => name)
    for (const sessionName of boundNames) {
      if (deps.bindings.get(sessionName) !== chatId) continue
      try { deps.clearSessionConversationState(sessionName, chatId) }
      catch (e) { deps.logError('daemon.chat.disbanded_cleanup_failed', e) }
    }
    try { deps.forgetChatState(chatId) }
    catch (e) { deps.logError('daemon.chat.disbanded_cleanup_failed', e) }
    if (!session && boundNames.length === 0) {
      // 与 Lodestar 无关（或已清理过）的群：只丢掉群名缓存这类按 chat 的残留。
      deps.log('daemon.chat.disbanded_ignored')
      return
    }
    try { deps.persistRecovery() }
    catch (e) { deps.logError('daemon.chat.disbanded_marker_failed', e) }
    deps.log(kind === 'left' ? 'daemon.chat.left' : 'daemon.chat.disbanded')
  }

  const forgetGoneChat = (chatId: string, kind: ChatGoneKind, opts: { locked?: boolean } = {}): Promise<void> => {
    if (!chatId) return Promise.resolve()
    const run = () => forget(chatId, kind, kind === 'left' ? '机器人已退群' : '群已解散')
    return (opts.locked ? run() : deps.runExclusive(chatId, run))
      .catch(e => deps.logError('daemon.chat.disbanded_failed', e))
  }

  const handleDisbandedEvent = (data: unknown): Promise<void> => {
    const chatId = disbandedChatId(data)
    if (!chatId) {
      deps.log('daemon.chat.disbanded_ignored')
      return Promise.resolve()
    }
    return forgetGoneChat(chatId, 'disbanded')
  }

  const reconcileDissolvedChats = async (): Promise<void> => {
    await forEachChat(new Set(deps.bindings.values()), async chatId => {
      if (await readChatState(chatId, deps) === 'dissolved') await forgetGoneChat(chatId, 'disbanded')
    })
    deps.log('daemon.chat.reconciled')
  }

  const leased = (chatId: string, name: string) =>
    deps.bindings.get(name) === chatId && deps.hasTempSessionLease(name, chatId)

  const skipTempRestore = async (chatId: string, name: string): Promise<boolean> => {
    if (!leased(chatId, name)) return false
    const state = await readChatState(chatId, deps, name)
    if (!leased(chatId, name)) return false
    if (state === 'dissolved') {
      await forgetGoneChat(chatId, 'disbanded', { locked: true })
      return true
    }
    if (state !== 'possibly-empty' || !await confirmEmpty(chatId, deps)) return false
    if (!leased(chatId, name)) return false
    deps.log('daemon.chat.empty_temp_restore_skipped')
    return true
  }

  const activeTemp = (chatId: string) => {
    const session = deps.registry.get(chatId)
    return session && leased(chatId, session.sessionName) && (session.isRunning() || session.shouldRevive())
      ? session : undefined
  }
  const checkTemp = async (chatId: string): Promise<void> => {
    const session = activeTemp(chatId)
    if (!session) return
    // 正常群的定时查询不占用消息队列。排到本群后再实时读一条成员，防止排队期间已经有人回来。
    const state = await readChatState(chatId, deps, session.sessionName)
    if (state === 'dissolved') return forgetGoneChat(chatId, 'disbanded')
    if (state !== 'possibly-empty') return
    await deps.runExclusive(chatId, async () => {
      if (activeTemp(chatId) !== session) return
      if (!await confirmEmpty(chatId, deps) || activeTemp(chatId) !== session) return
      // 群仍在，保留租约、绑定、模型和续接点。停不下来时保留进程归属，后续核对可以重试。
      await session.stop('临时群已无成员', { announce: false, chatGone: true })
      deps.registry.delete(chatId)
      session.dispose()
      deps.persistRecovery()
      deps.log('daemon.chat.empty_temp_stopped')
    })
  }

  const checkOne = (chatId: string) => checkTemp(chatId)
    .catch(error => deps.logError('daemon.chat.temp_check_failed', error))
  const handleMemberDeletedEvent = (data: unknown) => checkOne(disbandedChatId(data))
  let sweeping = false
  const reconcileTempChats = async (): Promise<void> => {
    if (sweeping) return
    sweeping = true
    try {
      await forEachChat(new Set(deps.bindings.values()), checkOne)
    } finally { sweeping = false }
  }

  return {
    handleDisbandedEvent, forgetGoneChat, reconcileDissolvedChats,
    handleMemberDeletedEvent, skipTempRestore, reconcileTempChats,
  }
}

async function forEachChat(chatIds: Set<string>, visit: (chatId: string) => Promise<void>): Promise<void> {
  const ids = chatIds.values()
  const worker = async () => { for (const id of ids) await visit(id) }
  await Promise.all(Array.from({ length: Math.min(4, chatIds.size) }, worker))
}

/** 飞书 `chat_status` 里表示群已解散的取值（`dissolved_save` 为“已解散（保留）”）。 */
const DISSOLVED_CHAT_STATUSES = new Set(['dissolved', 'dissolved_save'])
/** 群已不存在 / 已解散时 `chat.get` 的拒绝码。 */
const DISSOLVED_CHAT_CODES = new Set(['232009', '232006'])

async function bounded<T>(lookup: Promise<T>, timeoutMs = 8_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    lookup,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DOMException('chat lookup timeout', 'TimeoutError')), timeoutMs)
    }),
  ]).finally(() => { if (timer) clearTimeout(timer) })
}

/** 只信 chat.get 明确的已解散状态或拒绝码。没有权限、超时、缺字段都不能证明群没了或没人。 */
export async function readChatState(
  chatId: string, deps: ChatLookup, tempName?: string,
): Promise<'dissolved' | 'possibly-empty' | 'keep'> {
  try {
    const res = await bounded(deps.getChat(chatId), deps.timeoutMs)
    if (res.code !== 0) throw res
    const data = res.data
    if (DISSOLVED_CHAT_STATUSES.has(data?.chat_status ?? '')) return 'dissolved'
    if (tempName && data?.chat_status === 'normal' && data.name === tempName && data.user_count === '0') {
      return 'possibly-empty'
    }
  } catch (error) {
    if (DISSOLVED_CHAT_CODES.has(String(deps.errorCode(error)))) return 'dissolved'
    deps.logError('daemon.chat.lookup_failed', error)
  }
  return 'keep'
}

async function confirmEmpty(chatId: string, deps: ChatLookup): Promise<boolean> {
  try {
    const res = await bounded(deps.getMembers(chatId), deps.timeoutMs)
    if (res.code !== 0) throw res
    const data = res.data
    return data?.member_total === 0 && data.has_more === false && Array.isArray(data.items) && data.items.length === 0
  } catch (error) {
    deps.logError('daemon.chat.members_lookup_failed', error)
    return false
  }
}

// ── WT 群删除后的本地清理 ────────────────────────────────────────────────
// wt 删除 WT 群后（外部群机器人只能退群，飞书不会再推解散事件）由 Session 侧代码通知 daemon 释放该群的
// Session。Session 侧没有 daemon 的 registry，daemon 启动时在这里登记处理函数；脚本直接构造 Session
// 时没有登记，什么也不做。
type GoneChatHandler = (chatId: string, kind: ChatGoneKind, opts?: { locked?: boolean }) => Promise<void>
let goneChatHandler: GoneChatHandler | null = null

export function setGoneChatHandler(handler: GoneChatHandler | null): void {
  goneChatHandler = handler
}

/** `locked`：调用方已在该群的 actor 里，就地释放（之后再删目录），不排到自己后面。 */
export async function notifyChatGone(chatId: string, kind: ChatGoneKind, opts?: { locked?: boolean }): Promise<void> {
  if (chatId && goneChatHandler) await goneChatHandler(chatId, kind, opts)
}
