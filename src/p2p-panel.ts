/**
 * 单聊（1:1）只读面板。单聊不对应任何项目：不建 Session、不写状态、不启动进程，
 * 项目操作都留在项目群里，方便大家看到发生了什么。任何类型和内容的单聊消息都回同一张面板。
 * 面板结尾的「统计」单独分流到 token-stats/delivery.ts。「刷新」按点击人重读同一张面板，结果用飞书 toast 提示、不写在卡上：期限内读完就随
 * 点击的应答换卡并弹「刷新完成」，读得慢先弹一句、读完后原地更新；原卡更新不了就发一张新的。
 * 面板生成失败时原卡保持上次的内容，原因弹错误提示（应答已发出时改发文字），整张超时另发文字说明。同样只读。
 * 按钮绑定发出面板的单聊，转发到群里或别处的卡不能刷新（`p2pRefreshRefusal`）。
 *
 * 活跃项目只列发起人看得到的运行中会话：发起人是会话所在群的成员（实时查询），或是某个群的群主、
 * 该群正是其群名对应项目已保存绑定的群（按 chat_id 锚定，同名、撞名或改名后留下的群不算；还有别人当群主的同名群时都不算），且会话就在这个群里，
 * 或是它的 `名*` 临时群、`名[` wt 群及其临时群。群主与成员关系只在本次请求里用于比较，不缓存、不记录，
 * 日志只有固定事件名；查询失败或超时都隐藏受影响的会话，并在卡片上说明。
 * 面板不按读者所属企业区分：上面的可见规则对每个发起人（含外部联系人）都一样，各自只列看得到的项目；
 * 主机统计和全部账号额度对谁都一样显示。进程归属及入口文件名只标注读者可见的运行中项目。
 *
 * 依赖全部注入且只读（daemon 负责接线），模块本身只引用类型和纯函数，没有建会话、写状态或启动进程的途径。
 */
import type { AccountUsage } from './account-usage'
import { actionCardResponse } from './card-action'
import type { ConsolePeer } from './cards/console'
import { p2pConsoleCard, p2pTpmPreviewCard } from './cards/p2p'
import type { SessionWorkload } from './cards/task-kind'
import type { ChatOwner } from './feishu'
import { feishuErrorDetails, formatFeishuError, redactMemberIds } from './feishu-errors'
import { logDiagnostic, logError } from './log'
import type { ProcessWorkspace } from './process-details'
import { sanitizeSessionName, stripTempSuffix } from './session-name'
import type { SysInfo } from './sysinfo'
import { DEVICE_TPM_FRESH_MS, DEVICE_TPM_WAIT_MS, TpmTimeout, tpmWithin, type PanelTpm, type PanelTpmReader, type TpmSession } from './token-stats/tpm'
import type { TopProcesses } from './top-processes'

/** 单聊面板读取的运行中会话字段；`Session` 满足这个结构。 */
export interface P2pPanelSession {
  readonly sessionName: string
  readonly chatId: string
  readonly workDir: string
  peerSnapshot(): Omit<ConsolePeer, 'workload' | 'tpm'>
  workload(): Promise<SessionWorkload>
}

/** 单聊面板的全部依赖，只有读取、发消息和更新已发出的面板。 */
export interface P2pPanelDeps {
  /** 当前运行中的全部会话（daemon 的 `Session.all`），按发起人的可见性过滤后列为活跃项目。 */
  runningSessions(): readonly P2pPanelSession[]
  /** 机器人所在的群及群主（一次分页 `im.chat.list`）；到了 `deadlineAt` 中止请求、不再翻页。 */
  listChatOwners(deadlineAt: number): Promise<ChatOwner[]>
  /** 发起人当前是否在群里（实时分页 `chatMembers.get`）；期限同上。 */
  isChatMember(chatId: string, openId: string, deadlineAt: number): Promise<boolean>
  /** 会话名（项目名）已保存的群绑定；没有绑定为 null，不按缓存群名猜测。 */
  boundChatIdForSession(sessionName: string): string | null
  readAllAccountUsage(): Promise<AccountUsage[]>
  readTpm: PanelTpmReader
  readSysInfo(): Promise<SysInfo>
  readProcessDetails(processes: TopProcesses, workspaces: readonly ProcessWorkspace[]): Promise<TopProcesses>
  sendCard(chatId: string, card: object, onFailure?: (error: unknown) => void): Promise<string | null>
  sendTextRaw(chatId: string, text: string): Promise<string | null>
  /** 刷新时原地更新被点的那张面板（`message.patch`）；飞书明确拒绝时须立即抛出，调用方马上改发新面板。 */
  updateCard(messageId: string, card: object): Promise<void>
  /** 回调所在 chat 的群模式（`im.chat.get` 的 `chat_mode`，单聊为 `p2p`，没返回为 null）；只用于核对
   * 按钮还没绑定单聊的旧面板，读取失败抛出。 */
  chatMode(chatId: string): Promise<string | null>
  /** 整张面板的读取期限，缺省 `P2P_PANEL_DEADLINE_MS`。 */
  deadlineMs?: number
}

/** 点刷新的结果：原卡已原地更新、改发了一张新面板，或者都没成（已用错误提示或文字说明）。 */
export type P2pRefreshOutcome = 'updated' | 'sent' | 'failed'

/** 点刷新那次回调的应答还开着时交给它的结果：读完的面板（随应答换卡、弹成功提示），或生成失败的原因（弹错误提示）。 */
export type P2pRefreshReply = { readonly card: object; readonly updating?: true } | { readonly error: string }
/** 把结果放进点刷新那次回调的应答。兑现 true：已作为应答交出（之后才能 patch 原卡）；
 * 兑现 false：应答已按期限发出，照常原地更新或发文字。 */
export type P2pRefreshAnswer = (reply: P2pRefreshReply) => Promise<boolean>

/** 成员查询逐群发请求；同一套依赖（daemon 里所有单聊共用一套）同时最多这么多个，避免打满飞书限流。
 * 超时被放弃的读取还在路上时，下一条单聊的查询也算在里面。 */
export const P2P_MEMBERSHIP_CONCURRENCY = 4
/** 整张面板的读取期限：卡住的查询不能一直占着这个单聊的消息队列。到期后不再发起任何读取，不重试。 */
export const P2P_PANEL_DEADLINE_MS = 20_000
export const P2P_LOOKUP_FAILED_NOTE = '⚠️ 部分项目读取失败，已隐藏'
/** 刷新时整张面板没在期限内读完：不拿全是 MISS 的超时面板盖掉原卡，原卡保持上次的内容，只发这句。 */
export const P2P_REFRESH_TIMEOUT_TEXT = '⚠️ 面板刷新超时，原卡保持上次的内容，可稍后再点刷新'
/** 面板被转发到群里或别的会话后点刷新：不在那里重读谁的面板。 */
export const P2P_REFRESH_ELSEWHERE_TEXT = '单聊面板只能在单聊里刷新'
/** 旧面板（按钮没绑定单聊）的群模式查不到：无法确认是单聊就不刷新。 */
export const P2P_REFRESH_UNVERIFIED_TEXT = '无法确认这是单聊，未刷新；请在单聊里发一条消息获取新面板'
/** 点刷新后应答最多等面板这么久：飞书要求约 3 秒内应答，留出往返余量。 */
export const P2P_REFRESH_ANSWER_MS = 2_500
/** 期限内读完时随应答换卡一起弹的成功提示（toast；写在卡上的话连续刷新看不出变化）。 */
export const P2P_REFRESH_DONE_TOAST = '刷新完成'
/** 期限内没读完时的应答提示（info toast）；读完后原卡自动更新。 */
export const P2P_REFRESH_SLOW_TOAST = '面板读取较慢，读完后自动更新'
/** 超时回复之后不会自动更新（只有点刷新才重读）：额度区明确写读取超时（MISS），不能停在「加载中…」；主机区没有数据即 MISS。 */
const TIMED_OUT_USAGE: AccountUsage = { id: 'timeout', label: '额度', usage: { state: 'network', windows: [], reason: '读取超时' } }

/** `chatMembers.get` 的这几种拒绝说明群已不在或机器人已不在群里：chat_id 无效、群已解散、操作者不在群里。 */
const CHAT_GONE_CODES = new Set(['232006', '232009', '232011'])

/** `im.message.receive_v1` 的单聊消息。 */
export function isP2pMessage(message: unknown): boolean {
  return (message as { chat_type?: unknown } | null | undefined)?.chat_type === 'p2p'
}

/**
 * 刷新只在发出这张面板的单聊里执行（失败即拒绝）：按钮带着那个单聊的 `chat_id`，回调所在的 chat 必须就是它，
 * 转发到群里或别的会话里的卡一律拒绝。按钮还没绑定单聊的旧面板改为实时查回调所在 chat 的群模式，
 * 只有 `p2p` 才放行，查不到也拒绝。可以刷新时返回 null，否则返回给点击人的提示。
 */
export async function p2pRefreshRefusal(
  value: unknown, chatId: string, deps: Pick<P2pPanelDeps, 'chatMode'>,
): Promise<string | null> {
  if (!chatId) return P2P_REFRESH_ELSEWHERE_TEXT
  const bound = (value as { chat_id?: unknown } | null | undefined)?.chat_id
  if (bound !== undefined) return bound === chatId ? null : P2P_REFRESH_ELSEWHERE_TEXT
  try {
    return await deps.chatMode(chatId) === 'p2p' ? null : P2P_REFRESH_ELSEWHERE_TEXT
  } catch (error) {
    logError('p2p-panel: refresh chat check failed', error)
    return P2P_REFRESH_UNVERIFIED_TEXT
  }
}

/** 发起人当群主、并且就是其群名对应项目已保存绑定的那个群。 */
export interface AnchoredGroup {
  readonly chatId: string
  /** 群名按会话名规则转换后的结果。 */
  readonly sessionName: string
}

/**
 * 纯函数：发起人当群主的群里，只保留「群名转成的会话名已保存的绑定正是这个群」的群，
 * 同名、撞名（`foo bar`/`foo.bar`、假名、截断）或改名后留下的群都不算。`boundChatIdForSession`
 * 只能给已保存的绑定，不能按缓存群名猜测。原群没有运行中的会话时，自建的同名群发 `bind` 就能接管绑定
 * （`chat-binding.ts`），所以机器人所在的群里还有别人当群主、转成同一会话名的群时，谁都不按群主锚定，只看成员关系。
 */
export function anchoredOwnedGroups(
  groups: readonly ChatOwner[],
  requesterOpenId: string,
  boundChatIdForSession: (sessionName: string) => string | null,
): AnchoredGroup[] {
  if (!requesterOpenId) return []
  const ownedByOthers = new Set(groups.filter(group => group.ownerOpenId !== requesterOpenId).map(group => sanitizeSessionName(group.name)))
  return groups.flatMap(group => {
    if (group.ownerOpenId !== requesterOpenId) return []
    const sessionName = sanitizeSessionName(group.name)
    return sessionName && !ownedByOthers.has(sessionName) && boundChatIdForSession(sessionName) === group.chatId
      ? [{ chatId: group.chatId, sessionName }] : []
  })
}

/** 群派生的会话名：`<群>*…` 临时群、`<群>[…` wt 群及其临时群。`foo-bar` 不属于 `foo`。 */
export function isDerivedSessionName(sessionName: string, groupSessionName: string): boolean {
  return groupSessionName !== ''
    && (sessionName.startsWith(`${groupSessionName}*`) || sessionName.startsWith(`${groupSessionName}[`))
}

/**
 * 单聊可见性（纯函数）：发起人是会话所在群的成员；或者经锚定的自有群 G 可见——同名会话还须就在 G 里，
 * `G*…`、`G[…` 会话经 G 可见。
 */
export function p2pSessionVisible(
  session: { readonly sessionName: string; readonly chatId: string },
  anchoredGroups: readonly AnchoredGroup[],
  member: boolean,
): boolean {
  if (member) return true
  return anchoredGroups.some(group => session.sessionName === group.sessionName
    ? session.chatId === group.chatId
    : isDerivedSessionName(session.sessionName, group.sessionName))
}

function chatGone(error: unknown): boolean {
  return CHAT_GONE_CODES.has(String(feishuErrorDetails(error).code ?? ''))
}

/** 一次面板构建的期限：`at` 交给飞书查询当截止时间，`signal` 在回复已定（超时或完成）时中止。 */
export interface PanelDeadline {
  readonly at: number
  readonly signal: AbortSignal
}

/** 期限已到：放弃的构建不再发起读取，手里的数据随之丢弃。 */
class PanelDeadlineExpired extends Error {
  constructor() {
    super('p2p panel deadline expired')
    this.name = 'PanelDeadlineExpired'
  }
}

function checkDeadline(deadline: PanelDeadline): void {
  if (deadline.signal.aborted) throw new PanelDeadlineExpired()
}

interface MembershipSlots {
  active: number
  readonly waiters: Set<() => void>
}

/** 按依赖对象记的成员查询名额，只计数、不存任何 ID。 */
const membershipSlots = new WeakMap<object, MembershipSlots>()

/** 等一个成员查询名额；期限到了就不再等，返回 null。拿到的名额必须调用返回的函数释放。 */
async function acquireMembershipSlot(deps: object, signal: AbortSignal): Promise<(() => void) | null> {
  let slots = membershipSlots.get(deps)
  if (!slots) membershipSlots.set(deps, slots = { active: 0, waiters: new Set() })
  const shared = slots
  while (shared.active >= P2P_MEMBERSHIP_CONCURRENCY) {
    if (signal.aborted) return null
    await new Promise<void>(resolve => {
      const wake = (): void => {
        shared.waiters.delete(wake)
        signal.removeEventListener('abort', wake)
        resolve()
      }
      shared.waiters.add(wake)
      signal.addEventListener('abort', wake, { once: true })
    })
  }
  if (signal.aborted) return null
  shared.active++
  let released = false
  return () => {
    if (released) return
    released = true
    shared.active--
    // 全部叫醒，各自重新检查名额；没抢到的继续等。
    for (const wake of [...shared.waiters]) wake()
  }
}

/** 最多 `limit` 个并发依次处理；期限到了不再取下一个。`run` 自己处理错误。 */
async function forEachWithLimit<T>(
  items: readonly T[], limit: number, signal: AbortSignal, run: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  const worker = async (): Promise<void> => {
    while (!signal.aborted && next < items.length) await run(items[next++])
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

/** 发起人可见的会话（保持原顺序）。查询失败时受影响的会话按不可见处理，`failed` 为 true；期限到了直接抛出。 */
async function visibleSessions(
  running: readonly P2pPanelSession[],
  requesterOpenId: string,
  deps: P2pPanelDeps,
  deadline: PanelDeadline,
): Promise<{ sessions: P2pPanelSession[]; failed: boolean }> {
  if (running.length === 0) return { sessions: [], failed: false }
  // 不知道发起人就无从比较，全部隐藏。
  if (!requesterOpenId) return { sessions: [], failed: true }
  let failed = false
  let owned: AnchoredGroup[] = []
  checkDeadline(deadline)
  try {
    const groups = await deps.listChatOwners(deadline.at)
    checkDeadline(deadline)
    owned = anchoredOwnedGroups(groups, requesterOpenId, deps.boundChatIdForSession)
  } catch (error) {
    if (deadline.signal.aborted) throw new PanelDeadlineExpired()
    // 群主列表读不到时，仍按成员关系逐个判断。
    failed = true
    logError('p2p-panel: chat owner lookup failed', error)
  }
  const visible = new Set<P2pPanelSession>()
  const unresolved: P2pPanelSession[] = []
  for (const session of running) {
    if (p2pSessionVisible(session, owned, false)) visible.add(session)
    else unresolved.push(session)
  }
  await forEachWithLimit(unresolved, P2P_MEMBERSHIP_CONCURRENCY, deadline.signal, async session => {
    const release = await acquireMembershipSlot(deps, deadline.signal)
    if (!release) return
    try {
      if (deadline.signal.aborted) return
      const member = await deps.isChatMember(session.chatId, requesterOpenId, deadline.at)
      if (member && !deadline.signal.aborted) visible.add(session)
    } catch (error) {
      // 期限已到，或群已无效、已解散、机器人已不在群里（确定不是成员）：都不算查询失败。
      if (deadline.signal.aborted || chatGone(error)) return
      failed = true
      logError('p2p-panel: membership lookup failed', error)
    } finally {
      release()
    }
  })
  checkDeadline(deadline)
  return { sessions: running.filter(session => visible.has(session)), failed }
}

async function readAccountUsage(deps: P2pPanelDeps): Promise<AccountUsage[]> {
  try {
    return await deps.readAllAccountUsage()
  } catch (error) {
    logError('p2p-panel: account usage read failed', error)
    const reason = error instanceof Error ? error.message : String(error)
    return [{ id: 'error', label: '额度', usage: { state: 'network', windows: [], reason } }]
  }
}

async function readHost(deps: P2pPanelDeps): Promise<SysInfo | undefined> {
  try {
    return await deps.readSysInfo()
  } catch (error) {
    // 主机区按缺失渲染为 MISS。
    logError('p2p-panel: sysinfo read failed', error)
    return undefined
  }
}

interface TpmRead {
  value: PanelTpm | null
  pending?: Promise<PanelTpm | null>
}

function waitingForTpm(value: PanelTpm | null, job: Promise<PanelTpm | null>): TpmRead {
  const reading: TpmRead = { value }
  // 其他信息还没读完时，若这次扫描已经结束，首张卡直接使用新结果。
  reading.pending = job.catch(error => {
    logError('p2p-panel: deferred TPM read failed', error)
    return null
  }).then(result => {
    reading.value = result
    reading.pending = undefined
    return result
  })
  return reading
}

/** 原生历史可能需要几十秒。先交出面板，保留同一笔读取，不能在补写时再开一次扫描。 */
async function readTpm(deps: P2pPanelDeps, running: readonly TpmSession[], deadline: PanelDeadline,
  refresh: boolean): Promise<TpmRead> {
  let job: Promise<PanelTpm | null> | undefined
  let cached: PanelTpm | null = null
  try { cached = deps.readTpm.cached?.(running) ?? null }
  catch (error) { logError('p2p-panel: TPM snapshot unavailable', error) }
  if (!refresh && cached && cached.sessions.size === running.length && !cached.device.partial &&
    Date.now() - cached.device.asOf <= DEVICE_TPM_FRESH_MS) return { value: cached }
  try {
    const timeout = Math.min(DEVICE_TPM_WAIT_MS, Math.max(0, (deadline.at - Date.now()) * 0.75))
    const scan = deps.readTpm(running)
    if (cached) return waitingForTpm(cached, scan)
    job = scan
    const value = await tpmWithin(() => scan, timeout)
    return { value }
  } catch (error) {
    if (job && error instanceof TpmTimeout) {
      logDiagnostic('p2p-panel: TPM still running')
      return waitingForTpm(null, job)
    }
    logError('p2p-panel: TPM read failed', error)
    return { value: null }
  }
}

/** 基础采样可以提前开始，进程归属等可见性确定后再查。补充信息失败不影响已读到的排名。 */
async function describeHost(
  info: SysInfo | undefined, running: readonly P2pPanelSession[], visible: readonly P2pPanelSession[], deps: P2pPanelDeps,
): Promise<SysInfo | undefined> {
  if (!info || (!info.processes.cpu?.length && !info.processes.mem?.length)) return info
  try {
    const allowed = new Set(visible)
    const workspaces = running.map(session => ({
      dir: session.workDir,
      name: allowed.has(session) ? stripTempSuffix(session.sessionName) : null,
    }))
    return { ...info, processes: await deps.readProcessDetails(info.processes, workspaces) }
  } catch (error) {
    logError('p2p-panel: process details read failed', error)
    return info
  }
}

/** 不会中止的期限，只给飞书查询一个截止时间；`replyP2pPanel` 用自己的期限。 */
function openDeadline(deps: P2pPanelDeps): PanelDeadline {
  return { at: Date.now() + (deps.deadlineMs ?? P2P_PANEL_DEADLINE_MS), signal: new AbortController().signal }
}

/** 单聊面板卡片：只列发起人看得到的项目，进程的项目与脚本说明也遵循同一范围。
 * `chatId` 是面板要发往的单聊，两个按钮绑定它。期限到了在下一个检查点抛出，不再发起读取。 */
export async function buildP2pPanelCard(
  requesterOpenId: string,
  deps: P2pPanelDeps,
  deadline: PanelDeadline = openDeadline(deps),
  chatId?: string,
): Promise<object> {
  return (await buildPanel(requesterOpenId, deps, deadline, chatId)).card
}

interface ReadyPanel {
  readonly kind: 'card'
  readonly card: object
  readonly pending?: Promise<PanelTpm | null>
  readonly remaining?: Promise<ReadyPanel>
  readonly repaint?: (result: PanelTpm | null, deadline: PanelDeadline) => Promise<ReadyPanel>
}

async function buildPanel(requesterOpenId: string, deps: P2pPanelDeps, deadline: PanelDeadline,
  chatId?: string, preview?: (reading: TpmRead) => void, refresh = false): Promise<ReadyPanel> {
  // 主机信息要采样半秒左右，又与读者看得到哪些项目无关：和项目查询同时开始，面板不用为它多等。
  const host = readHost(deps)
  const running = deps.runningSessions()
  const throughput = readTpm(deps, running, deadline, refresh)
  if (preview) void throughput.then(preview)
  const { sessions, failed } = await visibleSessions(running, requesterOpenId, deps, deadline)
  checkDeadline(deadline)
  const [workloads, accountUsages, sysinfo, { value: tpm, pending }] = await Promise.all([
    Promise.all(sessions.map(session => session.workload())),
    readAccountUsage(deps),
    host.then(info => {
      checkDeadline(deadline)
      return describeHost(info, running, sessions, deps)
    }),
    throughput,
  ])
  checkDeadline(deadline)
  const rows = new Map(sessions.map((session, index) => [session, {
    chatId: session.chatId, name: session.sessionName, peer: { ...session.peerSnapshot(), workload: workloads[index] },
  }]))
  const render = (visible: P2pPanelSession[], result: PanelTpm | null, updating: boolean, hidden: boolean) => p2pConsoleCard({
    peers: visible.map(session => {
      const reading = result?.sessions.get(session)
      return { ...rows.get(session)!.peer, tpm: updating ? reading ? { ...reading, previous: true } : 'pending' : reading ?? null }
    }),
    accountUsages,
    tpm: result?.device ?? (updating ? 'pending' : null),
    updatingTpm: updating && !!result,
    // 可见性发生变化后，旧的进程说明可能包含已不可见的项目名。
    sysinfo: visible.length === sessions.length ? sysinfo : withoutProcessDetails(sysinfo),
    ...(failed || hidden ? { notice: P2P_LOOKUP_FAILED_NOTE } : {}),
    ...(chatId ? { chatId } : {}),
  })
  const card = render(sessions, tpm, !!pending, false)
  if (!pending) return { kind: 'card', card }
  // 延迟补写只更新 TPM，不再次采集主机、额度和后台进程。原卡出现过的会话也要重新核对，
  // 已停止、换群、改名和已不可见的行均不能带回；新项目由下一次显式刷新加入。
  return { kind: 'card', card, pending, repaint: async (result, nextDeadline) => {
    const current = new Set(deps.runningSessions())
    const eligible = sessions.filter(s => current.has(s) && s.chatId === rows.get(s)!.chatId && s.sessionName === rows.get(s)!.name)
    const visible = await visibleSessions(eligible, requesterOpenId, deps, nextDeadline)
    checkDeadline(nextDeadline)
    return { kind: 'card', card: render(visible.sessions, result, false, visible.failed) }
  } }
}

function withoutProcessDetails(info?: SysInfo): SysInfo | undefined {
  if (!info) return
  const { cpu, mem } = info.processes
  const strip = (rows: TopProcesses['cpu']) => rows?.map(row => ({ ...row, detail: undefined })) ?? null
  return { ...info, processes: { ...info.processes, cpu: strip(cpu), mem: strip(mem) } }
}

/** 一次面板生成的结果：读完的面板（可含部分查询失败的提示）、整张超时，或生成失败及要发给发起人的说明。 */
type ComposedPanel =
  | ReadyPanel
  | { readonly kind: 'timeout' }
  | { readonly kind: 'failed'; readonly text: string }

/** 超时回复：全部隐藏，额度区写读取超时、主机区 MISS。 */
function timedOutPanelCard(chatId: string): object {
  return p2pConsoleCard({ peers: [], accountUsages: [TIMED_OUT_USAGE], notice: `${P2P_LOOKUP_FAILED_NOTE}：读取超时`, chatId })
}

/**
 * 按期限生成一张要发给发起人的面板。整张面板超过期限就中止仍在进行的构建：它不再发起读取，
 * 迟到的结果和错误都丢弃。生成失败时得到要发给发起人的文字说明（原因已脱敏）。
 */
async function composeP2pPanel(deps: P2pPanelDeps,
  build: (deadline: PanelDeadline) => Promise<ReadyPanel>): Promise<ComposedPanel> {
  const deadlineMs = deps.deadlineMs ?? P2P_PANEL_DEADLINE_MS
  const controller = new AbortController()
  const deadline: PanelDeadline = { at: Date.now() + deadlineMs, signal: controller.signal }
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<null>(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(null)
    }, deadlineMs)
  })
  let panel: ReadyPanel | null = null
  let buildFailure: { error: unknown } | null = null
  try {
    panel = await Promise.race([build(deadline), expired])
  } catch (error) {
    // 期限到了才失败的构建按超时处理；其余是真实的生成失败。
    if (!controller.signal.aborted) buildFailure = { error }
  } finally {
    clearTimeout(timer)
    // 回复已定：还在进行的读取一律停下，不再发起新的查询。
    controller.abort()
  }
  if (buildFailure) {
    logError('p2p-panel: build failed', buildFailure.error)
    const { error } = buildFailure
    return { kind: 'failed', text: `❌ 面板生成失败：${redactMemberIds(error instanceof Error ? error.message : String(error))}` }
  }
  if (panel === null) {
    logDiagnostic('p2p-panel: build timed out')
    return { kind: 'timeout' }
  }
  return panel
}

/** 成员查询或主机采样不能让已就绪的 TPM 再等 20 秒。同一次完整构建继续使用原期限，
 * 不发起第二轮读取。后续只更新这条消息，刷新时同样适用。 */
async function firstPanel(chatId: string, reader: string, deps: P2pPanelDeps, refresh = false): Promise<ComposedPanel> {
  let reading: TpmRead | undefined
  const full = composeP2pPanel(deps, deadline => buildPanel(reader, deps, deadline, chatId, result => { reading = result }, refresh))
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const ready = await Promise.race([full, new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), DEVICE_TPM_WAIT_MS)
    })])
    if (ready) return ready
    if (!reading?.value && !reading?.pending) return full
    const initial = reading
    return {
      kind: 'card', card: p2pTpmPreviewCard(chatId, initial.value?.device ?? null, !!initial.pending),
      remaining: full.then(panel => panel.kind === 'card' ? panel : {
        kind: 'card', card: p2pTpmPreviewCard(chatId, initial.value?.device ?? null, !!initial.pending, true),
        pending: initial.pending,
      }),
    }
  } finally { clearTimeout(timer) }
}

/** 发一张新面板。卡片发不出去时改发纯文本，附飞书诊断并去掉成员 ID。 */
async function sendPanelCard(chatId: string, card: object, deps: P2pPanelDeps): Promise<string | null> {
  let failure: unknown
  let messageId: string | null = null
  try {
    messageId = await deps.sendCard(chatId, card, error => { failure = error })
  } catch (error) {
    failure = error
  }
  if (messageId) return messageId
  await deps.sendTextRaw(chatId, redactMemberIds(`❌ 面板发送失败\n${formatFeishuError(failure)}`))
  return null
}

interface LateUpdate { writing?: Promise<void> }
const lateUpdates = new WeakMap<P2pPanelDeps, Map<string, LateUpdate>>()
const TPM_FOLLOWUP_WAIT_MS = 5 * 60_000

/** 同一张卡若被手动刷新，丢弃旧的计算。已经在途的旧 patch 必须先落定，新卡最后写。 */
function supersedeLateUpdate(deps: P2pPanelDeps, messageId: string): Promise<void> | undefined {
  const updates = lateUpdates.get(deps)
  const previous = updates?.get(messageId)
  updates?.delete(messageId)
  return previous?.writing
}

/** 仅补写成功发出的卡。先接上其余信息，再按需要接上原扫描的最终数值，每种最多一次。 */
function followTpm(chatId: string, messageId: string, deps: P2pPanelDeps, first: ReadyPanel): void {
  if (!first.pending && !first.remaining) return
  const updates = lateUpdates.get(deps) ?? new Map<string, LateUpdate>()
  lateUpdates.set(deps, updates)
  const current: LateUpdate = {}
  updates.set(messageId, current)
  const active = () => updates.get(messageId) === current
  const patch = async (panel: ComposedPanel) => {
    if (!active()) return
    if (panel.kind === 'card') {
      try {
        current.writing = deps.updateCard(messageId, panel.card)
        await current.writing
        return true
      } catch (error) { logError('p2p-panel: deferred TPM update failed', error) }
    }
    if (active()) await deps.sendTextRaw(chatId, '⚠️ TPM 自动更新失败，请重新打开单聊面板')
    return false
  }
  const update = async () => {
    const full = first.remaining ? await first.remaining : first
    if (first.remaining && !await patch(full)) return
    const pending = full.pending
    if (!pending || !active()) return
    const value = await tpmWithin(() => pending, TPM_FOLLOWUP_WAIT_MS, true).catch(error => {
      logError('p2p-panel: deferred TPM read failed', error)
      return null
    })
    if (!active()) return
    const repaint = full.repaint
    if (repaint) await patch(await composeP2pPanel(deps, deadline => repaint(value, deadline)))
    else await patch({ kind: 'card', card: p2pTpmPreviewCard(chatId, value?.device ?? null, false, true) })
  }
  void update().catch(error => logError('p2p-panel: deferred panel failed', error)).finally(() => {
    if (active()) updates.delete(messageId)
  })
}

/**
 * 回复一条单聊消息：只发一张只读面板。超时按全部隐藏回复；卡片发不出去时改发纯文本，附飞书诊断并去掉成员 ID。
 * 生成失败或超时都附上原因（已脱敏）。
 */
export async function replyP2pPanel(
  chatId: string,
  requesterOpenId: string,
  deps: P2pPanelDeps,
): Promise<void> {
  const panel = await firstPanel(chatId, requesterOpenId, deps)
  if (panel.kind === 'failed') {
    await deps.sendTextRaw(chatId, panel.text)
    return
  }
  const id = await sendPanelCard(chatId, panel.kind === 'card' ? panel.card : timedOutPanelCard(chatId), deps)
  if (id && panel.kind === 'card') followTpm(chatId, id, deps, panel)
}

/** 点刷新那次回调的应答：读完的面板立即换卡并弹「刷新完成」，卡片与提示一起出现；失败原因弹错误提示。 */
export function p2pRefreshResponse(reply: P2pRefreshReply): object {
  return 'card' in reply
    ? { toast: reply.updating ? { type: 'info', content: 'TPM 正在更新' } : { type: 'success', content: P2P_REFRESH_DONE_TOAST },
      ...actionCardResponse(reply.card) }
    : { toast: { type: 'error', content: reply.error } }
}

/**
 * 面板结尾的「刷新」：按点击人重新生成同一张面板（可见规则与期限都与回复消息相同）。点击的回调应答还开着时
 * （`answer`；daemon 最多等 `P2P_REFRESH_ANSWER_MS`），读完的面板随应答立即换卡并弹「刷新完成」，
 * 生成失败的原因弹错误提示、不再另发文字。应答已按期限发出（读得慢）时，读完了原地更新被点的卡，
 * 生成失败或整张超时原卡保持上次的内容（不拿全是 MISS 的超时面板盖掉它），只发文字说明。
 * 读完后总要 patch 一次被点的卡：应答换卡之后这次写入的是同一张卡，飞书不回报应答里的卡是否换上，靠它确认；
 * 更新不了（消息超过 14 天、已撤回、飞书拒绝或瞬态错误重试用尽）就发一张新面板，新面板也发不出去时改发纯文本。
 * 与回复一样只读：不建会话、不写状态，原因只进日志的固定事件名。
 */
export async function refreshP2pPanel(
  chatId: string,
  messageId: string,
  requesterOpenId: string,
  deps: P2pPanelDeps,
  answer: P2pRefreshAnswer = async () => false,
): Promise<P2pRefreshOutcome> {
  const panel = await firstPanel(chatId, requesterOpenId, deps, true)
  if (panel.kind === 'failed' && await answer({ error: panel.text })) return 'failed'
  if (panel.kind !== 'card') {
    await deps.sendTextRaw(chatId, panel.kind === 'failed' ? panel.text : P2P_REFRESH_TIMEOUT_TEXT)
    return 'failed'
  }
  const earlier = supersedeLateUpdate(deps, messageId)
  await answer(panel.pending || panel.remaining ? { card: panel.card, updating: true } : { card: panel.card })
  // daemon 的 admission 已拒绝缺 message_id 的回调；这里只防直接调用时拿空 ID 去更新。
  if (messageId) {
    try {
      // 旧写入的故障由原任务处理，不能阻止本次刷新写入。
      if (earlier) await earlier.catch(() => {})
      await deps.updateCard(messageId, panel.card)
      followTpm(chatId, messageId, deps, panel)
      return 'updated'
    } catch (error) {
      logError('p2p-panel: refresh update failed', error)
    }
  }
  const id = await sendPanelCard(chatId, panel.card, deps)
  if (!id) return 'failed'
  followTpm(chatId, id, deps, panel)
  return 'sent'
}
