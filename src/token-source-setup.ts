/** model 面板的账号启用引导，以及 factory 声明的 <source>-setup 命令。 */

import * as feishu from './feishu'
import { formatFeishuError, redactMemberIds } from './feishu-errors'
import { getTokenSource, tokenSourceFactories, type TokenSource } from './token-source'
import { hasInstalledAgentRuntime } from './agent-updates'
import { addTokenSource, configureTokenSource, TokenSourceSetupError } from './token-source-config'
import type { Session } from './session'
import { codexAccountCard } from './cards/codex-account'
import { config } from './config'
import { logError } from './log'
import { tokenSourceErrorMessage } from './token-source-errors'
import { sharedAccountSourceIds } from './token-source-accounts'
import { agentProviderLabel } from './agent-process'

/** 只控制 Lodestar 的订阅来源；本机 Claude 登录态保持不变。 */
export async function runClaudeSubscriptionCommand(s: Session, action: string): Promise<void> {
  const usage = 'claude-sub 查看状态 · claude-sub on 启用 · claude-sub off 禁用'
  if (action && action !== 'on' && action !== 'off') {
    await feishu.sendText(s.chatId, `用法：${usage}`)
    return
  }
  if (action) {
    try {
      await addTokenSource('claude-sub', { enabled: action === 'on' })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logError('claude subscription setup failed', error)
      await feishu.sendText(s.chatId, `❌ Claude Code 订阅开关更新失败：${reason}`)
      return
    }
  }
  const source = getTokenSource('claude-sub')
  const enabled = config.token_sources['claude-sub']?.enabled !== false
  const state = source?.modelCatalogState
  const lines = [`Claude Code 订阅：${enabled ? '已启用' : '已禁用'}（Lodestar 全局）`]
  if (enabled && (!source?.enabled || state?.status !== 'ready')) {
    lines.push(`可用性 MISS：${state?.error ?? (state?.status === 'loading' || state?.status === 'idle' ? '模型目录缓存尚未就绪，后台刷新中' : '订阅来源不可用')}`)
  }
  lines.push('所有群共用；保留本机登录态。')
  if (!enabled) lines.push('禁止新任务，已在执行的任务继续完成。')
  lines.push(usage)
  await feishu.sendText(s.chatId, lines.join('\n'))
}

/** 按钮处理占着本群的队列，重查最多等这么久；没等到结果时后台继续查。 */
const RECHECK_WAIT_MS = 20_000

/** 当场重查一个来源；失败原因写在来源状态里。返回 false 表示还没等到结果。 */
async function recheckSource(source: TokenSource): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      source.refreshModels().then(() => true, () => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), RECHECK_WAIT_MS) }),
    ])
  } finally { clearTimeout(timer) }
}

/** model 面板「启用」按钮回调:据 factory setup.hint 弹启用引导(codex/native 特例)。 */
export async function onTokenSourceEnable(s: Session, sourceId: string): Promise<void> {
  const ts = getTokenSource(sourceId)
  if (!ts) {
    await feishu.sendText(s.chatId, `❌ 未知 token source: ${sourceId}`)
    return
  }
  if (ts.enabled && ts.modelCatalogState?.status !== 'failed') {
    await feishu.sendText(s.chatId, `${ts.display} 已启用,发 \`model\` 选择。`)
    return
  }
  const def = tokenSourceFactories().find(d => d.setup?.commandSuffix === sourceId || d.configSectionId === sourceId)
  if (def?.setup) {
    const failure = ts.modelCatalogState?.status === 'failed'
      ? `${ts.display} 当前不可用：${tokenSourceErrorMessage(ts.modelCatalogState.error ?? 'MISS')}\n` : ''
    await feishu.sendText(s.chatId, failure + def.setup.hint(ts.display))
  } else if (ts.kind === 'codex-subscription') {
    if (config.token_sources['codex-sub']?.enabled === false) {
      await feishu.sendText(s.chatId, 'Codex 订阅已在 Lodestar 中禁用；将 `[token_source.codex-sub]` 的 `enabled` 改为 `true` 或删除该行后重启生效。')
      return
    }
    // Codex 的状态每 2 小时才在后台更新一次：当场重查，刚装好或刚登录就不会还说旧的原因。
    if (!await recheckSource(ts)) {
      await feishu.sendText(s.chatId, `${ts.display} 还没查到结果，稍后再点一次「启」；没登录过可以直接发送 codex-login。`)
      return
    }
    const state = ts.modelCatalogState
    if (ts.enabled && state?.status === 'ready') {
      await feishu.sendText(s.chatId, `${ts.display} 已启用,发 \`model\` 选择。`)
      return
    }
    const installed = hasInstalledAgentRuntime('codex')
    if (installed && state?.error && !/未登录|not authenticated/i.test(state.error)) {
      await feishu.sendText(s.chatId, `${ts.display} 当前不可用：${tokenSourceErrorMessage(state.error)}\n处理后再点一次「启」重新检查。`)
      return
    }
    const message = installed ? 'Codex 还没有登录。发送 codex-login，按卡片提示在浏览器里授权即可。'
      : '本机还没有 Codex。发送 codex-login 会先自动安装，再按卡片提示在浏览器里授权。'
    const hint = '默认：codex-login · 额外：codex-login 备注'
    let failure: unknown
    const sent = await feishu.sendCard(s.chatId, codexAccountCard({ phase: 'warning', title: '需要登录', message, hint }),
      error => { failure = error })
    if (!sent) {
      const notice = `${message}\n${hint}\n⚠️ Codex 登录引导卡片发送失败\n${redactMemberIds(formatFeishuError(failure))}`
      if (!await feishu.sendTextRaw(s.chatId, notice)) throw new Error(notice)
    }
  } else if (ts.kind === 'claude-subscription') {
    await feishu.sendText(s.chatId, config.token_sources['claude-sub']?.enabled === false
      ? 'Claude Code 订阅已在 Lodestar 中禁用。发送 `claude-sub on` 启用，所有群共用，本机登录态保持不变。'
      : ts.modelCatalogState?.error ?? '请在运行 Lodestar 的本机执行 `lodestar claude default auth login` 登录 Claude 订阅，完成后等待后台刷新，发送 `md` 查看状态。')
  } else if (ts.kind === 'reclaude' || ts.kind === 'agy') {
    // 不可用原因由来源给出：未安装、被配置禁用、未登录、组织未绑定或目录读取失败。
    // 两者都没有凭据配置命令：登录与 API Key 由各自的命令行工具管理。
    await feishu.sendText(s.chatId, `${ts.display} 当前不可用：${ts.modelCatalogState?.error ?? 'MISS'}\n处理后等待后台刷新（约 5 分钟），或重启 Lodestar 后发送 \`md\` 查看状态。`)
  }
}

/** `<source>-setup <args>` generic:解析 → 校验候选凭据 → 写 config + 全量刷新 models。
 *  commandSuffix 不匹配 / 无 setup → 报错(订阅登录无此命令)。 */
export async function runTokenSourceSetup(s: Session, sourceId: string, args: string): Promise<void> {
  const def = tokenSourceFactories().find(d => d.setup?.commandSuffix === sourceId)
  const setup = def?.setup
  if (!def || !setup || !def.configSectionId) {
    await feishu.sendText(s.chatId, `❌ 未知或不可配置的 source: ${sourceId}`)
    return
  }
  const parsed = setup.parseArgs(args)
  if ('error' in parsed) {
    await feishu.sendText(s.chatId, parsed.error)
    return
  }
  await feishu.sendText(s.chatId, '正在后台校验账号配置，完成后会返回结果；其他操作可继续使用。')
  let saved = false
  try {
    await configureTokenSource(def, parsed.config, setup)
    saved = true
    const ts = getTokenSource(def.configSectionId)
    const related = sharedAccountSourceIds(def.configSectionId).map(id => getTokenSource(id))
    const failed = related.find(source => source?.modelCatalogState?.status !== 'ready')
    if (failed?.modelCatalogState?.status === 'failed' || related.some(source => !source)) {
      const reason = tokenSourceErrorMessage(failed?.modelCatalogState?.error ?? '模型目录尚未就绪', [parsed.config.api_key, parsed.config.auth_token])
      await feishu.sendText(s.chatId, `❌ ${ts?.display ?? sourceId} 凭据校验通过、配置已保存，但暂不可用：${reason}\n处理后等待后台刷新，发送 md 查看状态。`)
      return
    }
    const agents = [...new Set(related.filter((source): source is NonNullable<typeof source> => !!source).map(source => agentProviderLabel(source.agent)))]
    await feishu.sendText(s.chatId, `✅ ${ts!.display} 校验通过，配置已保存。${agents.length > 1 ? `${agents.join(' 和 ')} 共用该账号。` : ''}目录与额度在后台刷新；发送 md 查看模型。`)
  } catch (e: any) {
    const state = saved || e instanceof TokenSourceSetupError && e.saved ? '配置已保存，但后续处理失败' : '配置失败，未保存，原配置保持不变'
    const reason = tokenSourceErrorMessage(e, [parsed.config.api_key, parsed.config.auth_token])
    await feishu.sendText(s.chatId, `❌ ${state}：${reason}`)
  }
}
