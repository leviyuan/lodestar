import { config, type ProjectProfile } from './config'
import type {
  AgentProcess,
  AgentProvider,
  AgentReasoningEffort,
} from './agent-process'
import { isAgyReasoningEffort, isClaudeReasoningEffort, isDshReasoningEffort } from './agent-process'
import { DshProcess } from './dsh-process'
import { AgyProcess, AGY_FORK_UNSUPPORTED } from './agy-process'
import { agyCatalogModel, agyLaunchModel } from './agy'
import { existsSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { ClaudeAgentProcess, assertClaudeCodeAvailable } from './claude-agent-process'
import { claudeTranscriptPath } from './claude-transcript'
import { CodexProcess, isCodexReasoningEffort } from './codex-process'
import type { ConversationLaunch } from './conversation'
import { getTokenSource, getTokenSourceForAccount, listTokenSources, tokenSourceProcessRevision, tokenSourceRuntimeModel, type TokenSource } from './token-source'
import { bindProcessCodexAccount, DEFAULT_CODEX_ACCOUNT } from './codex-accounts'
import { CodexAccountProcess } from './codex-account-process'
import { bindProcessClaudeAccount, claudeAccounts, DEFAULT_CLAUDE_ACCOUNT } from './claude-accounts'
import { selectClaudeAccount } from './claude-account-selection'

export interface AgentLaunchOptions {
  provider: AgentProvider
  workDir: string
  tokenSourceId: string | null
  codexAccountId?: string
  /** null = automatic; an id = explicit first choice. Undefined is a raw control/test launch. */
  codexAccountPreference?: string | null
  /** Internal raw launch: user explicitly chose this account; let native Codex validate it. */
  codexManualAccount?: boolean
  claudeAccountId?: string
  /** null = automatic at startup; an account id = this launch only. No mid-turn rotation. */
  claudeAccountPreference?: string | null
  /** Conversation's original account; only consulted when every usable account is out of quota. */
  claudeExhaustedFallbackAccountId?: string | null
  /** Existing active chats, excluding the Session whose prospective launch is being ranked. */
  claudeActiveSessions?: ReadonlyMap<string, number>
  model?: string
  effort?: AgentReasoningEffort
  launch?: ConversationLaunch
  developerInstructions?: string
  /** Service/application calls cannot wait for a human or another Agent to answer. */
  allowUserInput?: boolean
  /** 只问一句话、不给工具；目前只有 Claude Code 与 DSH 支持（起群名备注，`btw-note.ts`）。 */
  textOnly?: boolean
  /** Claude Code 主会话专用：给模型 `send_to_user` 工具（`claude-user-message.ts`）。 */
  userMessageTool?: boolean
  profile?: ProjectProfile
  managedSkillPluginPath?: string
  hostEnv?: Record<string, string | undefined>
  serviceName?: string
}

export interface CreatedAgentProcess {
  process: AgentProcess
  sourceRevision: string | null
}

/** A launcher source (reclaude) keeps conversations in its own directory, apart from the
 * store every other Claude source shares. Continuing a conversation in a process that reads
 * the other store fails natively with a bare "not found"; say what happened instead. */
function assertClaudeHistoryReachable(source: TokenSource, launch: ConversationLaunch | undefined, workDir: string): void {
  if (!launch || launch.kind === 'fresh') return
  const { sessionId, cwd } = launch.source
  const recorded = (configDir: string) =>
    existsSync(claudeTranscriptPath(cwd ?? workDir, sessionId, { configDir, projectDirName: '' }))
  const own = source.claudeHistoryDir
  if (own) {
    if (recorded(own)) return
    // 换了 reclaude 组织：来源没变，md 切不回去；记录留在并列的另一个组织绑定目录里，
    // 要让 reclaude 重新选中原组织。
    if (source.kind === 'reclaude' && otherBindingRecorded(own, recorded)) {
      throw new Error(`该会话的记录保存在 ${source.display} 的另一个组织下（各组织的会话记录各自独立），当前组织无法续接。在本机执行 reclaude org use <原组织 ID>，或在 [token_source.reclaude] 配置 org = "<原组织 ID>"，等下一次目录刷新后继续；也可发送 hi 开始新会话`)
    }
    throw new Error(`该会话的记录不在 ${source.display} 的会话目录中（${source.display} 与其他 Claude 来源的会话记录各自独立），无法在这里续接。发送 hi 开始新会话，或用 md 切回原来源后继续`)
  }
  const owner = listTokenSources().find(other => other.claudeHistoryDir && recorded(other.claudeHistoryDir))
  if (owner) {
    throw new Error(`该会话的记录保存在 ${owner.display} 的会话目录中（${owner.display} 与其他 Claude 来源的会话记录各自独立），${source.display} 无法续接。发送 hi 开始新会话，或用 md 切回 ${owner.display} 后继续`)
  }
  // 记录在 reclaude 当前组织以外的绑定目录：切回 reclaude 之外还要让它选回原组织。
  const otherOrg = listTokenSources().find(other => other.kind === 'reclaude' && other.claudeHistoryDir
    && otherBindingRecorded(other.claudeHistoryDir, recorded))
  if (otherOrg) {
    throw new Error(`该会话的记录保存在 ${otherOrg.display} 的另一个组织下（各组织与其他 Claude 来源的会话记录各自独立），${source.display} 无法续接。用 md 切回 ${otherOrg.display}，并在本机执行 reclaude org use <原组织 ID> 或在 [token_source.reclaude] 配置 org = "<原组织 ID>"，等下一次目录刷新后继续；也可发送 hi 开始新会话`)
  }
}

/** reclaude keeps each organization's binding directory side by side
 * (`<data>/claude/accounts/org-<id>/config` or the older device layout, see `parseReclaudeStatus`); a record in a sibling
 * binding was written under another organization of the same reclaude. */
function otherBindingRecorded(own: string, recorded: (configDir: string) => boolean): boolean {
  const binding = dirname(own)
  const accounts = dirname(binding)
  if (basename(own) !== 'config' || basename(accounts) !== 'accounts') return false
  let siblings: string[]
  try { siblings = readdirSync(accounts) } catch { return false }
  return siblings.some(name => name !== basename(binding) && recorded(join(accounts, name, basename(own))))
}

/** Single source of truth for main Sessions and delegated agents, including
 * their native delegation capabilities. */
export function createAgentProcess(opts: AgentLaunchOptions): CreatedAgentProcess {
  if (opts.provider === 'codex' && opts.tokenSourceId === 'codex-sub' && opts.codexAccountPreference !== undefined) {
    if (!opts.model && !opts.codexAccountPreference) throw new Error('Codex 自动选号需要明确模型')
    const process = new CodexAccountProcess({
      model: opts.model ?? '', effort: opts.effort, preferred: opts.codexAccountPreference,
      workDir: opts.workDir, launch: opts.launch ?? { kind: 'fresh' },
      create: (accountId, launch, manual, model, effort) => createAgentProcess({ ...opts, model, effort,
        codexAccountPreference: undefined, codexManualAccount: manual, codexAccountId: accountId, launch }),
    })
    return { process, sourceRevision: null }
  }
  const claudeSubscription = opts.provider === 'claude' && opts.tokenSourceId === 'claude-sub'
  if (claudeSubscription && config.token_sources?.['claude-sub']?.enabled === false) {
    throw new Error('Claude 订阅已禁用；发送 claude-sub on 启用')
  }
  const managedClaudeAccount = claudeSubscription
    && (opts.claudeAccountPreference !== undefined || opts.claudeAccountId !== undefined)
  const accountId = claudeSubscription
    ? opts.claudeAccountPreference !== undefined
      ? selectClaudeAccount({ model: opts.model ?? '', effort: opts.effort, preferred: opts.claudeAccountPreference,
        activeSessions: opts.claudeActiveSessions,
        exhaustedFallbackAccountId: opts.claudeExhaustedFallbackAccountId })
      : opts.claudeAccountId ?? DEFAULT_CLAUDE_ACCOUNT
    : opts.codexAccountId ?? DEFAULT_CODEX_ACCOUNT
  const source = getTokenSourceForAccount(opts.tokenSourceId, accountId)
  const manual = opts.provider === 'codex' && opts.tokenSourceId === 'codex-sub' && opts.codexManualAccount === true
    || claudeSubscription && typeof opts.claudeAccountPreference === 'string'
  if (opts.tokenSourceId && !source) throw new Error(`token source not found: ${opts.tokenSourceId}`)
  if (opts.provider === 'claude' && !source) throw new Error('Claude 账号来源未选择，请通过 md 选择 Claude Code 订阅或已配置的第三方账号')
  if (source && !source.enabled && !manual) throw new Error(`token source disabled: ${source.id}`)
  if (source && source.agent !== opts.provider) {
    throw new Error(`token source ${source.id} belongs to ${source.agent}, not ${opts.provider}`)
  }
  if (!manual && source?.modelCatalogState?.status === 'failed') {
    throw new Error(`model catalog refresh failed for ${source.id}: ${source.modelCatalogState.error ?? 'MISS'}`)
  }
  if (!manual && (source?.modelCatalogState?.status === 'idle' || source?.modelCatalogState?.status === 'loading')) {
    throw new Error(`model catalog is not ready for ${source.id}: ${source.modelCatalogState.status}`)
  }
  const requestedModel = opts.model || source?.defaultModel || undefined
  const sourceRevision = tokenSourceProcessRevision(source, requestedModel)
  const entry = !manual && source && tokenSourceRuntimeModel(source, requestedModel)
  if (!manual && source && requestedModel && !entry) {
    throw new Error(`model is not present in token source ${source.id}: ${requestedModel}`)
  }
  if (!manual && entry && (entry.unavailableReason || !entry.efforts.length || (opts.effort !== undefined && !entry.efforts.includes(opts.effort)))) {
    throw new Error(`model effort unavailable: ${source!.id}/${requestedModel}/${opts.effort ?? 'MISS'}`)
  }
  const model = !manual && source && requestedModel
    ? source.resolveSpawnModel(requestedModel)
    : requestedModel
  if (requestedModel && !model) throw new Error(`model did not resolve: ${opts.tokenSourceId ?? 'default'}/${requestedModel}`)
  const transformEnv = source ? (base: Record<string, string | undefined>) => source.spawnEnv(base, model) : undefined

  if (opts.provider === 'dsh') {
    if (!source || !model || !isDshReasoningEffort(opts.effort)) throw new Error('DSH requires a configured source, model and valid effort')
    return { process: new DshProcess({ ...opts, model, effort: opts.effort,
      tokenSourceId: source.id, transformEnv }), sourceRevision }
  }

  if (opts.provider === 'agy') {
    if (opts.launch?.kind === 'fork') throw new Error(AGY_FORK_UNSUPPORTED)
    if (!source || !model || !isAgyReasoningEffort(opts.effort)) throw new Error('Antigravity CLI 需要已启用的来源、模型和有效档位')
    if (!source.agyCommand) throw new Error(source.modelCatalogState?.error ?? '未检测到 agy 命令')
    const sourceId = source.id
    // 换模型时按当时的目录解析 slug：来源实例可能已经因配置或刷新而重建。
    const resolveModelSlug = (candidate: string, effort: AgentReasoningEffort) =>
      agyLaunchModel(getTokenSource(sourceId) ?? source, candidate, effort)
    const modelSlug = resolveModelSlug(model, opts.effort)
    if (!modelSlug) throw new Error(`Antigravity 模型目录中没有 ${model}/${opts.effort}`)
    return { process: new AgyProcess({
      workDir: opts.workDir,
      tokenSourceId: sourceId,
      command: source.agyCommand,
      model,
      effort: opts.effort,
      modelSlug,
      resolveModelSlug,
      isCatalogModel: (candidate, effort) => agyCatalogModel(getTokenSource(sourceId) ?? source, candidate, effort),
      launch: opts.launch,
      // 经 ACP 的系统提示追加下发：新建与续接（含委派续跑）都以本次启动的约定为准。
      developerInstructions: opts.developerInstructions,
      ...(opts.allowUserInput === false ? { allowUserInput: false } : {}),
      ...(opts.profile ? { profile: opts.profile } : {}),
      hostEnv: opts.hostEnv,
      transformEnv,
    }), sourceRevision }
  }

  if (opts.provider === 'claude') {
    assertClaudeCodeAvailable()
    if (!isClaudeReasoningEffort(opts.effort)) throw new Error(`invalid Claude effort: ${opts.effort ?? 'MISS'}`)
    if (source) assertClaudeHistoryReachable(source, opts.launch, opts.workDir)
    if (managedClaudeAccount) claudeAccounts.prepareShared(accountId)
    const releaseAccount = managedClaudeAccount ? claudeAccounts.acquireUse(accountId) : undefined
    let process: ClaudeAgentProcess
    try {
      process = new ClaudeAgentProcess({
        workDir: opts.workDir,
        model,
        effort: opts.effort,
        ...(opts.launch?.kind === 'fresh' || !opts.launch
          ? {}
          : {
              resumeSessionId: opts.launch.source.sessionId,
              ...(opts.launch.kind === 'fork' ? { forkSession: true } : {}),
              ...(opts.launch.kind === 'fork' && opts.launch.through?.provider === 'claude'
                ? { resumeSessionAt: opts.launch.through.id }
                : {}),
            }),
        ...(opts.developerInstructions ? { appendSystemPrompt: opts.developerInstructions } : {}),
        ...(opts.allowUserInput === false ? { allowUserInput: false } : {}),
        ...(opts.textOnly ? { textOnly: true } : {}),
        ...(opts.userMessageTool ? { userMessageTool: true } : {}),
        ...(opts.profile ? { profile: opts.profile } : {}),
        ...(source ? { settingSources: source.settingSources ?? ['project', 'local'] } : {}),
        ...(source?.claudeSettings ? { settings: source.claudeSettings } : {}),
        ...(source?.validateClaudeAccount ? { validateAccount: source.validateClaudeAccount } : {}),
        ...(source?.claudeLauncher ? { launcher: source.claudeLauncher } : {}),
        ...(opts.managedSkillPluginPath ? { managedSkillPluginPath: opts.managedSkillPluginPath } : {}),
        tokenSourceId: source?.id ?? null,
        transformEnv,
        hostEnv: opts.hostEnv,
      })
    } catch (error) {
      releaseAccount?.()
      throw error
    }
    if (claudeSubscription) bindProcessClaudeAccount(process, accountId)
    if (releaseAccount) process.once('exit', releaseAccount)
    return { process, sourceRevision }
  }

  if (opts.effort !== undefined && !isCodexReasoningEffort(opts.effort)) throw new Error(`invalid Codex effort: ${opts.effort}`)
  const process = new CodexProcess({
    workDir: opts.workDir,
    model,
    effort: opts.effort,
    launch: opts.launch,
    ...(opts.developerInstructions ? { appendSystemPrompt: opts.developerInstructions } : {}),
    ...(opts.allowUserInput === false ? { allowUserInput: false } : {}),
    tokenSourceId: source?.id ?? null,
    transformEnv,
    hostEnv: opts.hostEnv,
    serviceName: opts.serviceName,
    codexAccountId: accountId,
    ...(source?.codexApiProvider ? { apiProvider: source.codexApiProvider } : {}),
  })
  if (!source?.codexApiProvider) bindProcessCodexAccount(process, accountId)
  return { process, sourceRevision }
}
