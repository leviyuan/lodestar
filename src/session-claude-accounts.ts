import type { Session } from './session'
import * as feishu from './feishu'
import { messageOf } from './session-util'

/** Login stays in the native CLI. This command only discovers and starts a named account.
 * `restart` (`rs 备注`) also interrupts a running task and resumes the same conversation on that account. */
export async function runClaudeNamedHi(session: Session, name: string, opts: { restart?: boolean } = {}): Promise<void> {
  const card = await session.openStatusCard('Claude 订阅账号', `🔎 检查「${name}」`)
  let status = ''
  let finished = false
  const finish = async (value: string): Promise<void> => {
    const useCard = card && !finished
    finished = true
    if (useCard) await session.closeStatusCard(card!, value)
    else await feishu.sendTextRaw(session.chatId, value)
  }
  try {
    const ok = await session.startWithClaudeAccount(name, {
      announce: false,
      ...(opts.restart ? { restart: true } : {}),
      onStatus: value => { status = value; session.setStatusCard(card, value) },
    })
    if (!ok) throw new Error(status || (opts.restart ? '重启到指定账号失败' : '指定账号启动失败'))
    // 与其他启动/恢复终态同口径：模型行后写实际账号（· 账号 Claude·备注）。
    status = session.withModelAndAccount(opts.restart
      ? `✅ 已重启到 Claude 订阅「${name}」 · 本次指定`
      : `✅ Claude 订阅「${name}」已就绪 · 本次指定`)
    await finish(status)
    await session.showConsole()
  } catch (error) {
    // 重启流程自己报告的失败状态已带 ❌，不再叠一个。
    const message = messageOf(error)
    status = message.startsWith('❌') ? message : `❌ ${message}`
    await finish(status)
  }
}
