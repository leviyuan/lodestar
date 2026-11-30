/** Configuration edits reproject cached catalogs; network refreshes are owned by the background worker. */

import { readFileSync, realpathSync } from 'node:fs'
import { CONFIG_FILE } from './paths'
import { config, loadConfig, reloadTokenSources, tomlEscape, tomlTableName, type TokenSourceConfig } from './config'
import { buildTokenSourcesFromConfig } from './token-source-builtins'
import { getTokenSourceForAccount, type TokenSourceFactoryDef, type TokenSourceSetup } from './token-source'
import { writeStateFileAtomic } from './state-store'
import { modelList } from './token-source-visibility'
import { sharedTokenSourceConfigs, tokenSourceConfigUpdates } from './token-source-accounts'

/** 改写 config.toml：去掉 `replaced` 认领的整节（节名口径同 parseToml），再在末尾追加新节。
 * 行首为 `[` 的行一律结束上一节，读取器认不出的节头（如含 `]` 的引号节名）也不会被连带删掉。
 * 配置是符号链接（如 dotfiles 管理）时写到链接目标，原子替换不把链接换成普通文件。 */
export function rewriteConfigTables(replaced: (name: string) => boolean, tables: string[], file = realpathSync(CONFIG_FILE),
  existing = readFileSync(file, 'utf8')): void {
  // 逐行状态机找节:节边界 = 行首 [xxx](值里可含 '[',如 slots = "opus=GLM-5.2[1m]",
  // regex 硬截断会吞值,故不用正则切多行节体)。
  let inSection = false
  const kept: string[] = []
  for (const line of existing.split('\n')) {
    if (/^\s*\[/.test(line)) inSection = replaced(tomlTableName(line) ?? '')
    if (!inSection) kept.push(line)
  }
  // 去掉 kept 尾部空行再拼新节,保持节间一个空行的布局。
  while (kept.length && kept[kept.length - 1] === '') kept.pop()
  writeStateFileAtomic(file, kept.join('\n') + '\n\n' + tables.join('\n\n') + '\n')
}

function cfgToToml(id: string, cfg: TokenSourceConfig): string {
  const lines = [`[token_source.${id}]`]
  const push = (k: string, v?: string) => { if (v !== undefined) lines.push(`${k} = "${tomlEscape(v, k)}"`) }
  push('agent', cfg.agent)
  if (cfg.enabled !== undefined) lines.push(`enabled = ${cfg.enabled}`)
  push('display', cfg.display)
  push('auth', cfg.auth)
  push('base_url', cfg.base_url)
  push('auth_token', cfg.auth_token)
  push('api_key', cfg.api_key)
  push('bin', cfg.bin)
  // reclaude 固定组织：漏写会让 md 里的模型维护把来源改绑到 `reclaude org use` 的当前组织。
  push('org', cfg.org)
  push('model', cfg.model)
  push('effort', cfg.effort)
  push('models', cfg.models)
  push('hidden_models', cfg.hidden_models)
  push('shown_models', cfg.shown_models)
  push('custom_models', cfg.custom_models)
  push('slots', cfg.slots)
  push('usage', cfg.usage)
  if (cfg.default !== undefined) lines.push(`default = "${cfg.default}"`)
  return lines.join('\n')
}

/** 新增/覆盖一个 token source:追加 [token_source.<id>] 节到 config.toml。
 * 已存在则与新 cfg 字段级合并(新值优先,旧键保留)—— 重跑 <source>-setup
 * 只更新凭据,不洗掉 models/slots/usage 等既有配置。写完热更新 registry。 */
export function saveTokenSourceConfig(id: string, cfg: TokenSourceConfig): void {
  saveTokenSourceConfigs({ [id]: cfg })
}

/** 多来源迁移一次原子写入；共享账号仍只保存一份凭据。 */
export function saveTokenSourceConfigs(changes: Record<string, TokenSourceConfig>): void {
  if (!Object.keys(changes).length) return
  const file = realpathSync(CONFIG_FILE)
  const existing = readFileSync(file, 'utf8')
  let configs = loadConfig().token_sources
  const updates: Record<string, TokenSourceConfig> = {}
  for (const [id, cfg] of Object.entries(changes)) {
    const changed = tokenSourceConfigUpdates(configs, id, cfg)
    configs = { ...configs, ...changed }
    Object.assign(updates, changed)
  }
  // 余额引用和旧账号冲突必须在写入前暴露；原文件保持不变。
  sharedTokenSourceConfigs(configs)
  const prefix = 'token_source.'
  rewriteConfigTables(name => name.startsWith(prefix) && Object.hasOwn(updates, name.slice(prefix.length).trim()),
    Object.entries(updates).map(([sourceId, value]) => cfgToToml(sourceId, value)), file, existing)
}

let configUpdateTail: Promise<void> = Promise.resolve()
/** config.toml 的所有改写（账号来源与中转站）共用这一队列。 */
export function serializeConfigUpdate<T>(work: () => Promise<T>): Promise<T> {
  const result = configUpdateTail.then(work)
  // 仅释放队列；原始拒绝仍由返回的 result 向调用方传播。
  configUpdateTail = result.then(() => {}, () => {})
  return result
}

async function applyTokenSourceConfig(id: string, cfg: TokenSourceConfig, saved?: () => void): Promise<void> {
  saveTokenSourceConfig(id, cfg)
  saved?.()
  reloadTokenSources()
  buildTokenSourcesFromConfig()
}

export function addTokenSource(id: string, cfg: TokenSourceConfig): Promise<void> {
  return serializeConfigUpdate(() => applyTokenSourceConfig(id, cfg))
}

export class TokenSourceSetupError extends Error {
  constructor(error: unknown, readonly saved: boolean) {
    super(error instanceof Error ? error.message : String(error), { cause: error })
  }
}

/** 群内补配先校验再保存；校验与写入共用队列，失败不会覆盖现有凭据或重建目录。 */
export async function configureTokenSource(def: TokenSourceFactoryDef, cfg: TokenSourceConfig, setup: TokenSourceSetup | undefined = def.setup): Promise<void> {
  let saved = false
  try {
    if (!def.configSectionId || !setup) throw new Error('此来源不支持配置命令')
    const id = def.configSectionId
    const candidateFor = () => {
      const previous = loadConfig().token_sources
      return sharedTokenSourceConfigs({ ...previous, ...tokenSourceConfigUpdates(previous, id, cfg) })[id]
    }
    const candidate = candidateFor()
    // Validation may be slow. It must not hold the local settings queue.
    await setup.validate(candidate)
    await serializeConfigUpdate(async () => {
      if (JSON.stringify(candidateFor()) !== JSON.stringify(candidate)) throw new Error('校验期间账号配置已变化，本次未保存，请重试')
      await applyTokenSourceConfig(id, cfg, () => { saved = true })
    })
  } catch (error) {
    throw new TokenSourceSetupError(error, saved)
  }
}

/** 所有群共用同一账号的列表；在队列内部读取最新列表，避免并发增删互相覆盖。 */
export function editTokenSourceModels(id: string, model: string, action: 'add' | 'remove', accountId = 'default'): Promise<void> {
  return serializeConfigUpdate(async () => {
    const source = getTokenSourceForAccount(id, accountId)
    if (!source?.enabled || !source.modelSelection) throw new Error('此账号不支持维护可选模型列表')
    const selected = source.modelSelection.modelIds.filter(id => source.models.find(entry => entry.model === id)?.origin !== 'custom')
    if (action === 'add') {
      if (source.modelCatalogState?.status !== 'ready') throw new Error(source.modelCatalogState?.error ?? '模型目录未就绪')
      const candidate = source.modelSelection.availableModels.find(entry => entry.model === model)
      if (candidate?.origin === 'custom') throw new Error('补录模型请使用删除操作')
      if (!candidate || (source.modelSelection.mode !== 'catalog' && (candidate.unavailableReason || !candidate.efforts.length))) {
        throw new Error('模型不在允许添加的账号目录中')
      }
      if (selected.includes(model)) throw new Error('模型已在可选列表中')
    } else if (!selected.includes(model)) throw new Error('模型已不在可选列表中')
    const models = action === 'add' ? [...selected, model] : selected.filter(value => value !== model)
    const cfg = config.token_sources[id]
    const isCatalog = source.modelSelection.mode === 'catalog'
    const hidden = modelList(cfg?.hidden_models)
    const autoSelect = source.modelSelection.selectDefaults
    const visibilityKey = source.modelSelection.visibilityKey ?? ((id: string) => id)
    const shown = modelList(cfg?.shown_models)
    const isDefault = autoSelect?.(source.modelSelection.availableModels).includes(model)
    const update: TokenSourceConfig = autoSelect ? {
      hidden_models: (action === 'remove' ? [...new Set([...hidden, ...(isDefault ? [visibilityKey(model)] : []), model])]
        : hidden.filter(id => id !== model && (!isDefault || id !== visibilityKey(model)))).join(','),
      shown_models: (action === 'add' && !isDefault
        ? [...new Set([...shown, model])] : shown.filter(id => id !== model)).join(','),
    } : isCatalog
      ? { hidden_models: (action === 'remove' ? [...new Set([...hidden, model])] : hidden.filter(id => id !== model)).join(',') }
      : { models: models.join(',') }
    await applyTokenSourceConfig(id, update)
    const fresh = getTokenSourceForAccount(id, accountId)
    if (fresh?.modelCatalogState?.status !== 'ready') throw new Error(`配置已保存，但目录刷新失败：${fresh?.modelCatalogState?.error ?? 'MISS'}`)
  })
}

/** 补录接口外的模型；保留已有端点验证，并允许选择请求档位直接使用。 */
export function registerCustomTokenSourceModel(id: string, raw: string, accountId = 'default'): Promise<void> {
  return serializeConfigUpdate(async () => {
    const model = raw.trim()
    if (!model || model.length > 256 || /[\s,`<>\\\u0000-\u001f]/.test(model)) throw new Error('模型 ID 无效，请只填写一个完整模型名')
    const source = getTokenSourceForAccount(id, accountId)
    if (!source?.enabled) throw new Error('账号不可用')
    source.validateCustomModelId?.(model)
    const catalog = source.modelSelection?.availableModels ?? source.models
    if (catalog.some(entry => entry.model.toLowerCase() === model.toLowerCase())) throw new Error('模型已在目录或补录记录中；隐藏项请使用“显示”')
    if (source.modelCatalogState?.status !== 'ready') throw new Error(source.modelCatalogState?.error ?? '模型目录未就绪')
    const cfg = config.token_sources[id]
    await applyTokenSourceConfig(id, { custom_models: [...modelList(cfg?.custom_models), model].join(',') })
    const fresh = getTokenSourceForAccount(id, accountId)
    if (fresh?.modelCatalogState?.status !== 'ready') throw new Error(`补录已保存，但目录刷新失败：${fresh?.modelCatalogState?.error ?? 'MISS'}`)
  })
}

export function removeCustomTokenSourceModel(id: string, model: string, accountId = 'default'): Promise<void> {
  return serializeConfigUpdate(async () => {
    const source = getTokenSourceForAccount(id, accountId)
    const entry = source?.modelSelection?.availableModels.find(entry => entry.model === model)
    if (!source?.enabled || entry?.origin !== 'custom') throw new Error('此模型不是补录项，请使用隐藏操作')
    const cfg = config.token_sources[id] ?? {}
    const refers = (value: string | undefined) => value?.trim().replace(/\[1m\]$/, '') === model.replace(/\[1m\]$/, '')
    const update: TokenSourceConfig = {
      custom_models: modelList(cfg.custom_models).filter(id => !refers(id)).join(','),
      hidden_models: modelList(cfg.hidden_models).filter(id => !refers(id)).join(','),
      ...(cfg.shown_models !== undefined ? { shown_models: modelList(cfg.shown_models).filter(id => !refers(id)).join(',') } : {}),
      ...(cfg.models !== undefined ? { models: modelList(cfg.models).filter(id => !refers(id)).join(',') } : {}),
      ...(refers(cfg.model) ? { model: '', effort: '' } : {}),
      ...(cfg.slots ? { slots: cfg.slots.split(',').filter(slot => !refers(slot.slice(slot.indexOf('=') + 1))).join(',') } : {}),
    }
    await applyTokenSourceConfig(id, update)
    const fresh = getTokenSourceForAccount(id, accountId)
    if (fresh?.modelCatalogState?.status !== 'ready') throw new Error(`补录已删除，但目录刷新失败：${fresh?.modelCatalogState?.error ?? 'MISS'}`)
  })
}
