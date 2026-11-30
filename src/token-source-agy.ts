/**
 * Antigravity CLI（`agy`）来源：Lodestar 只调用本机安装的 agy，登录（OAuth）或 API Key 由用户在 agy 里配置，
 * 这里不读取、不写入、不注入任何凭据或 agy 设置。
 *
 * 启用 = 找得到 agy 命令（`[token_source.agy].bin`、PATH 或官方默认安装目录）；`enabled = false` 关闭。
 * 模型 = 每次目录刷新执行一次 `agy models`。
 * 额度 = 只读的 `agy -p /usage --output-format json`（按模型组的 5h / 周窗口，不耗额度）与按需的 `/credits`（G1 积分），
 * 见 `agy-usage.ts`；每次读取都要起一个 agy 进程，所以后台每 5 分钟读一次，另在 agy 回合结束后补读（`token-source-cache.ts`）。
 */
import { isAgyReasoningEffort } from './agent-process'
import { scrubAgentHostEnv } from './agent-env'
import { AGY_DISPLAY, AGY_LOCATION_HINT, AGY_LOGIN_HINT, findAgy, groupAgyModels, readAgyModels, type AgyCatalogEntry } from './agy'
import { forgetAgyAccount, readAgyQuota } from './agy-usage'
import { ensureDataDir } from './log'
import { DATA_DIR } from './paths'
import { registerTokenSourceFactory, type TokenSource, type UsageSnapshotUnified } from './token-source'
import { modelList } from './token-source-visibility'
import { isUsageAuthError } from './usage-cache'

const DISABLED_REASON = 'Antigravity CLI 已在 Lodestar 中禁用；将 [token_source.agy] 的 enabled 改为 true 或删除该行后启用'
const MISSING_REASON = '未检测到 agy 命令；在运行 Lodestar 的本机安装 Antigravity CLI 后自动启用，也可在 [token_source.agy] 用 bin 指定路径'

/** 测试替换命令查找、目录与额度读取，不探测开发机上真实的 agy。 */
export const agyRuntime = {
  find: (bin: string | undefined): string | null => process.env.NODE_ENV === 'test' ? null : findAgy(bin),
  models: (bin: string, env: NodeJS.ProcessEnv): Promise<AgyCatalogEntry[]> => {
    // 目录查询在 Lodestar 私有数据目录下执行，不碰任何项目目录。
    ensureDataDir()
    return readAgyModels(bin, env, DATA_DIR)
  },
  usage: (bin: string, env: NodeJS.ProcessEnv): Promise<UsageSnapshotUnified> => {
    // 与目录查询相同：私有数据目录、清洗后的环境，只运行不耗额度的只读斜杠命令。
    ensureDataDir()
    return readAgyQuota(bin, env, DATA_DIR)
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
      async readUsage(): Promise<UsageSnapshotUnified> {
        if (!bin) return { state: 'not_applicable', windows: [], reason: unavailable }
        try {
          return await agyRuntime.usage(bin, source.spawnEnv(scrubAgentHostEnv({ ...process.env })))
        } catch (error) {
          // 原因里已有 agy 的原生错误、stderr 末尾与登录/地区提示；认证失败按未登录显示，其余按读取失败（缓存保留上次成功）。
          // 地区不受支持也是 403，不能当成未登录。
          const reason = error instanceof Error ? error.message : String(error)
          const auth = reason.includes(AGY_LOGIN_HINT) || isUsageAuthError(reason) && !reason.includes(AGY_LOCATION_HINT)
          // 已登出：之前记下的档位与积分不能带到重新登录的（可能是另一个）账号上。
          if (auth) forgetAgyAccount(bin)
          return { state: auth ? 'no_credentials' : 'network', windows: [], reason }
        }
      },
    }
    return source
  },
})
