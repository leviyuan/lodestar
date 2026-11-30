import { loadConfig, reloadTokenSources, tomlEscape, type RelayConfig } from './config'
import { buildTokenSourcesFromConfig } from './token-source-builtins'
import { rewriteConfigTables, serializeConfigUpdate } from './token-source-config'
import { fetchRelayModels, relayApiRoot } from './relay-api'
import { listTokenSources, type TokenSource } from './token-source'
import { relayCodexProviderConflicts, relayCodexProviderId } from './token-source-relay'

/** site_id 是 Token Source id `relay:<site_id>:<agent>` 的一部分，也生成 Codex provider id `relay-<site_id>`
 * （记录在原生会话里，不能改名）；Codex 只接受小写 provider id，所以新建或改配置时拒绝大写，不静默转换。 */
export const RELAY_SITE_ID = /^[a-z0-9_.-]{1,96}$/

/** 不同站点标识可能生成同一个 provider id（`a.b`/`a-b`、截断后的长标识），而映射不能改：新建或改配置时，
 * 与其他已有站点的 Codex 视图撞名直接拒绝。手写进配置的撞名由注册表把双方的 Codex 视图标为失败。 */
export function assertRelayCodexProviderAvailable(id: string, protocol: string | undefined,
  relays: Record<string, RelayConfig> = loadConfig().relays): void {
  const others = relayCodexProviderConflicts({ ...relays, [id]: { ...relays[id], protocol } }).get(id)
  if (others?.length) {
    throw new Error(`中转站标识「${id}」与已有站点「${others.join('」「')}」生成相同的 Codex provider id「${relayCodexProviderId(id)}」：`
      + '原生会话记录这个 id，两个站点会续接彼此的会话；请改用其他站点标识')
  }
}

function relayToToml(id: string, value: RelayConfig): string {
  const lines = [`[relay.${id}]`]
  const push = (key: string, item?: string) => { if (item !== undefined) lines.push(`${key} = "${tomlEscape(item, key)}"`) }
  if (value.enabled !== undefined) lines.push(`enabled = ${value.enabled}`)
  push('display', value.display)
  push('api_key', value.api_key)
  push('base_url', value.base_url)
  push('protocol', value.protocol)
  push('balance_script', value.balance_script)
  push('models', value.models)
  push('shown_models', value.shown_models)
  push('hidden_models', value.hidden_models)
  push('custom_models', value.custom_models)
  return lines.join('\n')
}

/** Persist one relay section while preserving every unrelated config section. */
export function saveRelayConfig(id: string, value: RelayConfig): void {
  if (!/^[\w.-]+$/.test(id)) throw new Error('中转站标识只能包含字母、数字、下划线、短横线和点')
  const table = relayToToml(id, value)
  rewriteConfigTables(name => name.startsWith('relay.') && name.slice('relay.'.length).trim() === id, [table])
}

/** Validate a relay endpoint without changing config or the live registry. */
export async function testRelay(value: RelayConfig) {
  const protocol = value.protocol?.trim().toLowerCase()
  if (protocol !== 'anthropic' && protocol !== 'openai') throw new Error('中转站类型必须是 anthropic 或 openai')
  if (!value.api_key?.trim()) throw new Error('中转站 API Key 不能为空')
  const base = relayApiRoot(value.base_url?.trim() ?? '')
  const models = await fetchRelayModels(base, value.api_key, protocol)
  return { base_url: base, protocol, models }
}

/** Validate a relay endpoint before writing its API key to disk. The slow endpoint test
 * stays outside the shared config.toml queue; the write and registry rebuild run inside it.
 * `beforeWrite` re-checks the caller after the probe and the queue wait (Agent API: the
 * session may have been stopped meanwhile); throwing there leaves config untouched. */
export async function configureRelay(id: string, value: RelayConfig, beforeWrite?: () => void): Promise<void> {
  if (!RELAY_SITE_ID.test(id)) throw new Error('中转站标识只能使用小写字母、数字、下划线、短横线和点（最长 96 个字符）：Codex 不接受大写的 provider id')
  assertRelayCodexProviderAvailable(id, value.protocol?.trim().toLowerCase())
  const tested = await testRelay(value)
  await serializeConfigUpdate(async () => {
    beforeWrite?.()
    const current = loadConfig().relays
    // Another site may have been written while the endpoint test ran.
    assertRelayCodexProviderAvailable(id, tested.protocol, current)
    saveRelayConfig(id, { ...current[id], ...value, base_url: tested.base_url, protocol: tested.protocol })
    reloadTokenSources()
    buildTokenSourcesFromConfig()
  })
}

export interface RelayReloadEntry {
  id: string
  siteId: string
  agent: string
  display: string
  enabled: boolean
  status: string
  models: string[]
  error?: string
}

function relayStatus(source: TokenSource): RelayReloadEntry {
  return {
    id: source.id, siteId: source.relaySiteId ?? '', agent: source.agent,
    display: source.display, enabled: source.enabled,
    status: source.modelCatalogState?.status ?? 'idle',
    models: source.models.map(model => model.model),
    ...(source.modelCatalogState?.error ? { error: source.modelCatalogState.error } : {}),
  }
}

/** Rebuild the in-memory registry and refresh only the requested relay views.
 * This is the no-daemon-restart path used by setup commands and Agent API. */
export async function reloadRelays(siteId?: string): Promise<RelayReloadEntry[]> {
  reloadTokenSources()
  buildTokenSourcesFromConfig()
  const sources = listTokenSources().filter(source => source.relaySiteId && (!siteId || source.relaySiteId === siteId))
  await Promise.allSettled(sources.map(source => source.refreshModels()))
  return sources.map(relayStatus)
}

export function configureRelayBalance(id: string, script: string): Promise<void> {
  return serializeConfigUpdate(async () => {
    const current = loadConfig().relays
    const relay = current[id]
    if (!relay) throw new Error(`中转站不存在：${id}`)
    if (!script.trim()) throw new Error('余额脚本路径不能为空')
    saveRelayConfig(id, { ...relay, balance_script: script.trim() })
    reloadTokenSources()
    buildTokenSourcesFromConfig()
  })
}
