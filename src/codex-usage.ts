import type { CodexUsage } from './codex-process'
import type { AgentProvider } from './agent-process'

function objectOrNull(v: unknown): Record<string, unknown> | null {
  return v != null && typeof v === 'object' ? v as Record<string, unknown> : null
}

function numberOrUndefined(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function anyUsageValue(usage: CodexUsage): boolean {
  return Object.values(usage).some(v => typeof v === 'number' && Number.isFinite(v))
}

function nestedNumber(obj: Record<string, unknown> | null, key: string): number | undefined {
  return obj ? numberOrUndefined(obj[key]) : undefined
}

/** 缓存写入总数优先，缺失时才用各存活时长的分项补齐。 */
export function cacheWriteTokens(obj: Record<string, unknown>): number | undefined {
  const input = objectOrNull(obj.inputTokensDetails ?? obj.input_tokens_details)
  const total = numberOrUndefined(obj.cacheCreationInputTokens ?? obj.cache_creation_input_tokens ??
    obj.cacheWriteInputTokens ?? obj.cache_write_input_tokens ?? input?.cacheWriteTokens ?? input?.cache_write_tokens)
  if (total !== undefined) return total
  const split = objectOrNull(obj.cache_creation ?? obj.cacheCreation ?? obj.cache_write_input_tokens_details ??
    input?.cacheWriteTokensDetails ?? input?.cache_write_tokens_details)
  const short = numberOrUndefined(obj.cacheCreationEphemeral5mInputTokens ?? split?.ephemeral_5m_input_tokens ??
    split?.ephemeral5mInputTokens ?? split?.ttl_30m_tokens ?? split?.ttl30mTokens)
  const long = numberOrUndefined(obj.cacheCreationEphemeral1hInputTokens ?? split?.ephemeral_1h_input_tokens ??
    split?.ephemeral1hInputTokens ?? split?.ttl_12h_tokens ?? split?.ttl12hTokens)
  return short == null && long == null ? undefined : (short ?? 0) + (long ?? 0)
}

export function usageFromTokenUsagePayload(raw: unknown): CodexUsage | null {
  const obj = objectOrNull(raw)
  if (!obj) return null
  const inputDetails = objectOrNull(obj.inputTokensDetails) ?? objectOrNull(obj.input_tokens_details)
  const outputDetails = objectOrNull(obj.outputTokensDetails) ?? objectOrNull(obj.output_tokens_details)
  const usage: CodexUsage = {
    total_tokens: numberOrUndefined(obj.totalTokens ?? obj.total_tokens),
    input_tokens: numberOrUndefined(obj.inputTokens ?? obj.input_tokens),
    output_tokens: numberOrUndefined(obj.outputTokens ?? obj.output_tokens),
    reasoning_output_tokens: numberOrUndefined(
      obj.reasoningOutputTokens ??
      obj.reasoning_output_tokens ?? obj.thinkingTokens ??
      nestedNumber(outputDetails, 'reasoningTokens') ??
      nestedNumber(outputDetails, 'reasoning_tokens') ?? nestedNumber(outputDetails, 'thinking_tokens'),
    ),
    cache_creation_input_tokens: cacheWriteTokens(obj),
    cache_read_input_tokens: numberOrUndefined(
      obj.cachedInputTokens ??
      obj.cached_input_tokens ??
      obj.cacheReadInputTokens ??
      obj.cache_read_input_tokens ??
      nestedNumber(inputDetails, 'cachedTokens') ??
      nestedNumber(inputDetails, 'cached_tokens'),
    ),
  }
  return anyUsageValue(usage) ? usage : null
}

export function diffUsageTotals(
  total: CodexUsage | null | undefined,
  baseline: CodexUsage | null | undefined,
): CodexUsage | null {
  const deltaField = (key: keyof CodexUsage): number | undefined => {
    const totalVal = numberOrUndefined(total?.[key])
    const baselineVal = numberOrUndefined(baseline?.[key])
    if (totalVal === undefined && baselineVal === undefined) return undefined
    return Math.max(0, (totalVal ?? 0) - (baselineVal ?? 0))
  }
  const usage: CodexUsage = {
    total_tokens: deltaField('total_tokens'),
    input_tokens: deltaField('input_tokens'),
    output_tokens: deltaField('output_tokens'),
    reasoning_output_tokens: deltaField('reasoning_output_tokens'),
    cache_creation_input_tokens: deltaField('cache_creation_input_tokens'),
    cache_read_input_tokens: deltaField('cache_read_input_tokens'),
  }
  return anyUsageValue(usage) ? usage : null
}

/** Codex 输入包含缓存读写，只减读取。其余原生后端把普通输入和写入分开上报。 */
export function freshTurnInput(usage: CodexUsage | null | undefined, provider: AgentProvider): number | undefined {
  const input = numberOrUndefined(usage?.input_tokens)
  if (provider === 'codex') {
    return input === undefined ? undefined : Math.max(0, input - (numberOrUndefined(usage?.cache_read_input_tokens) ?? 0))
  }
  const write = numberOrUndefined(usage?.cache_creation_input_tokens)
  return input === undefined && write === undefined ? undefined : (input ?? 0) + (write ?? 0)
}

export function effectiveTurnTokens(usage: CodexUsage | null | undefined, provider: AgentProvider = 'codex'): number | null {
  if (!usage) return null
  const input = freshTurnInput(usage, provider)
  const output = numberOrUndefined(usage.output_tokens)
  if (input != null && output != null) return input + output
  const total = numberOrUndefined(usage.total_tokens)
  if (total != null) return Math.max(0, total - (numberOrUndefined(usage.cache_read_input_tokens) ?? 0))
  return input ?? output ?? null
}
