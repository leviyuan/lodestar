import type { Session } from './session'
import * as feishu from './feishu'
import { formatChatFeishuError } from './feishu-errors'
import { logError } from './log'
import { diagnosticIdLabel, messageOf } from './session-util'
import type { RequesterTenant } from './requester-tenant'

type ControlCommand = 'hi' | 'stop' | 'kill' | 'restart' | 'clear' | 'compact' | 'model'

const CONTROL_COMMAND_ALIASES = new Map<string, ControlCommand>([
  ['hi', 'hi'],
  ['stop', 'stop'], ['st', 'stop'],
  ['kill', 'kill'], ['kl', 'kill'],
  ['restart', 'restart'], ['rs', 'restart'],
  ['clear', 'clear'], ['cl', 'clear'],
  ['compact', 'compact'], ['cm', 'compact'],
  ['model', 'model'], ['md', 'model'],
])

/** `rs 备注`: restart onto the named subscription account. One line only, like `hi 备注`.
 * Only the short form: an instruction or an answer to a question that begins with the
 * word "restart" has to stay an ordinary message. */
const NAMED_RESTART = /^rs[ \t]+([^\r\n]+)$/i

/** `compact` holds its chat's queue until the native compaction ends, so a stop, kill,
 * restart or clear sent meanwhile would wait behind the very thing it is meant to end.
 * Called as an inbound message arrives, before it is queued: such a command cancels the
 * compaction right away and still runs in order afterwards. */
export function cancelCompactionOnArrival(
  s: Pick<Session, 'manualContextCompactionPending' | 'cancelManualCompaction'> | undefined,
  messageType: unknown, content: unknown,
): boolean {
  if (!s?.manualContextCompactionPending || messageType !== 'text' || typeof content !== 'string') return false
  let text: unknown
  try { text = JSON.parse(content)?.text } catch { return false }
  const line = typeof text === 'string' ? text.trim() : ''
  // A restart onto a named account is still a restart.
  const command = NAMED_RESTART.test(line) ? 'restart' : CONTROL_COMMAND_ALIASES.get(line.toLowerCase())
  if (command !== 'stop' && command !== 'kill' && command !== 'restart' && command !== 'clear') return false
  s.cancelManualCompaction(command !== 'stop')
  return true
}

const sourceCommandWork = new Set<Promise<void>>()

/** 放到本群队列之外执行：不挡后面的消息，停机时会等它结束。 */
export function backgroundSourceCommand(s: Session, work: Promise<void>, failure = '账号操作或结果呈现失败'): void {
  const tracked = work.catch(async error => {
    const message = `${failure}：${messageOf(error)}`
    logError('session-commands: background operation failed', error)
    await feishu.sendTextRaw(s.chatId, `❌ ${message}`)
    throw error
  })
  sourceCommandWork.add(tracked)
  void tracked.finally(() => sourceCommandWork.delete(tracked)).catch(error => logError('session-commands: background operation result delivery failed', error))
}

export function pendingSourceCommands(): Promise<void>[] { return [...sourceCommandWork] }

/** A throwing restart must still end the command's status card: left open, its timer
 * keeps running and the card stays "restarting" forever. The caller closes the card. */
async function restartWithStatus(
  s: Session, resume: boolean, statusCard: Awaited<ReturnType<Session['openStatusCard']>>, onStatus: (status: string) => void,
): Promise<{ ok: boolean; failure?: unknown }> {
  try {
    return { ok: await s.restart(resume, {
      announce: !statusCard,
      onStatus: status => {
        onStatus(status)
        s.setStatusCard(statusCard, status)
      },
    }) }
  } catch (failure) {
    logError('session-commands: restart failed', failure)
    return { ok: false, failure }
  }
}

/** `stop`：打断正在执行的这一轮，并撤掉排在它后面的消息；进程保留，已经交付的文件照常传完。 */
async function stopCurrentTurn(s: Session, mergeStopped: boolean): Promise<void> {
  // Soft barge-out: interrupt the current turn (if any) AND drop
  // the pending-message count so a stack of type-ahead doesn't
  // refire after the interrupt. Subprocess stays alive. Note: the
  // SDK keeps its OWN internal queue of the user-text frames we
  // already sendText'd — interrupt should also flush that side,
  // but the daemon can't reach into it directly; in practice the
  // sendInterrupt() control_request causes the SDK to discard
  // queued input alongside the in-flight call.
  // stop 只打断当前回合，真正后台化的工作照常跑完，结束后后端会自己续一轮汇报。
  const backgroundContinues = s.hasBackgroundedWork()
  s.clearStaleIdleQueueState('stop')
  s.clearMultiMsgBuffer('stop command')
  // 卡片还没落地（openTurnCard 在途）时 stop 同样打断这一轮：开卡方落地后以「🛑 打断」收尾、
  // 不再提交输入；后端已开始的轮次由 stopOpeningTurn 一并中断。
  const stoppedOpening = s.stopOpeningTurn()
  // 开卡失败后无卡续写的恢复轮/⏰ 轮同样是正在执行的 turn：打断它，排在它后面的消息一并取消。
  const stoppedCardless = !stoppedOpening && s.stopCardlessTurn()
  const sdkQueued = s.pendingUserMessageCount > 0
  if (!stoppedOpening && !stoppedCardless && !s.currentTurn && !sdkQueued && s.pendingMidTurnMsgs.length === 0) {
    if (mergeStopped) return
    const files = s.hasUnfinishedFiles() ? '，没传完的文件会继续传，发 kill 可取消' : ''
    const statusCard = await s.openStatusCard('stop', `⚪ 当前没有正在执行的 turn${files}`, 'grey')
    if (statusCard) {
      await s.closeStatusCard(statusCard, `⚪ 无正在执行的 turn${files}`)
    } else {
      await feishu.sendText(s.chatId, `⚪ 当前没有正在执行的 turn${files}`)
    }
    return
  }
  // Cancelled queued msgs: remove the OneSecond (no longer waiting)
  // and stamp a CrossMark (explicit cancelled state, distinct from
  // a natural release where reactions just disappear). Cancelled
  // mid-batch msgs get the same treatment.
  // 用 `seen` Set 去重 —— mid-turn buffer 跟 pendingReactionIds 的
  // msgId 重叠(onUserMessage 进 buffer 时同时 trackReaction),
  // 两次 addReaction(CrossMark) 会在飞书侧渲染两个 ❌ (P0-1)。
  const seen = new Set<string>()
  for (const [msgId, rid] of [
    ...s.pendingReactionIds.entries(),
    ...s.currentBatchReactionIds.entries(),
  ]) {
    if (rid) void feishu.deleteReaction(msgId, rid)
    void feishu.addReaction(msgId, 'CrossMark')
    seen.add(msgId)
  }
  // Mid-turn buffer never reached SDK — cancel those too.
  for (const msg of s.pendingMidTurnMsgs) {
    if (msg.msgId && !seen.has(msg.msgId)) void feishu.addReaction(msg.msgId, 'CrossMark')
  }
  s.pendingUserMessageCount = 0
  s.pendingMidTurnMsgs = []
  s.pendingTurnInputs = []
  // 后台任务还在跑时留着发送者：它们结束后续跑的那一轮要通知这个人。
  if (!backgroundContinues) s.lastUserOpenId = ''
  s.pendingReactionIds = new Map()
  s.currentBatchReactionIds = new Map()
  // 开卡窗口里的这一轮交给开卡方收尾，卡片落地即显示「🛑 打断」，与正常打断一致。
  if (stoppedOpening && !sdkQueued) return
  // 无卡续写的这一轮已由 stopCardlessTurn 打断；没有卡可写「🛑 打断」，改发一条文字。
  if (stoppedCardless && !sdkQueued) {
    await feishu.sendText(s.chatId, '🛑 已打断（这一轮未能建卡，它的输出不再推送）')
    return
  }
  // 这一轮已经结束、只是卡片还没落地：没有可打断的，落地后照常收尾；打断会把暂存的 result 一起丢掉，卡片就没人收了。
  if (!s.currentTurn && s.openingTurn && !stoppedOpening) return
  // 主动封口：footer 改成 🛑 打断、停止计时、streaming_mode 翻回 false，否则卡片会僵在运行中状态。
  await s.interruptTurn()
}

/** Run a bare-text control command (`hi`, `stop`, `kill`, `restart`, `clear`, `compact`, `model`)
 * plus their two-letter aliases where applicable.
 * Returns true if the command was consumed (don't forward to Codex).
 * Exact match, case-insensitive, ignores trailing whitespace.
 *
 * Trade-off (user-confirmed 2026-05-15): these words are reserved
 * globally — typing "hi" as a literal greeting will show the console
 * card instead of reaching Codex. The ergonomic win (no slash, no
 * shift key, one-handed phone use) outweighs the collision in this
 * product's private-bot use case. `stop` was added 2026-05-15 once
 * auto-interrupt on mid-turn user messages was removed (matching
 * Codex's native type-ahead behavior) — explicit barge-out
 * needed a knob and `kill` (full subprocess teardown) is too heavy. */
export async function runCommand(
  s: Session,
  raw: string,
  userOpenId = '',
  messageId?: string,
  requester?: RequesterTenant,
  parentMessageId?: string,
): Promise<boolean> {
  const merge = raw.trim().match(/^合并分卷(?:[ \t]+(\d+))?$/)
  if (merge) {
    s.startVolumeMerge(userOpenId, parentMessageId ?? '', merge[1] ? Number(merge[1]) : undefined)
    return true
  }
  const namedHi = raw.trim().match(/^hi[ \t]+([^\r\n]+)$/i)
  if (namedHi) {
    if (s.currentProvider() === 'claude') {
      const { runClaudeNamedHi } = await import('./session-claude-accounts')
      backgroundSourceCommand(s, runClaudeNamedHi(s, namedHi[1].trim()))
      return true
    }
    const { runCodexNamedHi } = await import('./session-codex-accounts')
    await runCodexNamedHi(s, namedHi[1].trim())
    return true
  }
  // rs 备注 = hi 备注 的账号规则 + rs 的重启语义：任务进行中也打断，在指定账号下恢复同一会话；
  // 账号先核实再停旧进程，备注写错时原任务不受影响。
  const namedRestart = raw.trim().match(NAMED_RESTART)
  if (namedRestart) {
    // hi 备注 在别的后端上会改用 Codex 订阅；重启不能把正在跑的任务换到另一个后端的旧对话上。
    if (s.currentProvider() !== 'claude' && s.currentProvider() !== 'codex') {
      await feishu.sendText(s.chatId, `⚪ ${s.backendLabel()} 没有可指定的订阅账号，rs 备注 只用于 Claude Code 与 Codex 会话；未重启，当前任务不受影响`)
      return true
    }
    s.abandonModelCustomPrompt()
    if (s.currentProvider() === 'claude') {
      const { runClaudeNamedHi } = await import('./session-claude-accounts')
      backgroundSourceCommand(s, runClaudeNamedHi(s, namedRestart[1].trim(), { restart: true }))
      return true
    }
    const { runCodexNamedHi } = await import('./session-codex-accounts')
    await runCodexNamedHi(s, namedRestart[1].trim(), { restart: true })
    return true
  }
  const accountCommand = raw.trim().match(/^codex-(login-cancel|login|accounts|account-delete|account|auto|reset)(?:[ \t]+([^\r\n]+))?$/i)
  if (accountCommand) {
    const { runCodexAccountCommand } = await import('./session-codex-accounts')
    const command = accountCommand[1].toLowerCase()
    const work = runCodexAccountCommand(s, command, (accountCommand[2] ?? '').trim(), userOpenId, messageId)
    if (command === 'login' || command === 'reset' || command === 'account-delete') backgroundSourceCommand(s, work)
    else await work
    return true
  }
  const subscription = raw.trim().match(/^claude-sub(?:[ \t]+([^\r\n]+))?$/i)
  if (subscription) {
    const { runClaudeSubscriptionCommand } = await import('./token-source-setup')
    await runClaudeSubscriptionCommand(s, (subscription[1] ?? '').trim().toLowerCase())
    return true
  }
  const wt = raw.trim().match(/^(?:wt|worktree)(?:\s+(.+))?$/i)
  if (wt) {
    await s.runWorktreeCommand((wt[1] ?? '').trim(), userOpenId, requester)
    return true
  }
  // btw on/off = 自动 BTW 开关（on、off 因此不能当备注）。
  const autoBtw = raw.trim().match(/^btw[ \t]+(on|off)$/i)
  if (autoBtw) {
    await s.runAutoBtwSwitch(autoBtw[1].toLowerCase() === 'on')
    return true
  }
  // bl/btwlist = 列出当前项目的临时会话（基名相同，不列别的项目）；btw = 开临时会话(同目录,自动启动)，
  // `btw 备注` 用备注代替时间后缀；bye = 散临时群；fk/fork = 列当前会话 turn 分叉；
  // bk/back = 列 turn；点选并通过 stale/owner 校验后才终止并切到新分支。
  const btw = raw.trim().match(/^btw(?:[ \t]+([^\r\n]+))?$/i)
  if (btw) {
    await s.runBtwCommand(userOpenId, (btw[1] ?? '').trim(), requester)
    return true
  }
  if (raw.trim().match(/^(?:bl|btwlist)$/i)) {
    await s.runBtwListCommand()
    return true
  }
  if (raw.trim().match(/^bye$/i)) {
    await s.runByeCommand(userOpenId)
    return true
  }
  if (raw.trim().match(/^(?:fk|fork)$/i)) {
    await s.showForkList(userOpenId)
    return true
  }
  if (raw.trim().match(/^(?:bk|back)$/i)) {
    // 只展示选择卡；真正的 stop→fork 在点击具体锚点并通过 owner/provider/cwd
    // 校验之后发生，避免用户看完不点也被提前终止。
    await s.showBackList(userOpenId)
    return true
  }
  if (raw.trim().match(/^(?:agents|agent)$/i)) {
    await s.showAgentIdentityPanel(userOpenId)
    return true
  }
  const relaySetup = raw.trim().match(/^relay-setup(?:\s+([\s\S]+))?$/i)
  if (relaySetup) {
    const { runRelaySetup } = await import('./relay-setup')
    backgroundSourceCommand(s, runRelaySetup(s, (relaySetup[1] ?? '').trim()))
    return true
  }
  const relayBalanceSetup = raw.trim().match(/^relay-balance-setup(?:\s+([\s\S]+))?$/i)
  if (relayBalanceSetup) {
    const { runRelayBalanceSetup } = await import('./relay-setup')
    backgroundSourceCommand(s, runRelayBalanceSetup(s, (relayBalanceSetup[1] ?? '').trim()))
    return true
  }
  // <source>-setup <args> —— 启用某 token source(generic:路由到 source factory 的 setup.parseArgs,
  // 加新 source 不改本文件 —— 在 token-source-<name>.ts 声明 setup 字段即自动接入)。
  const tsSetup = raw.trim().match(/^([\w-]+)-setup(?:\s+([\s\S]+))?$/i)
  if (tsSetup) {
    const { runTokenSourceSetup } = await import('./token-source-setup')
    backgroundSourceCommand(s, runTokenSourceSetup(s, tsSetup[1].trim().toLowerCase(), (tsSetup[2] ?? '').trim()))
    return true
  }
  const command = CONTROL_COMMAND_ALIASES.get(raw.trim().toLowerCase())
  if (!command) return false
  // 会话控制命令放弃补录模型的等待态（md 在 showModelPanel 里放弃）：之后的普通消息不会再被当成模型名。
  if (command === 'stop' || command === 'kill' || command === 'restart' || command === 'clear') s.abandonModelCustomPrompt()
  switch (command) {
    case 'model':
      await s.showModelPanel()
      return true
    case 'compact':
      await s.runCompactCommand()
      return true
    case 'hi':
      {
        const needsStart = !s.isRunning()
        const backend = s.backendLabel()
        const statusCard = needsStart
          ? await s.openStatusCard('hi', s.withModelAndAccount(`🚀 启动 ${backend}`, null))
          : null
        let lastStatus = s.withModelAndAccount(`🚀 启动 ${backend}`, null)
        let ok = true
        if (needsStart) {
          try {
            ok = await s.start({
              announce: !statusCard,
              onStatus: status => {
                lastStatus = status
                s.setStatusCard(statusCard, status)
              },
            })
          } catch (error) {
            if (!statusCard) throw error
            logError('session-commands: hi start failed', error)
            await s.closeStatusCard(statusCard, `❌ 启动失败：${messageOf(error)}`)
            return true
          }
        }
        if (!ok) {
          await s.closeStatusCard(statusCard, lastStatus.startsWith('❌') ? lastStatus : '❌ 启动失败')
          return true
        }
        if (s.proc?.turnRetry?.reason === 'quota') {
          const waiting = s.withModelAndAccount('⏳ 等待额度恢复 · 可用后自动启动，stop 可取消', s.proc)
          if (statusCard) await s.closeStatusCard(statusCard, waiting)
          else if (!needsStart) { // 冷启动没有状态卡时，start({ announce: true }) 已发出等待提示。
            const { codexAccountCard } = await import('./cards/codex-account')
            let failure: unknown
            if (!await feishu.sendCard(s.chatId, codexAccountCard({ phase: 'checking', title: '等待额度', message: waiting }), error => { failure = error })) {
              throw new Error(`额度等待卡片发送失败\n${formatChatFeishuError(failure)}\n${waiting}`)
            }
          }
          return true
        }
        if (statusCard) {
          await s.replaceStatusCardWithConsole(
            statusCard,
            s.withModelAndAccount(s.withWorktreeInstructionNotice(`✅ ${s.backendLabel()} 已就绪`)),
          )
          return true
        }
        if (needsStart) {
          await s.closeStatusCard(
            statusCard,
            s.withModelAndAccount(s.withWorktreeInstructionNotice(`✅ ${s.backendLabel()} 已就绪`)),
          )
        }
      }
      await s.showConsole()
      return true
    case 'stop': {
      const mergeStopped = s.cancelVolumeMerge?.('用户停止了合并') ?? false
      if (mergeStopped) void feishu.sendText(s.chatId, '🛑 已停止合并分卷，原分卷保留')
      if (s.proc?.turnRetry?.reason === 'quota') {
        const card = await s.openStatusCard('stop', '🛑 停止额度等待')
        try {
          await s.stop('已取消额度恢复', { announce: !card, keepFiles: true, onStatus: value => s.setStatusCard(card, value) })
          await s.closeStatusCard(card, '🛑 已取消额度恢复')
        } catch (error) {
          await s.closeStatusCard(card, `❌ ${messageOf(error)}`)
          // Without a card nothing has told the user yet; with one, rethrowing would have
          // the inbound failure notice report the same error a second time.
          if (!card) throw error
          logError('session-commands: quota wait stop failed', error)
        }
        return true
      }
      // 先打断主任务，不等委派任务：它们要逐个确认进程退出，可能好几秒，也可能失败，都不能让主任务接着跑。
      const [stopped, delegated] = await Promise.allSettled([
        stopCurrentTurn(s, mergeStopped),
        s.cancelAgentRuns('stop command'),
      ])
      if (delegated.status === 'rejected') {
        logError('session-commands: delegated run cancellation failed', delegated.reason)
        await feishu.sendTextRaw(s.chatId, `⚠️ 有委派任务未能确认停止：${messageOf(delegated.reason)}`)
      }
      if (stopped.status === 'rejected') throw stopped.reason
      return true
    }
    case 'kill':
      {
        const wasRunning = s.isRunning()
        const backend = s.backendLabel(s.proc?.provider ?? s.currentProvider())
        const initialStatus = wasRunning ? `🛑 停止 ${backend}` : '⚪ session 当前未运行'
        const statusCard = await s.openStatusCard('kill', initialStatus, wasRunning ? 'red' : 'grey')
        let stopError: unknown = null
        let finalStatus = wasRunning ? `✅ ${backend} 已终止` : `⚪ ${backend} 未运行`
        try {
          await s.stop('已终止', {
            announce: !statusCard,
            onStatus: status => {
              s.setStatusCard(statusCard, status)
            },
          })
        } catch (e) {
          stopError = e
          finalStatus = s.isRunning()
            ? `❌ ${backend} 未确认终止: ${messageOf(e)}；会话已阻断，请重试 kill/restart 或等待旧进程退出`
            : `❌ ${backend} 停止收尾失败: ${messageOf(e)}`
        } finally {
          try {
            await s.closeStatusCard(statusCard, finalStatus)
          } catch (e) {
            logError('session-commands: kill status card close failed', e)
            await feishu.sendTextRaw(s.chatId, `${finalStatus}\n⚠️ kill 状态卡片终态写入失败: ${messageOf(e)}`)
          }
        }
        // openStatusCard already provides the visible failure when present. If
        // card creation failed, stop() had no chance to announce after throwing,
        // so preserve error transparency with a raw text receipt.
        if (stopError && !statusCard) await feishu.sendTextRaw(s.chatId, finalStatus)
      }
      return true
    case 'restart':
      // 进程已停:列同 cwd 历史；所选会话通常创建独立 fork，Antigravity CLI 不能分叉，改为本群就地续接。
      // 进程存活:所有后端都保持原有 restart(true) 语义，打断并恢复当前绑定。
      if (!s.isRunning()) {
        await s.showResumeList(userOpenId)
        return true
      }
      // 进行中 / codex 空闲:resume the prior conversation — kills the current proc and
      // spawns a new one with `--resume <lastSessionId>`(放弃后台进程)。
      {
        const resumeThreadLabel = s.lastSessionId ? diagnosticIdLabel(s.lastSessionId) : ''
        const backend = s.backendLabel(s.proc?.provider ?? s.currentProvider())
        const initialStatus = s.isRunning()
          ? s.withModelAndAccount(`🔁 重启 ${backend}`, null)
          : resumeThreadLabel
            ? s.withModelAndAccount(`🔁 恢复上一会话 thread=${resumeThreadLabel}`, null)
            : s.withModelAndAccount(`🔁 启动 ${backend}`, null)
        const statusCard = await s.openStatusCard('restart', initialStatus)
        let lastStatus = initialStatus
        const { ok, failure } = await restartWithStatus(s, true, statusCard, status => { lastStatus = status })
        const finalStatus = failure !== undefined
          ? `❌ 重启失败: ${messageOf(failure)}`
          : ok
            ? (
                lastStatus.startsWith('✅')
                  ? lastStatus
                  : s.withModelAndAccount(s.withWorktreeInstructionNotice(resumeThreadLabel ? '✅ 已恢复上一会话' : `✅ ${s.backendLabel()} 已就绪`))
              )
            : (lastStatus.startsWith('❌') ? lastStatus : '❌ 重启失败')
        await s.closeStatusCard(statusCard, ok ? s.withModelAndAccount(finalStatus) : finalStatus)
        if (failure !== undefined && !statusCard) throw failure
      }
      return true
    case 'clear':
      // "throw away current conversation, start a new one". By design
      // this only makes sense when there IS a current conversation:
      // calling clear from stopped state is a no-op (user-confirmed
      // 2026-05-16) — we don't want a stray `clear` to silently spawn
      // a fresh session the user didn't ask for. To start from cold,
      // use `hi`.
      if (!s.isRunning()) {
        s.status = 'stopped'
        s.opts.onLifecycleChange?.()
        const statusCard = await s.openStatusCard('clear', '⚪ session 当前未运行', 'grey')
        if (statusCard) {
          await s.closeStatusCard(statusCard, `⚪ ${s.backendLabel()} 未运行，clear 无效`)
        } else {
          await feishu.sendText(s.chatId, `⚪ session "${s.sessionName}" 当前未运行,clear 无效;用 \`hi\` 启动或 \`restart\` 恢复上一会话`)
        }
        return true
      }
      {
        const statusCard = await s.openStatusCard('clear', '🧹 清空并启动新会话', 'orange')
        let lastStatus = '🧹 清空并启动新会话'
        const { ok, failure } = await restartWithStatus(s, false, statusCard, status => { lastStatus = status })
        await s.closeStatusCard(
          statusCard,
          failure !== undefined
            ? `❌ 清空失败: ${messageOf(failure)}`
            : ok
              ? s.withModelAndAccount(s.withWorktreeInstructionNotice('✅ 已清空并启动新会话'))
              : (lastStatus.startsWith('❌') ? lastStatus : '❌ 清空失败'),
        )
        if (failure !== undefined && !statusCard) throw failure
      }
      return true
  }
}
