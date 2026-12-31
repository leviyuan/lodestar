import { claudeModelDisplayName } from '../claude-model-name'
import { inlineCodeSpan } from '../markdown-code'
import { providers as providerNames } from '../token-stats/chart-model'
import type { SessionTpm, TpmRates, TpmSnapshot } from '../token-stats/tpm'
import { ELEMENTS, foldedElement } from './elements'

/** 小流量保留一位小数。确有调用时不能因为均摊后不足 0.1 就显示成 0。 */
function rate(value: number): string {
  if (!Number.isFinite(value) || value < 0) return 'MISS'
  if (value === 0) return '0'
  if (value < 0.1) return '＜0.1'
  if (value < 999.5) return value.toFixed(value < 100 ? 1 : 0).replace(/\.0$/, '')
  const unit = value < 999_500 ? 1_000 : value < 999_500_000 ? 1_000_000 : 1_000_000_000
  const n = value / unit
  return n.toFixed(n < 100 ? 1 : 0).replace(/\.0$/, '') + (unit === 1_000 ? 'K' : unit === 1_000_000 ? 'M' : 'G')
}

function averages([tenMinutes, hour, day]: TpmRates): string {
  return [tenMinutes, hour, day].map(rate).join(' / ')
}

export function sessionTpmLabel(tpm: SessionTpm | null | undefined): string {
  if (tpm === undefined) return ''
  if (tpm === null) return 'TPM MISS'
  return `TPM ${rate(tpm.rate)}${tpm.partial ? '（部分）' : ''}`
}

export function tpmTitle(scope: '本机' | '本群', snapshot: TpmSnapshot | null): string {
  const time = snapshot ? new Date(snapshot.asOf).toTimeString().slice(0, 5) : ''
  return `📈 ${scope} TPM 10m/1h/1d${time ? ' · ' + time : ''}`
}

/** 沿用主机负载和进程榜的布局。快照已经按短窗口优先排序，总计始终包含全部模型。 */
function tpmSummary(snapshot: TpmSnapshot | null): string {
  if (!snapshot) return "**总计**　<font color='red'>MISS</font> · 未能读取用量"
  const lines = [`**总计**　${averages(snapshot.total)}`]
  const top = snapshot.models.filter(({ rates }) => rates[0] > 0 || rates[1] > 0 || rates[2] > 0).slice(0, 3)
  for (const { model, rates } of top) {
    lines.push(`　· ${inlineCodeSpan(claudeModelDisplayName(model))} ${averages(rates)}`)
  }
  if (snapshot.partial) lines.push("<font color='orange'>部分记录缺失，仅统计已读取的用量</font>")
  return lines.join('\n')
}

function providerContent(snapshot: TpmSnapshot | null): string {
  return snapshot?.providers?.map(({ provider, rates, partial }) => {
    const value = rates ? averages(rates) + (partial ? '（部分）' : '') : "<font color='red'>MISS</font>"
    return `**${providerNames[provider]}**　${value}`
  }).join('\n') ?? ''
}

/** 群里发卡失败时，文字也要能看见各后端的读数。 */
export function tpmContent(snapshot: TpmSnapshot | null): string {
  const details = providerContent(snapshot)
  return tpmSummary(snapshot) + (details ? `\n**按后端**\n${details}` : '')
}

export function tpmElement(scope: '本机' | '本群', snapshot: TpmSnapshot | null): object {
  const details = providerContent(snapshot)
  return {
    tag: 'collapsible_panel', element_id: ELEMENTS.consoleTpm, expanded: true,
    header: { title: { tag: 'plain_text', content: tpmTitle(scope, snapshot) }, background_color: 'grey-50' },
    border: { color: 'grey-100', corner_radius: '8px' }, padding: '6px', vertical_spacing: '4px',
    elements: [
      { tag: 'markdown', text_size: 'notation', content: tpmSummary(snapshot) },
      ...(details ? [foldedElement('按后端查看', details)] : []),
    ],
  }
}
