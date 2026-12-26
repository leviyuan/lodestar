import { config } from './config'

export function claudeModelKey(model: string): string {
  return model.startsWith('claude:') ? model : `claude:${model}`
}

/** 官方来源只有 Claude 模型；第三方来源按模型名认（中转站和 OpenRouter 也能接 Claude）。 */
export function runsClaudeModel(sourceKind: string | undefined, model: string | null | undefined): boolean {
  return sourceKind === 'claude-subscription' || sourceKind === 'reclaude' || /claude/i.test(resolveClaudeSdkModel(model))
}

/** 解析旧 claude:<profile> 选择；Token Source 传入的真实模型名直接保留。 */
export function resolveClaudeSdkModel(model: string | null | undefined): string {
  if (!model || model === 'default' || model === 'claude:default') return 'opus'
  if (!model.startsWith('claude:')) return model
  const name = model.slice('claude:'.length)
  if (name === 'glm' || Object.hasOwn(config.claude.models, name)) {
    return config.claude.models[name]?.model?.trim() || 'opus'
  }
  return name
}
