import { readFileSync, statSync } from 'node:fs'
import { z } from 'zod'
import { logError } from '../log'
import { keepUnreadableState, writeJsonCacheAtomic } from '../state-store'
import { digest } from './archive'
import type { TpmScanResult } from './tpm'

const fingerprint = z.string().regex(/^[0-9a-f]{32}$/)
const rate = z.number().finite().nonnegative()
const rates = z.tuple([rate, rate, rate, rate])
const snapshot = z.object({
  version: z.literal(1), source: fingerprint, scope: fingerprint,
  device: z.object({
    asOf: z.number().int().positive(), total: rates, partial: z.boolean(), cacheSaveFailed: z.boolean().optional(),
    models: z.array(z.object({
      model: z.string().regex(/^(?:[a-z0-9~._:+/-]{1,128}|MISS|未收录模型 [1-9]\d*)$/), rates,
    }).strict()).max(3),
  }).strict(),
  sessions: z.array(z.object({ rate, partial: z.boolean() }).strict().nullable()).max(10_000),
}).strict()
type Saved = z.infer<typeof snapshot>
const MAX_AGE_MS = 24 * 60 * 60_000

/** 只缓存数值，不能保存飞书卡片或可见项目。校验整个会话范围（包括顺序），因为新绑定
 * 子代理也会改变原主会话的用量。范围变更时仍能用本机合计，但任何旧会话行都不能带出。 */
export class PanelTpmCache {
  private latest?: Saved

  constructor(private readonly file: string) {
    try {
      if (statSync(file).size > 1024 * 1024) throw new Error('oversized panel cache')
      this.latest = snapshot.parse(JSON.parse(readFileSync(file, 'utf8')))
    } catch (error: any) {
      if (error?.code === 'ENOENT') return
      keepUnreadableState(file, error)
      logError('panel TPM: snapshot read failed', error)
    }
  }

  read(source: string, scope: string, now: number): TpmScanResult | null {
    const row = this.latest
    if (!row || row.source !== source || row.device.asOf > now || now - row.device.asOf > MAX_AGE_MS) return null
    return row.scope === scope ? { ...row.device, sessions: row.sessions } : row.device
  }

  save(source: string, scope: string, result: TpmScanResult): void {
    if (this.latest && this.latest.source === source && this.latest.device.asOf >= result.asOf
      && this.latest.device.asOf <= Date.now()) return
    const { asOf, total, partial, cacheSaveFailed, models, sessions = [] } = result
    // 只取单聊可展示的前三名和固定字段。绝不展开包含额外后端标识的对象。
    const rows = models.filter(m => m.rates[0] || m.rates[1] || m.rates[2]).slice(0, 3)
    try {
      this.latest = snapshot.parse({
        version: 1, source, scope,
        device: { asOf, total, partial, cacheSaveFailed, models: rows.map(({ model, rates }) => ({ model, rates })) },
        sessions: sessions.map(s => s && { rate: s.rate, partial: s.partial }),
      })
      writeJsonCacheAtomic(this.file, this.latest)
    } catch (error) {
      logError('panel TPM: snapshot save failed', error)
      result.cacheSaveFailed = true
      if (this.latest?.device.asOf === asOf) this.latest.device.cacheSaveFailed = true
    }
  }
}

/** 每分钟的旧均值不包含活跃时长，不能据此还原每秒速率。 */
export function panelSource(codexHome: string | undefined, claudeConfig: string | string[] | undefined): string {
  return digest(JSON.stringify(['output-tps', codexHome, claudeConfig, process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR,
    process.env.DSH_HOME, process.env.HOME, process.env.USERPROFILE]))
}
