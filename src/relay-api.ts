import { networkFetch } from './network'
import { tokenSourceErrorMessage } from './token-source-errors'
import { describeApiError } from './token-source-model-api'

export type RelayProtocol = 'anthropic' | 'openai'

export interface RelayModelRecord {
  id: string
  display: string
  efforts?: string[]
  defaultEffort?: string
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function relayApiRoot(raw: string): string {
  let url: URL
  try { url = new URL(raw) }
  catch { throw new Error('中转站地址必须是无凭据、查询参数和 fragment 的 HTTP(S) 根地址') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('中转站地址必须是无凭据、查询参数和 fragment 的 HTTP(S) 根地址')
  }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')
  return url.toString().replace(/\/$/, '')
}

function modelRows(payload: unknown): unknown[] | undefined {
  if (Array.isArray(payload)) return payload
  if (object(payload) && Array.isArray(payload.data)) return payload.data
  if (object(payload) && Array.isArray(payload.models)) return payload.models
  return undefined
}

function effortRows(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.filter(item => typeof item === 'string' && item.trim()) as string[]
  if (object(value) && Array.isArray(value.supported_efforts)) {
    return value.supported_efforts.filter(item => typeof item === 'string' && item.trim()) as string[]
  }
  return undefined
}

/** Read an OpenAI/Anthropic-compatible model catalog. The selected protocol
 * controls only the address normalization; model ids are preserved verbatim. */
export async function fetchRelayModels(base: string, key: string, protocol: RelayProtocol): Promise<RelayModelRecord[]> {
  if (!key.trim()) throw new Error('中转站 API Key 缺失')
  const root = relayApiRoot(base)
  try { return await requestRelayModels(root, key, `中转站 ${protocol} 模型目录`) }
  catch (error) { throw new Error(tokenSourceErrorMessage(error, [key])) }
}

async function requestRelayModels(root: string, key: string, label: string): Promise<RelayModelRecord[]> {
  const response = await networkFetch(`${root}/v1/models`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(10_000),
  })
  const text = await response.text()
  let payload: unknown
  try { payload = JSON.parse(text) }
  catch { throw new Error(`${label} HTTP ${response.status}: 响应不是有效 JSON`) }
  const rows = response.ok ? modelRows(payload) : undefined
  if (!rows?.length) {
    // 列出了模型就算成功；没有模型时才看正文里的错误，站点各自的 code 约定不影响正常目录。
    const failure = describeApiError(label, response.status, payload)
    if (!response.ok || failure.failed) throw new Error(failure.text)
    throw new Error(rows ? '中转站模型目录为空' : '中转站模型目录缺少 models 或 data 数组')
  }
  const seen = new Set<string>()
  const out: RelayModelRecord[] = []
  for (const row of rows) {
    if (!object(row) || typeof row.id !== 'string' || !row.id.trim()) throw new Error('中转站模型目录含无效模型 id')
    if (seen.has(row.id)) throw new Error(`中转站模型目录含重复模型: ${row.id}`)
    seen.add(row.id)
    const reasoning = object(row.reasoning) ? row.reasoning : undefined
    const efforts = effortRows(reasoning?.supported_efforts ?? row.supported_reasoning_efforts ?? row.reasoning_efforts)
    const defaultEffort = typeof reasoning?.default_effort === 'string' ? reasoning.default_effort
      : typeof row.default_reasoning_effort === 'string' ? row.default_reasoning_effort : undefined
    out.push({ id: row.id, display: typeof row.name === 'string' && row.name ? row.name
      : typeof row.display_name === 'string' && row.display_name ? row.display_name : row.id,
      ...(efforts ? { efforts: [...new Set(efforts)] } : {}), ...(defaultEffort ? { defaultEffort } : {}) })
  }
  return out
}
