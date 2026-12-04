/**
 * Codex 订阅 token source(ChatGPT login)—— 自包含 provider 模块。
 *
 * 模型 = app-server `model/list` 动态拉(per-model effort、过滤 hidden);
 * 额度 = account/rateLimits/read；默认账号由原生认证接口确认（含系统钥匙串）。
 * 模块加载时 registerTokenSourceFactory 声明式登记。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasInstalledAgentRuntime } from './agent-updates'
import { config, type TokenSourceConfig } from './config'
import { logError } from './log'
import {
  type TokenSource,
  type UsageSnapshotUnified,
  type UsageWindowUnified,
  scrubAnthropicEnv,
  registerTokenSourceFactory,
} from './token-source'
import { peekSuccessfulUsage, readUsage, type UsageSnapshot, type UsageWindow } from './usage'
import { fetchCodexModels } from './token-source-models'
import type { AgentReasoningEffort } from './agent-process'
import { codexAccounts, DEFAULT_CODEX_ACCOUNT } from './codex-accounts'
import { withModelVisibility } from './token-source-visibility'

type Env = Record<string, string | undefined>

function windowToUnified(w: UsageWindow, kind: string, label: string): UsageWindowUnified {
  return { kind, label, percent: w.percent, resetsAt: w.resetsAt }
}

/** Display only the authoritative main quota, as the footer and account cards do.
 * Model-specific buckets remain in the snapshot for quota scheduling. */
export function codexUsageToUnified(s: UsageSnapshot): UsageSnapshotUnified {
  if (s.state !== 'ok') {
    return {
      state: s.state === 'auth_failed' ? 'no_credentials'
        : s.state === 'no_credentials' ? 'no_credentials'
        : s.state === 'rate_limited' ? 'rate_limited'
        : 'network',
      windows: [],
      resetCredits: null,
      credits: null,
      ...(s.state === 'network' && s.reason ? { reason: s.reason } : {}),
    }
  }
  const windows: UsageWindowUnified[] = []
  if (s.fiveHour) windows.push(windowToUnified(s.fiveHour, 'fiveHour', '5h 窗口'))
  if (s.weekly) windows.push(windowToUnified(s.weekly, 'weekly', '周配额'))
  return { state: 'ok', planLabel: s.subscriptionType, windows, fetchedAt: s.fetchedAt,
    resetCredits: s.resetCredits ?? null, credits: s.credits ?? null }
}

const CODEX_DISABLED_REASON = 'Codex 订阅已在 Lodestar 中禁用；将 [token_source.codex-sub] 的 enabled 改为 true 或删除该行后启用'
const CODEX_RUNTIME_MISSING_REASON = 'codex runtime 未安装，请运行 lodestar update --agents-only'
const CODEX_AUTH_MISSING_REASON = 'Codex 订阅未登录；发送 codex-login 或 codex-login 备注完成授权'
let confirmedDefaultRevision: string | null = null

function hasCodexAuthFile(accountId: string): boolean {
  return existsSync(join(codexAccounts.home(accountId), 'auth.json'))
}

/** True only when `auth.json` holds ChatGPT subscription credentials (or is unreadable/corrupted so
 * its failure stays visible). An API-key-only or empty `auth.json` is not a ChatGPT subscription. */
function hasCodexSubscriptionAuthFile(accountId: string): boolean {
  const file = join(codexAccounts.home(accountId), 'auth.json')
  if (!existsSync(file)) return false
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true
    if (parsed.auth_mode === 'apikey') return false
    if ('tokens' in parsed) return Boolean(parsed.tokens && typeof parsed.tokens === 'object')
    if ('OPENAI_API_KEY' in parsed) return false
    return Object.keys(parsed).length > 0
  } catch {
    return true
  }
}

/** Default auth can live in an OS keyring or managed store. When the Codex runtime is installed
 * we probe native `account/read`; without an installed runtime (e.g. `lodestar setup` skipped Codex)
 * there is nothing to probe and the source stays disabled. */
function codexAccountUnavailableReason(accountId: string, cfg: TokenSourceConfig): string | null {
  if (cfg.enabled === false) return CODEX_DISABLED_REASON
  if (!hasInstalledAgentRuntime('codex')) return CODEX_RUNTIME_MISSING_REASON
  if (accountId !== DEFAULT_CODEX_ACCOUNT && !hasCodexAuthFile(accountId)) return CODEX_AUTH_MISSING_REASON
  return null
}

registerTokenSourceFactory({
  kind: 'codex-subscription',
  // codex 登录态走本地 ~/.codex,但 config [token_source.codex-sub] 可选覆盖
  // display/model/effort/models(codex app-server 动态拉,config 只做 pin)。
  configSectionId: 'codex-sub',
  build: (cfg: TokenSourceConfig): TokenSource => {
    const children = new Map<string, { revision: string; source: TokenSource }>()
    const make = (accountId: string): TokenSource => {
      const unavailable = codexAccountUnavailableReason(accountId, cfg)
      const enabled = unavailable === null
      const cfgDefaultModel = cfg.model?.trim() || undefined
      const cfgEffort = (cfg.effort?.trim() || undefined) as AgentReasoningEffort | undefined
      const ts: TokenSource = {
        id: 'codex-sub',
        kind: 'codex-subscription',
        agent: 'codex',
        display: cfg.display?.trim() || 'Codex 订阅',
        spawnRevision: JSON.stringify([cfg.model, cfg.effort, codexAccounts.revision(accountId)]),
        enabled,
        models: [],
        modelCatalogState: { status: enabled ? 'idle' : 'disabled', updatedAt: Date.now(), ...(unavailable ? { error: unavailable } : {}) },
        defaultModel: cfgDefaultModel ?? '',
        async refreshModels(): Promise<void> {
          const reason = codexAccountUnavailableReason(accountId, cfg)
          ts.enabled = reason === null
          if (!ts.enabled) {
            ts.models = []
            ts.modelCatalogState = { status: 'disabled', updatedAt: Date.now(), ...(reason ? { error: reason } : {}) }
            return
          }
          const revision = codexAccounts.revision(accountId)
          ts.modelCatalogState = { status: 'loading', updatedAt: null }
          try {
            ts.models = await fetchCodexModels(accountId)
            if (accountId === DEFAULT_CODEX_ACCOUNT) confirmedDefaultRevision = revision
            // config effort pin:把订阅默认 effort 覆盖为用户选择(per-model 仍可用)。
            if (cfgEffort) {
              for (const m of ts.models) m.defaultEffort = cfgEffort
            }
            // 默认模型:config model 键优先;未配 → 动态列表第一个(app-server 自己
            // 的首选顺序,订阅语义明确,不重排)。
            if (!cfgDefaultModel) ts.defaultModel = ts.models[0]?.model ?? ''
            ts.modelCatalogState = { status: 'ready', updatedAt: Date.now() }
          } catch (e: any) {
            ts.models = []
            if (accountId === DEFAULT_CODEX_ACCOUNT && e?.accountConfirmed === true) {
              confirmedDefaultRevision = revision
            }
            if (e?.code === 'CODEX_AUTH_MISSING') {
              if (accountId === DEFAULT_CODEX_ACCOUNT && confirmedDefaultRevision === revision) confirmedDefaultRevision = null
              ts.enabled = false
              logError('codex model catalog authentication missing', e)
            } else {
              // Default account starts optimistically enabled so native `account/read` can discover OS keyring auth.
              // If the probe failed before confirming a ChatGPT account on a device with no local subscription `auth.json`,
              // no prior confirmed login for this revision, and no prior quota snapshot, mark disabled so
              // unconfigured devices never display `Codex·默认　MISS`.
              const noEstablishedDefault = accountId === DEFAULT_CODEX_ACCOUNT
                && confirmedDefaultRevision !== revision
                && !hasCodexSubscriptionAuthFile(accountId)
                && peekSuccessfulUsage(accountId) === null
              if (noEstablishedDefault && e?.accountConfirmed !== true) {
                ts.enabled = false
                logError('codex model catalog probe failed', e)
              }
            }
            ts.modelCatalogState = { status: ts.enabled ? 'failed' : 'disabled', updatedAt: Date.now(), error: e?.message ?? String(e) }
          }
        },
        spawnEnv(base: Env): Env {
          const out = scrubAnthropicEnv(base)
          Object.assign(out, config.codex.env)
          return codexAccounts.env(accountId, out)
        },
        resolveSpawnModel(model: string): string {
          return model
        },
        async readUsage(): Promise<UsageSnapshotUnified> {
          if (!ts.enabled) {
            return { state: 'not_applicable', windows: [], ...(ts.modelCatalogState?.error ? { reason: ts.modelCatalogState.error } : {}) }
          }
          return codexUsageToUnified(await readUsage(accountId))
        },
      }
      return ts
    }
    const root = make(DEFAULT_CODEX_ACCOUNT)
    root.forAccount = accountId => {
      if (accountId === DEFAULT_CODEX_ACCOUNT) return root
      const revision = codexAccounts.revision(accountId)
      const current = children.get(accountId)
      if (current?.revision === revision) return current.source
      const source = withModelVisibility(make(accountId), cfg)
      children.set(accountId, { revision, source })
      return source
    }
    return root
  },
})
