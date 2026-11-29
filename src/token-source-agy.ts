/**
 * Antigravity CLI（`agy`）来源：Lodestar 只调用本机安装的 agy，登录（OAuth）或 API Key 由用户在 agy 里配置，
 * 这里不读取、不写入、不注入任何凭据或 agy 设置。
 *
 * 启用 = 找得到 agy 命令（`[token_source.agy].bin`、PATH 或官方默认安装目录）；`enabled = false` 关闭。
 * 模型 = 每次目录刷新执行一次 `agy models`；额度不读取（不适用）。
 */
import { isAgyReasoningEffort } from './agent-process'
import { scrubAgentHostEnv } from './agent-env'
import { AGY_DISPLAY, findAgy, groupAgyModels, readAgyModels, type AgyCatalogEntry } from './agy'
import { ensureDataDir } from './log'
import { DATA_DIR } from './paths'
import { registerTokenSourceFactory, type TokenSource } from './token-source'
import { modelList } from './token-source-visibility'

const DISABLED_REASON = 'Antigravity CLI 已在 Lodestar 中禁用；将 [token_source.agy] 的 enabled 改为 true 或删除该行后启用'
const MISSING_REASON = '未检测到 agy 命令；在运行 Lodestar 的本机安装 Antigravity CLI 后自动启用，也可在 [token_source.agy] 用 bin 指定路径'

/** 测试替换命令查找与目录读取，不探测开发机上真实的 agy。 */
export const agyRuntime = {
  find: (bin: string | undefined): string | null => process.env.NODE_ENV === 'test' ? null : findAgy(bin),
  models: (bin: string, env: NodeJS.ProcessEnv): Promise<AgyCatalogEntry[]> => {
    // 目录查询在 Lodestar 私有数据目录下执行，不碰任何项目目录。
    ensureDataDir()
    return readAgyModels(bin, env, DATA_DIR)
  },
}

registerTokenSourceFactory({
  kind: 'agy',
  configSectionId: 'agy',
  build(cfg): TokenSource {
    let bin: string | null = null
    let unavailable: string | undefined
    if (cfg.enabled === false) unavailable = DISABLED_REASON
    else {
      try {
        bin = agyRuntime.find(cfg.bin)
        if (!bin) unavailable = MISSING_REASON
      } catch (error) { unavailable = error instanceof Error ? error.message : String(error) }
    }
    const configuredModel = cfg.model?.trim() || undefined
    const configuredEffort = cfg.effort?.trim() || undefined
    const source: TokenSource = {
      id: 'agy', kind: 'agy', agent: 'agy',
      display: cfg.display?.trim() || AGY_DISPLAY,
      enabled: bin !== null, models: [], defaultModel: configuredModel ?? '',
      modelCatalogState: bin ? { status: 'idle', updatedAt: Date.now() } : { status: 'disabled', updatedAt: Date.now(), error: unavailable },
      ...(bin ? { agyCommand: bin } : {}),
      // 原样传递已清洗的宿主环境：登录态与 API Key 归 agy 自己管理。
      spawnEnv(base) { return { ...base } },
      resolveSpawnModel(model) { return model },
      async refreshModels() {
        source.models = []
        if (!bin) {
          source.enabled = false
          source.modelCatalogState = { status: 'disabled', updatedAt: Date.now(), error: unavailable }
          return
        }
        source.modelCatalogState = { status: 'loading', updatedAt: null }
        try {
          if (configuredEffort && !isAgyReasoningEffort(configuredEffort)) {
            throw new Error(`[token_source.agy].effort 无效: ${configuredEffort}（可选 low、medium、high、xhigh、max；没有档位后缀的模型为 default）`)
          }
          const models = groupAgyModels(await agyRuntime.models(bin, source.spawnEnv(scrubAgentHostEnv({ ...process.env }))), configuredEffort)
          if (!models.length) throw new Error('agy models 没有列出任何模型')
          const customIds = [...modelList(cfg.custom_models), ...modelList(cfg.models)]
          if (configuredModel && !models.some(model => model.model === configuredModel) && !customIds.includes(configuredModel)) {
            throw new Error(`Antigravity 默认模型不在 agy models 目录中且未补录: ${configuredModel}`)
          }
          const defaultEntry = models.find(model => model.model === configuredModel)
          if (configuredEffort && defaultEntry && !(defaultEntry.efforts as string[]).includes(configuredEffort)) {
            throw new Error(`Antigravity 默认模型 ${configuredModel} 不支持 effort: ${configuredEffort}`)
          }
          // agy models 没有默认标记：未配置时用目录列出的第一个模型。
          source.defaultModel = configuredModel ?? models[0]!.model
          source.models = models
          source.modelCatalogState = { status: 'ready', updatedAt: Date.now() }
        } catch (error) {
          source.models = []
          source.modelCatalogState = { status: 'failed', updatedAt: Date.now(), error: error instanceof Error ? error.message : String(error) }
          throw error
        }
      },
      async readUsage() {
        return { state: 'not_applicable', windows: [], reason: bin ? 'Lodestar 不读取 Antigravity CLI 额度' : unavailable }
      },
    }
    return source
  },
})
