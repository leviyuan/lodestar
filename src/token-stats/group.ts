import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { AGENT_PROVIDERS, type AgentProvider } from '../agent-process'
import { logError } from '../log'
import { TOKEN_STATS_GROUPS_FILE, TOKEN_STATS_PRICES_FILE } from '../paths'
import { keepUnreadableState, writeJsonStateAtomic } from '../state-store'
import { digest } from './archive'
import { runScan, sharedTpmScan, type TpmInput } from './scan'
import {
  DEVICE_TPM_WAIT_MS, GROUP_TPM_WAIT_MS, TPM_HISTORY_MS, TpmCounter,
  type PanelTpm, type SessionTpm, type TpmScanResult, type TpmSession, type TpmSnapshot,
} from './tpm'

const DAY = 86_400_000
const fingerprint = z.string().regex(/^[a-f0-9]{32}$/)
const timestamp = z.number().int().nonnegative()
const binding = z.object({
  group: fingerprint, provider: z.enum(AGENT_PROVIDERS), id: fingerprint, since: timestamp, seen: timestamp,
}).strict().refine(row => row.since <= row.seen)
const schema = z.object({ version: z.literal(1), bindings: z.array(binding) }).strict()
type Binding = z.infer<typeof binding>
export type TpmScope = Pick<Binding, 'provider' | 'id' | 'since'>[]

function groupKey(sessionName: string, chatId: string): string {
  return digest(JSON.stringify([sessionName, chatId]))
}

export interface GroupTpm {
  remember(provider: AgentProvider, sessionId: string, since: number): void
  read(): Promise<TpmSnapshot | null>
}

/** 临时群可以和主群共用目录。只按本群确实绑定过的原生会话选文件，不能按 cwd 推算归属。 */
export class GroupTpmIndex {
  private readonly bindings = new Map<string, Binding>()
  private incomplete = false

  constructor(private readonly file = TOKEN_STATS_GROUPS_FILE,
    private readonly scan: (input: TpmInput) => Promise<TpmScanResult | null> = runScan) {
    try {
      const data = schema.safeParse(JSON.parse(readFileSync(file, 'utf8')))
      if (!data.success || new Set(data.data.bindings.map(b => b.id)).size !== data.data.bindings.length) {
        throw new Error('群用量索引格式无效')
      }
      for (const item of data.data.bindings) this.bindings.set(item.id, item)
    } catch (error: any) {
      if (error?.code === 'ENOENT') return
      this.incomplete = true
      logError('group TPM: index load failed', error)
      keepUnreadableState(file, error, '群用量索引')
    }
  }

  private remember(group: string, provider: AgentProvider, sessionId: string, since: number): void {
    if (!sessionId) return
    const id = digest(provider + ':' + sessionId)
    const previous = this.bindings.get(id)
    const now = Date.now()
    // 每个原生会话每日至多续记一次。新群接手时从接手时刻开始，不能带出原群的活动。
    if (previous?.group === group && previous.seen >= now - DAY) return
    const start = previous?.group === group ? previous.since : previous ? now : Math.min(since, now)
    this.bindings.set(id, { group, provider, id, since: start, seen: now })
    for (const [key, item] of this.bindings) {
      if (item.seen < now - TPM_HISTORY_MS - DAY) this.bindings.delete(key)
    }
    try {
      writeJsonStateAtomic(this.file, { version: 1, bindings: [...this.bindings.values()] })
    } catch (error) {
      this.incomplete = true
      logError('group TPM: index save failed', error)
    }
  }

  private scopes(groups: string[], asOf: number): TpmScope[] {
    const selected = new Map<string, TpmScope>()
    for (const key of groups) selected.set(key, [])
    for (const { group, seen, provider, id, since } of this.bindings.values()) {
      if (seen >= asOf - TPM_HISTORY_MS - DAY) selected.get(group)?.push({ provider, id, since })
    }
    return groups.map(key => selected.get(key)!)
  }

  private sessionResult<T extends SessionTpm | TpmSnapshot>(snapshot: T | null, scope: TpmScope): T | null {
    if (!this.incomplete || !snapshot) return snapshot
    return scope.length ? { ...snapshot, partial: true } : null
  }

  /** 本机扫描同时计算各会话的读数。按原对象取值，避免项目归并、排序或可见性过滤后错位。 */
  panelReader(codexHome?: string, claudeConfig?: string | (() => string[])) {
    const scan = sharedTpmScan(DEVICE_TPM_WAIT_MS, this.scan)
    return async (running: readonly TpmSession[]): Promise<PanelTpm | null> => {
      const asOf = Date.now()
      const sessions = this.scopes(running.map(s => groupKey(s.sessionName, s.chatId)), asOf)
      const result = await scan({ kind: 'tpm', asOf, sessions, codexHome,
        claudeConfig: typeof claudeConfig === 'function' ? claudeConfig() : claudeConfig, priceFile: TOKEN_STATS_PRICES_FILE })
      if (!result) return null
      const { sessions: rows, ...device } = result
      return {
        device,
        sessions: new Map(running.map((s, i) => [s, this.sessionResult(rows?.[i] ?? null, sessions[i])])),
      }
    }
  }

  group(sessionName: string, chatId: string, codexHome?: string, claudeHistoryDirs?: () => string[]): GroupTpm {
    const group = groupKey(sessionName, chatId)
    const scan = sharedTpmScan(GROUP_TPM_WAIT_MS, this.scan)
    return {
      remember: (provider, sessionId, since) => this.remember(group, provider, sessionId, since),
      read: async () => {
        const asOf = Date.now()
        const [scope] = this.scopes([group], asOf)
        if (!scope.length) {
          if (this.incomplete) return null
          // 首次 hi 还没有原生会话，四个后端均为零，不发起本机扫描。
          const empty = new TpmCounter(asOf)
          const providers = AGENT_PROVIDERS.map(provider => ({ provider, rates: empty.providerRates(provider), partial: false }))
          return { ...empty.snapshot(), providers }
        }
        // 当前模型不决定历史归属。独立目录可能在会话创建之后才就绪，仍按本群绑定筛选文件。
        const claudeConfig = scope.some(s => s.provider === 'claude') ? claudeHistoryDirs?.() : undefined
        const result = await scan({ kind: 'tpm', scope, asOf, codexHome, claudeConfig, priceFile: TOKEN_STATS_PRICES_FILE })
        return this.sessionResult(result, scope)
      },
    }
  }
}
