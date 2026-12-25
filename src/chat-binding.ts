/**
 * 群名绑定（会话名 → chat_id，`feishu.bindSessionToChat`）的改绑规则与 `bind` 接管命令。daemon.ts 导入即启动服务，
 * 判定放在这里注入依赖单测，daemon 只做接线（同 `p2p-panel.ts`、`chat-disband.ts`）。
 *
 * 群名就是项目：规范化后同名的群共用一个会话名，续接点、模型选择、turns 与群名绑定都按会话名保存；绑定还决定单聊面板的
 * 群主锚定、云空间主群目录（WT/临时群的大文件也进这里）与重启恢复的目标群。所以绑定不跟着最近发言的群走：消息所在群与
 * 已保存的绑定群不同时，先确认原群是否仍是活的同名群——本 daemon 里别的群有该会话名的运行中会话即视为活，否则实时读一次
 * 原群（群在、规范化群名仍相同、机器人仍在群里）。仍是活的同名群就不改绑、不执行这条消息，在本群说明冲突与处理办法；
 * 原群已解散、chat_id 无效、机器人已不在群里、已改名，或还没有绑定，照常改绑（改名、解散后重建、弃用旧群后新建同名群
 * 不受影响）；读取失败同样不改绑、不执行（失败即拒绝）。只有绑定将要改变时才读。临时群（`名*备注`）、WT 群（`名[分支]`）
 * 按各自的会话名同样处理。
 *
 * `bind` 让本群显式接管绑定：别的群仍有该会话名的运行中会话时拒绝（先在那里 kill），btw/fk 为别的群登记的临时会话名
 * 不能接管。接管在原群的串行队列里提交（与原群的消息、卡片操作互斥），退役原群已停止的 Session（旧卡片不能再把它启动），
 * 并在原群留一句说明。进原群队列的等待有上限：两个群互相 `bind` 对方的名字时，各自占着本群队列等对方，没有上限就永远卡住。
 * 提示文案不带 chat_id 或成员 ID，日志只记固定字面量。
 */
import { feishuErrorDetails, redactMemberIds } from './feishu-errors'
import { sanitizeSessionName } from './session-name'

/** 改绑规则读取的 Session 字段；`Session` 满足这个结构。 */
export interface ChatBindingSession {
  readonly sessionName: string
  readonly chatId: string
  isRunning(): boolean
  dispose(): void
}

/** 实时读到的原绑定群。 */
export interface BoundChatRead {
  /** 实时群名；飞书没返回为 null。 */
  readonly name: string | null
  /** `chat_status`；没返回为 null。 */
  readonly status: string | null
}

export interface ChatBindingDeps<TSession extends ChatBindingSession> {
  /** daemon 的 Session registry（key = chat_id）。 */
  registry: {
    get(chatId: string): TSession | undefined
    delete(chatId: string): unknown
    values(): Iterable<TSession>
  }
  /** 已保存的群名绑定（`feishu.boundChatIdForSession`），不按缓存群名猜测。 */
  boundChatIdForSession(sessionName: string): string | null
  bindSessionToChat(sessionName: string, chatId: string): void
  /** 实时读原绑定群的群名与群状态，并确认机器人仍在群里（`feishu.readBoundChat`）；失败原样抛出。 */
  readChat(chatId: string): Promise<BoundChatRead>
  /** btw/fk 建群时为该临时会话名登记的群；没有为 null。 */
  tempLeaseChatId(sessionName: string): string | null
  /** 与该群的消息、卡片操作串行（daemon 的 `runInChat`）；限时内没轮到就抛错，任务不再执行。 */
  runExclusive<T>(chatId: string, task: () => Promise<T>): Promise<T>
  sendText(chatId: string, text: string): Promise<unknown>
  /** 刷新 alive marker。 */
  persistRecovery(): void
  log(event: string): void
  logError(event: string, error: unknown): void
}

export interface ChatBindingRuntime {
  /**
   * 群消息入口，在建 Session、记录活跃时间和执行任何命令之前调用。`bind` 命令或改绑被拒时已在本群回复，返回 false，
   * 这条消息不再执行；否则本群就是该会话名的绑定群，返回 true。
   */
  admit(chatId: string, sessionName: string, commandText: string): Promise<boolean>
}

/** 群内命令：本群接管群名绑定。与其他裸词命令一样精确匹配、不区分大小写。 */
export const BIND_COMMAND = /^bind$/i

/** 这几种拒绝说明原群已不在或机器人已不在群里：chat_id 无效、群已解散、操作者不在群里（与单聊面板同一分类）。 */
const CHAT_GONE_CODES = new Set(['232006', '232009', '232011'])
/** `chat_status` 里表示群已解散的取值（`dissolved_save` 为“已解散（保留）”）。 */
const DISSOLVED_STATUSES = new Set(['dissolved', 'dissolved_save'])
/** 读原群期间绑定又被改走时重新判断的次数上限；用完仍在变就拒绝本条，请用户重试。 */
const MAX_ATTEMPTS = 3

export function conflictText(sessionName: string, running: boolean): string {
  return `⚠️ 群名冲突：「${sessionName}」已绑定另一个同名群${running ? '（那个群的会话正在运行）' : ''}，本条消息未执行。`
    + '同一个名字同一时间只能由一个群使用：会话记录、模型设置、云空间目录和重启恢复都跟着绑定群。\n'
    + `可以：① 给本群改个名字；② 把另一个群解散或改名后，在本群重新发送；③ 在本群发送 bind 接管「${sessionName}」`
    + '（另一个群有会话在运行时须先在那里 kill）。'
}

export function unverifiedText(sessionName: string, reason: string): string {
  return `❌ 无法确认另一个同名群是否仍在使用「${sessionName}」：${reason}。本条消息未执行，绑定未改变，请稍后重试。`
}

export function takenOverNoticeText(sessionName: string): string {
  return `⚠️ 另一个同名群已发送 bind 接管「${sessionName}」：本群之后的消息不再执行。`
    + '需要收回时在本群发送 bind（另一个群有会话在运行时须先在那里 kill）。'
}

function reasonOf(error: unknown): string {
  // 留在群里：去掉飞书回显的成员 ID；读群请求的标签本身不带 chat_id，上游原文万一回显也去掉。
  return redactMemberIds(error instanceof Error ? error.message : String(error)).replace(/\boc_[0-9a-z]{8,}\b/gi, '…')
}

export function createChatBindingRuntime<TSession extends ChatBindingSession>(
  deps: ChatBindingDeps<TSession>,
): ChatBindingRuntime {
  /** 本 daemon 里除 `chatId` 之外是否还有该会话名的运行中会话（含已改名、会话仍在运行的原群）。 */
  const runningElsewhere = (sessionName: string, chatId: string): boolean => {
    for (const session of deps.registry.values()) {
      if (session.chatId !== chatId && session.sessionName === sessionName && session.isRunning()) return true
    }
    return false
  }

  /** 实时读原绑定群：仍是活的同名群为 true；群已不在、机器人已不在群里、已解散或已改名为 false；其他失败抛出。 */
  const stillSameNameGroup = async (bound: string, sessionName: string): Promise<boolean> => {
    let chat: BoundChatRead
    try { chat = await deps.readChat(bound) }
    catch (error) {
      if (CHAT_GONE_CODES.has(String(feishuErrorDetails(error).code ?? ''))) return false
      throw error
    }
    if (chat.status !== null && DISSOLVED_STATUSES.has(chat.status)) return false
    // 群名都读不到就无从比较：按读取失败处理，不改绑。
    if (chat.name === null) throw new Error('飞书未返回群名（MISS）')
    return sanitizeSessionName(chat.name) === sessionName
  }

  /** 普通消息的改绑判定：返回要回给本群的拒绝说明；null 表示本群已是绑定群，照常执行。 */
  const check = async (chatId: string, sessionName: string): Promise<string | null> => {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const bound = deps.boundChatIdForSession(sessionName)
      if (bound === chatId) return null
      if (runningElsewhere(sessionName, chatId)) {
        deps.log('chat-binding: conflict rejected')
        return conflictText(sessionName, true)
      }
      if (!bound) {
        deps.bindSessionToChat(sessionName, chatId)
        return null
      }
      let alive: boolean
      try { alive = await stillSameNameGroup(bound, sessionName) }
      catch (error) {
        deps.logError('chat-binding: bound chat read failed', error)
        return unverifiedText(sessionName, reasonOf(error))
      }
      if (alive) {
        deps.log('chat-binding: conflict rejected')
        return conflictText(sessionName, false)
      }
      // 原群已不是活的同名群。读的这段时间里绑定被改走或有会话跑起来，就重新判断，不覆盖别人的绑定。
      if (deps.boundChatIdForSession(sessionName) === bound && !runningElsewhere(sessionName, chatId)) {
        deps.bindSessionToChat(sessionName, chatId)
        deps.log('chat-binding: rebound')
        return null
      }
    }
    deps.log('chat-binding: binding kept changing')
    return unverifiedText(sessionName, '绑定正在变化')
  }

  /** `bind`：返回要回给本群的结果说明。 */
  const takeOver = async (chatId: string, sessionName: string): Promise<string> => {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const leased = deps.tempLeaseChatId(sessionName)
      if (leased !== null && leased !== chatId) {
        return `❌ 「${sessionName}」是 btw/fk 为另一个群登记的临时会话，不能接管；请给本群改个名字。`
      }
      const bound = deps.boundChatIdForSession(sessionName)
      if (bound === chatId) return `⚪ 本群已绑定「${sessionName}」，无需接管。`
      const runningText = `❌ 另一个群里「${sessionName}」的会话仍在运行，未接管。请先在那个群发送 kill 结束会话，再在本群发送 bind。`
      if (runningElsewhere(sessionName, chatId)) return runningText
      if (!bound) {
        deps.bindSessionToChat(sessionName, chatId)
        deps.log('chat-binding: bound by command')
        return `✅ 本群已绑定「${sessionName}」。`
      }
      // 在原群的队列里提交：原群排在前面的消息或卡片操作（例如正在启动会话）先跑完，提交时再核对一次。
      let outcome: 'changed' | 'running' | 'taken'
      try {
        outcome = await deps.runExclusive(bound, async () => {
          if (deps.boundChatIdForSession(sessionName) !== bound) return 'changed' as const
          if (runningElsewhere(sessionName, chatId)) return 'running' as const
          deps.bindSessionToChat(sessionName, chatId)
          // 原群已停止的 Session 退役：它的旧卡片（历史会话、模型面板等）不能再在原群把同一会话启动起来。
          const previous = deps.registry.get(bound)
          if (previous && previous.sessionName === sessionName && !previous.isRunning()) {
            previous.dispose()
            deps.registry.delete(bound)
            try { deps.persistRecovery() }
            catch (error) { deps.logError('chat-binding: recovery marker write failed', error) }
          }
          return 'taken' as const
        })
      } catch (error) {
        deps.logError('chat-binding: takeover not committed', error)
        return `❌ 没有接管「${sessionName}」：${reasonOf(error)}`
      }
      if (outcome === 'changed') continue
      if (outcome === 'running') return runningText
      deps.log('chat-binding: taken over')
      void deps.sendText(bound, takenOverNoticeText(sessionName))
        .catch(error => deps.logError('chat-binding: takeover notice failed', error))
      return `✅ 本群已接管「${sessionName}」：之后本群的消息照常执行，原来绑定的同名群再发消息会被拒绝并提示。`
    }
    deps.log('chat-binding: binding kept changing')
    return `❌ 「${sessionName}」的绑定正在变化，未接管，请稍后重试。`
  }

  const admit = async (chatId: string, sessionName: string, commandText: string): Promise<boolean> => {
    if (BIND_COMMAND.test(commandText.trim())) {
      await deps.sendText(chatId, await takeOver(chatId, sessionName))
      return false
    }
    const refusal = await check(chatId, sessionName)
    if (refusal === null) return true
    await deps.sendText(chatId, refusal)
    return false
  }

  return { admit }
}
