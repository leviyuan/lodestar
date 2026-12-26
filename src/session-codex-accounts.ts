import { Session } from './session'
import { createHash } from 'node:crypto'
import * as feishu from './feishu'
import { formatChatFeishuError } from './feishu-errors'
import { boundCodexAccount, codexAccounts, codexAccountInUse, codexLoginExpired, DEFAULT_CODEX_ACCOUNT, isCodexLoginPending } from './codex-accounts'
import { CodexLoginSavedError, codexLogins, logoutDefaultCodexAccount, requireDefaultCodexLogin } from './codex-login'
import { codexUsageFailure } from './codex-quota'
import { getTokenSource, getTokenSourceForAccount } from './token-source'
import { buildTokenSourcesFromConfig } from './token-source-builtins'
import { removeCachedTokenSourceAccount } from './token-source-cache'
import { aggregateCodexUsage, listedCodexAccounts, readAllCodexUsage, readCodexAccountEmails, type CodexUsageTotal } from './codex-account-usage'
import { codexAccountScheduler, type CodexAccountCandidate } from './codex-account-scheduler'
import { codexActivation } from './codex-activation'
import { CodexAccountCard } from './codex-account-card'
import { codexAccountCard, type CodexAccountCardView } from './cards/codex-account'
import { logError } from './log'
import { consumeCodexResetCredit, invalidateCodexUsage, peekSuccessfulUsage, type CodexResetOutcome } from './usage'
import { isCodexLoginDead } from './usage-cache'
import { tokenSourceUsageAccount } from './account-usage'

const loginReceipts = new Map<string, Promise<void>>()

/** 存活的中转站（API 来源）Codex 进程：从不绑定订阅账号（与 codex-reset 同按 boundCodexAccount 判定），返回来源名，
 *  来源已被移出配置时站点名为 MISS；其他情况为 null。 */
function liveRelayCodexName(s: Session): string | null {
  const proc = s.proc?.isAlive() && s.proc.provider === 'codex' ? s.proc : null
  if (!proc || proc.tokenSourceId === 'codex-sub' || boundCodexAccount(proc)) return null
  const source = getTokenSource(proc.tokenSourceId)
  return `中转站 · ${source ? tokenSourceUsageAccount(source).label : 'MISS'}`
}

/** 卡片的「当前使用」：中转站进程写来源名，不显示成「默认」；订阅进程还在首次选号（尚未绑定账号，含首次额度等待）时
 *  与启动卡一样写「选号中」；否则为进程绑定的账号或本群下次启动的选择。 */
function currentCodexAccountName(s: Session): string {
  const relay = liveRelayCodexName(s)
  if (relay !== null) return relay
  // liveRelayCodexName 之外还没绑定账号的存活 Codex 进程只能是正在选号的订阅进程。
  if (s.proc?.isAlive() && s.proc.provider === 'codex' && !boundCodexAccount(s.proc)) return '选号中'
  return codexAccounts.get(s.codexAccountId()).name
}

function errorView(error: unknown, name?: string): CodexAccountCardView {
  const message = error instanceof Error ? error.message : String(error)
  const cancelled = !/失败|未完全退出/.test(message) && /登录已取消|服务退出/.test(message)
  const expired = /过期|等待超过|expired/i.test(message)
  const summary = message.split(/[\n；]/)[0]
  return { phase: cancelled ? 'cancelled' : expired ? 'expired' : 'error', name,
    message: summary.length > 80 ? summary.slice(0, 77) + '…' : summary,
    ...(message !== summary || summary.length > 80 ? { details: message } : {}) }
}

async function sendErrorCard(s: Session, error: unknown): Promise<void> {
  let failure: unknown
  if (!await feishu.sendCard(s.chatId, codexAccountCard(errorView(error)), error => { failure = error })) {
    throw new Error(`Codex 错误卡片发送失败\n${formatChatFeishuError(failure)}\n${error instanceof Error ? error.message : error}`)
  }
}

/** Account panel rows of one scheduling decision. */
async function scheduledUsage(candidates: CodexAccountCandidate[]): Promise<CodexUsageTotal> {
  const listed = new Set((await listedCodexAccounts()).map(account => account.id))
  return aggregateCodexUsage(candidates.flatMap(({ account, usage, identity }) => {
    if (!usage || !listed.has(account.id)) return []
    const failed = usage.state === 'network' || usage.state === 'rate_limited'
    return [{ account, usage: failed ? peekSuccessfulUsage(account.id) ?? usage : usage,
      fingerprint: identity.startsWith('record:') ? null : identity }]
  }))
}

/** Refuse while someone else holds the account, and say who. Signing in waits only for running Codex processes, and
 * this chat's own idle one is released by `pauseForCodexLogin`; deleting also waits for this chat and for groups that
 * will return to the account once its quota is back. */
async function assertCodexAccountFree(s: Session, accountId: string, deleting: boolean): Promise<void> {
  // A pending login has its own message.
  if (isCodexLoginPending(accountId) || !codexAccountInUse(accountId, deleting)) return
  const groups = [...Session.all].filter(({ proc }) => !!proc?.isAlive() && boundCodexAccount(proc) === accountId
    && (deleting || !(proc.turnRetry?.reason === 'quota' && proc.turnRetry.phase === 'waiting')))
  if (!groups.length) throw new Error('账号正在被委派任务或后台查询使用，请稍后重试')
  const others = groups.filter(group => group !== s)
  const here = deleting && groups.includes(s)
  if (!others.length && !here) return
  const names = [...(here ? ['本群'] : []), ...others.map(group => `「${group.sessionName}」`)]
  // People from other companies must not learn what else runs here.
  const hidden = others.length > 0 && await feishu.isExternalChat(s.chatId).catch(() => true)
  throw new Error('账号正在使用中，' + (hidden
    ? `请先到${here ? '本群和' : ''}另外 ${others.length} 个群发送 kill 再重试；群名可在机器人单聊的「活跃项目」里查看`
    : names.length > 1 ? `请先到这 ${names.length} 个群发送 kill 再重试：${names.join('、')}`
      : here ? '请先在本群发送 kill 再重试' : `请先到群${names[0]}发送 kill 再重试`))
}

/** A login result and a conversation resume can fail independently. Keep the
 * confirmed account visible even if reopening the saved thread fails. */
async function finishLogin(card: CodexAccountCard, view: CodexAccountCardView,
  resume?: () => Promise<boolean>): Promise<void> {
  if (resume) {
    try {
      if (await resume()) view.hint = '本群已恢复原会话 · codex-accounts 查看账号'
    } catch (error) {
      logError('session-codex-accounts: resume after login failed', error)
      if (view.phase === 'success') {
        view.phase = 'warning'
        view.title = '登录成功，原会话恢复失败'
      }
      view.details = [view.details, `原会话恢复失败：${error instanceof Error ? error.message : String(error)}`].filter(Boolean).join('\n')
      view.hint = `原会话未恢复，可重试 hi ${view.name === '默认' ? 'default' : view.name}`
    }
  }
  await card.finish(view)
}

/** Explicit account selection bypasses quota/model catalog gates; uses the regular Session lifecycle.
 * `restart` (`rs 备注`) restarts even when that account is already the one in use. */
export async function runCodexNamedHi(s: Session, name: string, opts: { restart?: boolean } = {}): Promise<void> {
  const card = await CodexAccountCard.open(s.chatId, { phase: 'checking', name,
    message: opts.restart ? '正在重启到指定账号…' : '正在启动指定账号…' })
  try {
    const account = codexAccounts.find(name)
    let status = ''
    const ok = await s.startWithCodexAccount(account.id, { announce: false,
      ...(opts.restart ? { restart: true } : {}), onStatus: value => { status = value } })
    if (!ok) throw new Error(status || (opts.restart ? '重启到指定账号失败' : '指定账号启动失败'))
    await card.finish({ phase: 'current', name: account.name, current: account.name,
      title: opts.restart ? '已重启到指定账号' : '已指定账号', hint: '本次手动指定 · 不参与自动排序' })
    await s.showConsole()
  } catch (error) { await card.finish(errorView(error, name)) }
}

/** Login receipts finish before daemon exit; authorization itself is cancelled by CodexLogins.shutdown first. */
export async function settleCodexAccountCards(): Promise<void> {
  const results = await Promise.allSettled([...loginReceipts.values()])
  const errors = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map(r => r.reason)
  if (errors.length) throw new AggregateError(errors, 'Codex 账号卡片未全部写入')
}

/** Bare codex-* commands own one compact card. */
export async function runCodexAccountCommand(s: Session, command: string, argument: string, userOpenId: string, messageId?: string): Promise<void> {
  if (command === 'reset') {
    await runCodexResetCommand(s, argument, messageId)
    return
  }
  const owner = { chatId: s.chatId, userOpenId }
  if (command === 'login-cancel') {
    try {
      const pending = codexLogins.pending(owner)
      if (!argument && pending.length !== 1) throw new Error(pending.length ? '有多个登录任务；请指定 codex-login-cancel 备注' : '本群没有你的登录任务')
      const id = argument ? codexAccounts.find(argument).id : pending[0]
      await codexLogins.cancel(id, owner)
      await loginReceipts.get(id)
    } catch (error) { await sendErrorCard(s, error) }
    return
  }

  const loginProc = s.proc
  let resume: (() => Promise<boolean>) | undefined
  // Like codex-login, codex-account-delete without a name means the device's default account.
  const name = command === 'login' || command === 'account-delete' ? argument || '默认' : command === 'account' ? argument || undefined : undefined
  const card = await CodexAccountCard.open(s.chatId, { phase: command === 'login' ? 'connecting' : 'checking', name,
    ...(command === 'login' ? { flow: 'login' as const } : {}),
    message: command === 'accounts' ? '正在读取各账号邮箱与额度…' : command === 'login' ? '正在获取设备码…' : '正在核对账号…' })
  try {
    if (command === 'account-delete') {
      const account = codexAccounts.find(argument)
      if (loginReceipts.has(account.id)) throw new Error('账号登录或结果更新尚未结束；请先完成或取消登录后重试')
      await assertCodexAccountFree(s, account.id, true)
      const isDefault = account.id === DEFAULT_CODEX_ACCOUNT
      const signedOut = !isDefault || await logoutDefaultCodexAccount()
      const { clearedSelections } = isDefault ? codexAccounts.forgetDefaultLogin() : codexAccounts.remove(account.id)
      removeCachedTokenSourceAccount(getTokenSource('codex-sub'), account.id)
      invalidateCodexUsage(account.id)
      // The default account is the source itself: rebuild it so its catalog and quota are read again as signed out.
      if (isDefault) buildTokenSourcesFromConfig()
      // Without a login there may still have been groups pinned to it, or a cached catalog of a login removed elsewhere.
      if (!signedOut && !clearedSelections) throw new Error('默认账号未登录，无需删除')
      const cleared = clearedSelections ? `已清除 ${clearedSelections} 个群的指定，下次启动自动选号 · ` : ''
      await card.finish({ phase: 'deleted', name: account.name,
        message: !signedOut ? '默认账号本来就没有登录。'
          : isDefault ? '已退出本机 Codex 登录，终端里的 codex 也需要重新登录。会话历史、配置和备注账号保留。'
          : '已删除本地账号记录与独立凭据，共享会话历史保留。',
        hint: cleared + (isDefault ? 'codex-login 重新登录默认账号' : cleared ? 'codex-accounts 查看' : 'codex-accounts 查看剩余账号') })
      return
    }
    if (command === 'accounts') {
      if (argument && !/^[1-9]\d*$/.test(argument)) throw new Error('页码无效；使用 codex-accounts [页码]')
      const page = argument ? Number(argument) : 1
      const accountId = s.codexAccountId()
      const source = getTokenSourceForAccount('codex-sub', accountId)
      // 中转站（Codex API 来源）的模型不在订阅目录里：选的不是订阅时，订阅账号按本群下次用订阅（如 hi 备注）时的
      // 模型排序，即该账号订阅来源的默认模型、不限档位，与选了别的后端相同。
      const subscriptionSelected = s.currentProvider() === 'codex' && !s.currentTokenSource()?.codexApiProvider
      const modelLabel = () => subscriptionSelected ? s.currentModelLabel() : source?.defaultModel
      let model = modelLabel()
      let catalogError: string | undefined
      if (!model) {
        try {
          if (!source) throw new Error('Codex 订阅来源尚未初始化')
          model = modelLabel()
          if (!model) throw new Error(source.modelCatalogState?.error ?? 'Codex 模型目录未提供可用的默认模型')
        } catch (error) { catalogError = error instanceof Error ? error.message : String(error) }
      }
      // Account/usage reads do not require a model. An uninitialized default
      // account must not hide a successfully authenticated named account.
      const effort = subscriptionSelected ? s.currentEffortLabel() ?? undefined : undefined
      const decision = model ? await codexAccountScheduler.choose({ model, effort }) : null
      // The scheduler still receives the live failure and must not rank from
      // stale data; only the account panel gets the last successful rows.
      const total = decision ? await scheduledUsage(decision.candidates) : await readAllCodexUsage()
      if (catalogError) logError('session-codex-accounts: scheduling MISS', catalogError)
      await card.finish({ phase: 'accounts', total: await readCodexAccountEmails(total),
        ...(liveRelayCodexName(s) === null ? { currentId: accountId } : {}),
        activationErrors: Object.fromEntries(total.entries.flatMap(entry => {
          const error = codexActivation.error(entry.account.id)
          return error ? [[entry.account.id, error]] : []
        })),
        ...(codexAccounts.preferred(s.sessionName) ? { selectedId: codexAccounts.selected(s.sessionName) } : {}), page,
        // When every account has to be signed in first, its own row already says so.
        ...(decision ? { scheduling: { candidates: decision.candidates, ultra: effort === 'ultra' } }
          : total.entries.every(({ usage }) => usage.state === 'auth_failed' || usage.state === 'no_credentials') ? {}
          : { message: '⚠️ 调度顺序 MISS：尚未确定 Codex 模型', details: `${codexAccounts.get(accountId).name}：${catalogError}`,
            hint: '可用 hi 备注指定已登录账号，或通过 md 检查模型目录' }) })
      return
    }
    if (command === 'auto') {
      if (argument) throw new Error('codex-auto 不需要备注')
      codexAccounts.selectAuto(s.sessionName)
      await card.finish({ phase: 'selected', name: '自动选择', current: currentCodexAccountName(s),
        selected: '自动 · 临期 / 评分', hint: 'Ultra：Pro 且周余量 ≥ 0.5 份' })
      return
    }
    if (command === 'account') {
      if (!argument) {
        await card.finish({ phase: 'current', current: currentCodexAccountName(s),
          selected: codexAccounts.preferred(s.sessionName) === null ? '自动 · 临期 / 评分' : codexAccounts.get(codexAccounts.selected(s.sessionName)).name,
          hint: '周剩余份额 ÷（重置小时 − 5）· codex-auto' })
        return
      }
      const account = codexAccounts.find(argument)
      // 中转站（Codex API 来源）的模型不在订阅目录里：从中转站改选订阅账号时不带过去，用订阅来源的默认模型与档位
      // （与 hi 备注一致），否则下次启动可能因订阅目录里没有该模型而失败。订阅内换账号照旧沿用所选模型与档位。
      const keepSelection = s.currentProvider() === 'codex' && !s.currentTokenSource()?.codexApiProvider
      const model = keepSelection ? s.currentModelLabel() : null
      const effort = keepSelection ? s.currentEffortLabel() : null
      const current = currentCodexAccountName(s)
      if (s.currentProvider() === 'codex') feishu.bindSessionModelChecked(s.sessionName, 'codex', model, effort, 'codex-sub')
      codexAccounts.select(s.sessionName, account.id)
      if (s.currentProvider() === 'codex') {
        s.selectedModel = model
        s.selectedEffort = effort
        s.selectedTokenSourceId = 'codex-sub'
      }
      await card.finish({ phase: 'selected', name: account.name, current, selected: account.name, hint: 'restart 直接使用 · 不检查调度门槛' })
      return
    }
    if (command !== 'login') throw new Error('未知 Codex 账号命令')
    if (!userOpenId) throw new Error('无法确认登录发起者')
    const connecting = (message: string) => card.update({ phase: 'connecting', flow: 'login', name, message })
    let installed = false
    await codexLogins.ensureInstalled(async () => {
      installed = true
      await connecting('本机还没有 Codex，正在安装，通常需要一两分钟…')
    })
    // Only a new account needs the default one signed in; an existing account can always be signed in again.
    const adding = !codexAccounts.lookup(argument)
    if (adding) {
      await connecting('正在检查默认账号登录状态…')
      await requireDefaultCodexLogin()
    }
    if (adding || installed) await connecting('正在获取设备码…')
    const account = codexAccounts.ensure(argument)
    if (codexLogins.pending(owner).includes(account.id)) {
      throw new Error(`已有登录任务，请完成授权或发送 codex-login-cancel ${account.id === 'default' ? 'default' : account.name}`)
    }
    if (loginReceipts.has(account.id) || isCodexLoginPending(account.id)) throw new Error('该账号已有登录任务，请等待登录结束')
    await assertCodexAccountFree(s, account.id, false)
    if (codexAccountInUse(account.id)) resume = await s.pauseForCodexLogin(account.id, loginProc)
    const handle = await codexLogins.start(account.id, owner)
    try {
      await card.update({ phase: 'waiting', flow: 'login', name: account.name, verification: { url: handle.verificationUrl, code: handle.userCode },
        message: `${resume ? '本群已暂停，授权结束后自动恢复原会话。' : ''}请在浏览器确认要使用的 ChatGPT 账号，授权后会更新「${account.name}」的登录。`,
        hint: `取消：codex-login-cancel ${account.id === 'default' ? 'default' : account.name}` })
    } catch (error) {
      await codexLogins.cancel(account.id, owner)
      throw error
    }
    const receipt = (async () => {
      let view: CodexAccountCardView
      try {
        const info = await handle.done.catch((error: unknown) => {
          if (error instanceof CodexLoginSavedError) return error
          throw error
        })
        buildTokenSourcesFromConfig()
        getTokenSourceForAccount('codex-sub', account.id)
        const hint = `目录与额度正在后台刷新 · 本群使用：hi ${account.id === 'default' ? 'default' : account.name}`
        if (info instanceof CodexLoginSavedError) {
          logError('session-codex-accounts: login saved but its check failed', info)
          view = { phase: 'warning', name: account.name, title: '登录已保存，检查未完成',
            message: '新的登录已经保存，不用再授权一次。随后的账号检查没有完成，原因见详情。', details: info.message, hint }
        } else view = { phase: 'success', flow: 'login', name: account.name, email: info.email, plan: info.planType, hint }
      } catch (error) {
        view = errorView(error, account.name)
        if (view.phase !== 'cancelled') logError('session-codex-accounts: login failed', error)
      }
      await finishLogin(card, view, resume)
    })()
    loginReceipts.set(account.id, receipt)
    const release = () => { if (loginReceipts.get(account.id) === receipt) loginReceipts.delete(account.id) }
    void receipt.then(release, error => { logError('session-codex-accounts: terminal card write failed', error); release() })
  } catch (error) {
    logError('session-codex-accounts: account command failed', error)
    await finishLogin(card, errorView(error, name), resume)
  }
}

const RESET_MESSAGES: Record<CodexResetOutcome, { phase: CodexAccountCardView['phase']; title: string; message: string }> = {
  reset: { phase: 'success', title: '额度已重置', message: '已使用 1 次重置卡。' },
  alreadyRedeemed: { phase: 'success', title: '本次重置已完成', message: '本次请求此前已处理，没有重复使用重置卡。' },
  nothingToReset: { phase: 'current', title: '无需重置', message: '当前没有符合条件的额度窗口，未使用重置卡。' },
  noCredit: { phase: 'warning', title: '没有可用重置卡', message: '该账号没有可用的重置卡，额度未重置。' },
}

async function runCodexResetCommand(s: Session, argument: string, messageId?: string): Promise<void> {
  let account
  try {
    if (!messageId?.trim()) throw new Error('缺少消息 ID，未使用重置卡；请在群内发送 codex-reset [备注]')
    // An API relay process is never bound to a subscription account; it must not fall back to the default one.
    if (!argument && (!s.proc?.isAlive() || s.proc.provider !== 'codex'
      || s.proc.codexAccountSelectionMode?.() === null || !boundCodexAccount(s.proc)
      || (s.proc.turnRetry?.reason === 'quota' && s.proc.turnRetry.phase === 'waiting'))) {
      throw new Error('当前没有正在使用的 Codex 账号；请用 codex-reset 备注，或 codex-reset default 指定默认账号')
    }
    // Capture the actual account before the first await; a queued preference is not the active account.
    account = argument ? codexAccounts.find(argument) : codexAccounts.get(boundCodexAccount(s.proc)!)
  } catch (error) { logError('session-codex-accounts: quota reset failed', error); await sendErrorCard(s, error); return }
  const card = await CodexAccountCard.open(s.chatId, { phase: 'checking', name: account.name,
    title: '正在使用重置卡', message: '正在提交重置请求…' })
  let result
  try {
    const idempotencyKey = createHash('sha256').update(JSON.stringify(['lodestar-codex-reset', s.chatId, messageId])).digest('hex')
    result = await consumeCodexResetCredit(account.id, idempotencyKey)
  } catch (error) {
    logError('session-codex-accounts: quota reset failed', error)
    await card.finish(errorView(isCodexLoginDead(error) ? codexLoginExpired(account, (error as Error).message) : error, account.name))
    return
  }
  const view = RESET_MESSAGES[result.outcome]
  const usageError = result.usage.state === 'ok' ? undefined : `额度刷新失败：${codexUsageFailure(result.usage)}`
  const details = [usageError, result.cleanupError].filter(Boolean).join('\n')
  // A failed receipt write must not replace a confirmed redemption with a generic failure card.
  await card.finish({ ...view, name: account.name, resetUsage: result.usage,
    ...(details ? { phase: 'warning', details } : {}), hint: 'codex-accounts 查看各账号额度' })
}
