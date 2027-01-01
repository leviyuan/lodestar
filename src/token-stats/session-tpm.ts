import type { AgentProvider } from '../agent-process'
import type { TpmScope } from './group'
import type { Catalog } from './openrouter'
import { TokenCollector, type TokenEvent, type TokenSink } from './report'
import { SESSION_TPM_MS, TpsCounter, type SessionTpm } from './tpm'

export interface HistorySession {
  id: string
  provider: AgentProvider
  events: TokenEvent[]
  parent?: string | null
  partial: boolean
}

/** 只在本机扫描的 Worker 里保留最近十分钟的用量事件。父子文件可以任意顺序出现，
 * 扫完再按原生归属合并。各会话独立去重，其他目录中先读到的副本不会吞掉本群的记录。 */
export class SessionTpmBatch {
  private readonly bound = new Set<string>()
  private readonly files = new Map<string, HistorySession>()

  constructor(private readonly scopes: TpmScope[], private readonly asOf: number, private readonly prices?: Catalog) {
    for (const scope of scopes) for (const entry of scope) this.bound.add(entry.id)
  }

  file(provider: AgentProvider, id: string): HistorySession | undefined {
    if (!id || !this.bound.size) return
    // Claude 子代理文件已经按父会话目录归并。Codex、DSH 的独立文件还需核对文件头。
    if (!this.bound.has(id) && provider !== 'codex' && provider !== 'dsh') return
    let file = this.files.get(id)
    if (!file) this.files.set(id, file = { id, provider, events: [], partial: false })
    return file
  }

  sink(collector: TokenCollector, file: HistorySession): TokenSink {
    return {
      report: collector.report, start: collector.start,
      get deferred() { return collector.deferred },
      set deferred(value) { collector.deferred = value },
      subagent: (id, key) => {
        if (this.bound.has(file.id) || id !== file.id) return
        // 同一原生 ID 对应两个不同父会话时不能猜测。
        file.parent = file.parent === undefined || file.parent === key ? key : null
      },
      add: (provider, event) => {
        collector.add(provider, event)
        const at = event.endedAt ?? event.at
        if ((this.bound.has(file.id) || file.parent) && at > this.asOf - SESSION_TPM_MS && at <= this.asOf) {
          file.events.push(event)
        }
      },
    }
  }

  results(): (SessionTpm | null)[] {
    const children = new Map<string, string[]>()
    for (const file of this.files.values()) {
      if (!file.parent || this.bound.has(file.id)) continue
      const list = children.get(file.parent) ?? []
      list.push(file.id)
      children.set(file.parent, list)
    }
    return this.scopes.map(scope => {
      const queue = new Map(scope.map(({ id, since }) => [id, since]))
      const counter = new TpsCounter(this.asOf)
      let collector: TokenCollector | undefined
      let partial = false
      // Map 迭代会继续访问追加的后代，已加入的节点不重复计数，也不会在环内反复访问。
      for (const [id, since] of queue) {
        const file = this.files.get(id)
        if (!file || file.partial) partial = true
        if (file?.events.length) {
          collector ??= new TokenCollector(this.asOf, counter, this.prices)
          collector.fileStart = since
          for (const event of file.events) collector.add(file.provider, event)
        }
        for (const child of children.get(id) ?? []) if (!queue.has(child)) queue.set(child, since)
      }
      collector?.finish()
      const rate = counter.snapshot().total[0]
      return partial && !rate ? null : { rate, partial }
    })
  }
}
