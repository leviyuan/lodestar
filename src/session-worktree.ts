import type { Session } from './session'
import type { AgentProvider } from './agent-process'
import { channelInstructions } from './instructions'
import * as cards from './cards'
import { notifyChatGone } from './chat-disband'
import * as feishu from './feishu'
import { formatFeishuError, redactMemberIds } from './feishu-errors'
import { logError } from './log'
import { INTERNAL_REQUESTER, type RequesterTenant } from './requester-tenant'
import * as worktree from './worktree'
import { messageOf, type WorktreeActionResult } from './session-util'
import { newGroupFields, type NewGroupFields } from './session-group-owner'

export function worktreeProjectName(s: Session): string {
  return feishu.mainSessionName(s.sessionName)
}

export function worktreeProjectDir(s: Session): string {
  return feishu.resolveProjectDir(worktreeProjectName(s))
}

export function worktreeSessionDir(s: Session): string {
  return feishu.resolveProjectDir(s.sessionName)
}

export function spawnDeveloperInstructions(s: Session, userMessageTool?: string | null): string {
  const base = channelInstructions(s.currentProvider(), userMessageTool)
  const extra = worktreeExtraInstruction(s)
  return extra ? `${base}\n${extra}` : base
}

/** Delegated agents do not write directly to the Feishu channel, so they must
 * not inherit channel marker protocols. Worktree-specific project policy still
 * applies and is the only host-appended instruction. */
export function delegatedAgentDeveloperInstructions(s: Session, _provider: AgentProvider): string {
  return worktreeExtraInstruction(s) ?? ''
}

/** 启动状态和 `hi` 里跟在后面的提示行；没有可提示的返回 null。 */
export function worktreeInstructionLoadedNotice(s: Session): string | null {
  const lines = [
    ...(worktreeExtraInstruction(s) ? ['已载入wt特殊约定'] : []),
    ...(worktree.gitInstalled() ? [] : ['⚠️ 没有检测到 git：wt 用不了，其他功能照常']),
  ]
  return lines.length ? lines.join('\n') : null
}

export function withWorktreeInstructionNotice(s: Session, text: string): string {
  const notice = worktreeInstructionLoadedNotice(s)
  return notice ? `${text}\n${notice}` : text
}

export function worktreeExtraInstruction(s: Session): string | null {
  const projectName = worktreeProjectName(s)
  const instructions = worktree.readWorktreeInstructionsForManagedBranch(
    s.workDir,
    worktreeProjectDir(s),
    projectName,
  )
  if (!instructions) return null
  return [
    `你要把下面这份额外的工作树约定视为和AGENTS.md一样重要。来源文件：${instructions.path}`,
    '',
    `# Additional AGENTS.md instructions for ${s.workDir}`,
    '',
    '<INSTRUCTIONS>',
    instructions.content,
    '</INSTRUCTIONS>',
  ].join('\n')
}

export async function runWorktreeCommand(
  s: Session,
  arg: string,
  userOpenId: string,
  requester: RequesterTenant = INTERNAL_REQUESTER,
): Promise<void> {
  if (!arg) {
    await showWorktrees(s)
    return
  }
  const slug = worktree.normalizeWorktreeSlug(arg)
  if (!slug) {
    await feishu.sendText(s.chatId, '❌ 名称无效。用英文/数字/._-，最长 63。')
    return
  }
  if (!userOpenId) {
    await feishu.sendText(s.chatId, '❌ 找不到发起人，不能拉群。')
    return
  }

  const projectName = worktreeProjectName(s)
  const projectDir = worktreeProjectDir(s)
  // 群名超过上限时，入站消息的群名会被 sanitizeSessionName 截断，WT 群再也对不上这个 worktree：
  // 建分支、目录和群之前就拒绝（同 btw 的备注上限）。
  const chatName = worktree.worktreeChatName(projectName, slug)
  if (chatName.length > feishu.SESSION_NAME_MAX) {
    const room = feishu.SESSION_NAME_MAX - projectName.length - 2
    await feishu.sendText(s.chatId, `❌ 群名太长（${chatName.length} > ${feishu.SESSION_NAME_MAX}），`
      + (room > 0 ? `请换一个不超过 ${room} 个字符的 wt 名称。` : '项目群名已接近上限，不能再建 wt 群。'))
    return
  }
  // WT 群与临时群同一规则：外部群里发起或外部联系人发起时建外部群（机器人不能当群主）。群类型和群主
  // 在建 worktree 和分支之前就确定，查询失败或群主不合格直接报错，不留下半成品。
  let group: NewGroupFields
  try {
    group = await newGroupFields(s, userOpenId, requester, chatName, 'worktree')
  } catch (e) {
    await feishu.sendText(s.chatId, `❌ wt 失败: ${redactMemberIds(messageOf(e))}`)
    return
  }
  try {
    await worktree.withProjectWorktreeLock(projectDir, async () => {
      let ensured: worktree.EnsureWorktreeResult
      try {
        ensured = worktree.ensureProjectWorktree(projectDir, projectName, slug)
      } catch (e) {
        await feishu.sendText(s.chatId, `❌ wt 失败: ${redactMemberIds(messageOf(e))}`)
        return
      }

      try {
        const chat = await feishu.ensureWorktreeChatForSession(
          ensured.chatName, userOpenId, group.ownerOpenId, group.externalRequester === true,
        )
        const action = chat.created ? '已创建' : (chat.joined ? '已加入' : '已在群内')
        let parentFailure: unknown
        const parentMsg = await feishu.sendCard(s.chatId, cards.worktreeNoticeCard({
          slug,
          branch: ensured.branch,
          status: action,
        }), error => { parentFailure = error })
        if (!parentMsg) await feishu.sendTextRaw(s.chatId, `❌ wt 卡片失败: ${slug}\n${redactMemberIds(formatFeishuError(parentFailure))}`)
        let childFailure: unknown
        const childMsg = await feishu.sendCard(chat.chatId, cards.worktreeNoticeCard({
          slug,
          branch: ensured.branch,
          status: '就绪',
          body: '开始吧。',
        }), error => { childFailure = error })
        if (!childMsg) await feishu.sendTextRaw(chat.chatId, `❌ wt 卡片失败: ${slug}\n${redactMemberIds(formatFeishuError(childFailure))}`)
      } catch (e) {
        await feishu.sendText(s.chatId, `❌ wt 已建，拉群失败: ${redactMemberIds(messageOf(e))}`)
      }
    })
  } catch (e) {
    await feishu.sendText(s.chatId, `❌ wt 失败: ${redactMemberIds(messageOf(e))}`)
  }
}

async function buildWorktreeListCards(s: Session, notice?: { type: 'success' | 'error' | 'info'; content: string }): Promise<object[]> {
  const projectName = worktreeProjectName(s)
  const projectDir = worktreeProjectDir(s)
  return await worktree.withProjectWorktreeLock(projectDir, async () => {
    return await buildWorktreeListCardsUnlocked(projectName, projectDir, notice)
  })
}

async function buildWorktreeListCardsUnlocked(
  projectName: string,
  projectDir: string,
  notice?: { type: 'success' | 'error' | 'info'; content: string },
): Promise<object[]> {
  const entries = worktree.listProjectWorktrees(projectDir, projectName)
  const hiddenMergedUnmountedCount = entries.filter(
    entry => entry.state === 'merged' && !entry.mounted,
  ).length
  const visibleEntries = entries.filter(entry => entry.state !== 'merged' || entry.mounted)
  const chatIndex = await feishu.listNormalChatIdsByName()
  return cards.worktreeListCards({
    projectName,
    projectDir,
    hiddenMergedUnmountedCount,
    notice,
    entries: visibleEntries.map(entry => {
      const ids = chatIndex.get(entry.chatName) ?? []
      const preferred = feishu.preferredChatForSession.get(entry.chatName)
      const chatId = preferred && ids.includes(preferred)
        ? preferred
        : ids.length === 1
          ? ids[0]
          : null
      return {
        slug: entry.slug,
        chatName: entry.chatName,
        branch: entry.branch,
        state: entry.state,
        path: entry.worktreePath ?? entry.expectedPath,
        mounted: entry.mounted,
        dirtyCount: entry.dirtyCount,
        statusLine: entry.statusLine,
        error: entry.error,
        chatId,
        duplicateChatCount: ids.length,
      }
    }),
  })
}

export async function showWorktrees(s: Session): Promise<void> {
  try {
    const pages = await buildWorktreeListCards(s)
    for (const card of pages) {
      let failure: unknown
      const messageId = await feishu.sendCard(s.chatId, card, error => { failure = error })
      if (!messageId) {
        await feishu.sendTextRaw(s.chatId, `❌ wt 列表失败\n${redactMemberIds(formatFeishuError(failure))}`)
        break
      }
    }
  } catch (e) {
    await feishu.sendText(s.chatId, `❌ wt 列表失败: ${redactMemberIds(messageOf(e))}`)
  }
}

async function worktreeActionResult(
  s: Session,
  ok: boolean,
  message: string,
  type: 'success' | 'error' | 'info',
): Promise<WorktreeActionResult> {
  try {
    const pages = await buildWorktreeListCards(s, { type, content: message })
    // The callback may belong to any page of an old list. Avoid replacing
    // the clicked page with another page's destructive controls.
    const card = pages.length === 1 ? pages[0]! : cards.selectionResultCard({
      ok, title: '🌿 wt', message: `${message}\n发送 wt 查看所有工作区的最新状态。`,
    })
    return { ok, message, card }
  } catch (e) {
    const listError = `列表刷新失败: ${redactMemberIds(messageOf(e))}`
    logError('session-worktree: wt action panel refresh failed', e)
    return {
      ok: false,
      message: `${message}\n${listError}`,
      card: cards.worktreeNoticeCard({
        slug: 'wt',
        branch: 'work/*',
        status: message,
        body: listError,
        template: 'red',
      }),
    }
  }
}

/** 依次进入这些群的 actor（daemon 注入的 `runInChat`，等待有上限，超时整个操作报错、什么都不删）再执行。 */
function inChats<T>(s: Session, chatIds: string[], task: () => Promise<T>): Promise<T> {
  const run = s.opts.runInChat
  if (!run) return task()
  return chatIds.reduceRight<() => Promise<T>>((inner, chatId) => () => run(chatId, inner), task)()
}

export async function onWorktreeDisband(s: Session, slugRaw: string): Promise<WorktreeActionResult> {
  const slug = worktree.normalizeWorktreeSlug(slugRaw)
  if (!slug) return worktreeActionResult(s, false, '❌ 名称无效', 'error')
  const projectName = worktreeProjectName(s)
  const projectDir = worktreeProjectDir(s)
  let outcome: { ok: boolean; message: string; type: 'success' | 'error' | 'info' }
  try {
    outcome = await worktree.withProjectWorktreeLock(projectDir, async () => {
      const chatName = worktree.worktreeChatName(projectName, slug)
      if (s.hasRunningPeerSession(chatName)) {
        const message = `❌ 解散 ${slug} 失败: Codex 正在运行，请先在 ${chatName} 群里 stop 或 kill。`
        return { ok: false, message, type: 'error' as const }
      }
      // 该 worktree 名下的临时群（`<项目>[<分支>]*…`）和 worktree 同生共死：
      // 目录删掉后它们的会话就无处落盘，先解散它们再删目录。
      const chatIndex = await feishu.listNormalChatIdsByName()
      const tempNames = worktree.tempChatNamesUnderWorktree(chatIndex.keys(), chatName)
      const runningTemps = tempNames.filter(name => s.hasRunningPeerSession(name))
      if (runningTemps.length > 0) {
        const message = `❌ 解散 ${slug} 失败: 临时群还在运行（${runningTemps.join('、')}），请先在里面 stop 或 kill。`
        return { ok: false, message, type: 'error' as const }
      }
      const ambiguous = tempNames.filter(name => (chatIndex.get(name) ?? []).length !== 1)
      if (ambiguous.length > 0) {
        const message = `❌ 解散 ${slug} 失败: 临时群重名（${ambiguous.join('、')}），请先人工确认要删除哪一个。`
        return { ok: false, message, type: 'error' as const }
      }
      if (tempNames.length > 0 && !s.opts.onDisbandTempSession) {
        const message = `❌ 解散 ${slug} 失败: 临时群能力未就绪（daemon 未注入回调），${tempNames.join('、')} 未处理。`
        return { ok: false, message, type: 'error' as const }
      }
      worktree.assertProjectWorktreeClean(projectDir, projectName, slug)
      // WT 群的消息与卡片操作在它自己的 actor 里串行：从别的群删除时进到那里再复查、解散、释放会话并删目录，检查之后
      // 这个群不会再冷启动进程。就在 WT 群里发起时已经持有它（actor 不可重入，不再排队）。临时群各自在解散时同样处理。
      const lockedWorktreeChats = s.opts.runInChat ? (chatIndex.get(chatName) ?? []).filter(id => id !== s.chatId) : []
      return await inChats(s, lockedWorktreeChats, async () => {
        if (s.hasRunningPeerSession(chatName)) {
          const message = `❌ 解散 ${slug} 失败: Codex 正在运行，请先在 ${chatName} 群里 stop 或 kill。`
          return { ok: false, message, type: 'error' as const }
        }
        const disbandedTemps: string[] = []
        // 外部临时群机器人不能解散，只能退群；群留给群主手动解散，单独计数。
        const leftTemps: string[] = []
        for (const name of tempNames) {
          const tempChatId = (chatIndex.get(name) ?? [])[0]
          if (!tempChatId) continue
          const result = await s.opts.onDisbandTempSession!(name, tempChatId, { lockTarget: tempChatId !== s.chatId })
          if (!result.ok) {
            const done = [
              ...(disbandedTemps.length ? [`已解散 ${disbandedTemps.join('、')}`] : []),
              ...(leftTemps.length ? [`机器人已退出 ${leftTemps.join('、')}`] : []),
            ].join('；')
            const message = `❌ 解散 ${slug} 失败: 临时群 ${name} 未解散${done ? `（${done}）` : ''}: ${redactMemberIds(result.error ?? '未知')}`
            return { ok: false, message, type: 'error' as const }
          }
          if (result.left) leftTemps.push(name)
          else disbandedTemps.push(name)
        }
        const disbanded = await feishu.disbandChatForSession(chatName)
        // 外部 WT 群机器人只是退群，收不到解散事件（未订阅解散事件的应用同样收不到）：
        // daemon 里该群的 Session 在这里一并停止释放（群已不存在，只做本地清理），按 chat 的状态一起清理。持有该群 actor
        // 时就地释放、再删目录；否则不等待，不占着 worktree 锁排队。
        if (disbanded.chatId && (disbanded.disbanded || disbanded.left)) {
          const kind = disbanded.left ? 'left' : 'disbanded'
          if (disbanded.chatId === s.chatId || lockedWorktreeChats.includes(disbanded.chatId)) {
            await notifyChatGone(disbanded.chatId, kind, { locked: true })
          } else {
            void notifyChatGone(disbanded.chatId, kind)
              .catch(error => logError('session-worktree: wt group release failed', error))
          }
        }
        const removed = worktree.removeProjectWorktreeIfClean(projectDir, projectName, slug)
        const message = [
          `✅ ${slug} 已解散`,
          removed.removedWorktree ? 'dir removed' : 'dir missing',
          // 外部 WT 群机器人不能解散，只能退群：群留给群主手动解散，目录照删。
          disbanded.disbanded ? 'group removed' : disbanded.left ? '机器人已退出 WT 群，请群主手动解散' : 'group missing',
          removed.branch,
          disbandedTemps.length + leftTemps.length === 0 ? '无临时群' : [
            ...(disbandedTemps.length > 0 ? [`临时群 ${disbandedTemps.length} 个已解散`] : []),
            ...(leftTemps.length > 0 ? [`外部临时群 ${leftTemps.length} 个机器人已退出，请群主手动解散`] : []),
          ].join('；'),
        ].join('\n')
        return { ok: true, message, type: 'success' as const }
      })
    })
  } catch (e) {
    const message = `❌ 解散 ${slug} 失败: ${redactMemberIds(messageOf(e))}`
    outcome = { ok: false, message, type: 'error' }
  }
  return worktreeActionResult(s, outcome.ok, outcome.message, outcome.type)
}
