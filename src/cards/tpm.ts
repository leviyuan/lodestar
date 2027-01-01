import { claudeModelDisplayName } from '../claude-model-name'
import { inlineCodeSpan } from '../markdown-code'
import { providers as providerNames } from '../token-stats/chart-model'
import type { SessionTpm, TpmRates, TpmSnapshot } from '../token-stats/tpm'
import { ELEMENTS, foldedElement } from './elements'

type Scope = '本机' | '本群'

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

export function sessionTpmLabel(tpm: (SessionTpm & { previous?: boolean }) | 'pending' | null | undefined): string {
  if (tpm === undefined) return ''
  if (tpm === 'pending') return 'TPM 统计中'
  if (tpm === null) return 'TPM MISS'
  return `TPM ${rate(tpm.rate)}${tpm.previous ? '（上次）' : ''}${tpm.partial ? '（部分）' : ''}`
}

export function tpmTitle(scope: Scope, snapshot: TpmSnapshot | null): string {
  const time = snapshot ? new Date(snapshot.asOf).toTimeString().slice(0, 5) : ''
  return `📈 ${scope} TPM 10m/1h/1d${time ? ' · ' + time : ''}`
}

function modelLine({ model, rates }: TpmSnapshot['models'][number]): string {
  return `　· ${inlineCodeSpan(claudeModelDisplayName(model))} ${averages(rates)}`
}

/** 快照已按短窗口优先排序。单聊只展示总计和前三名，群聊保留展开明细。 */
function tpmSections(scope: Scope, snapshot: TpmSnapshot | 'pending' | null) {
  if (snapshot === 'pending') return { summary: "<font color='grey'>索引中</font>" }
  if (!snapshot) return { summary: "**总计**　<font color='red'>MISS</font> · 未能读取用量" }
  const models = snapshot.models.filter(({ rates }) => rates[0] > 0 || rates[1] > 0 || rates[2] > 0)
  const lines = [`**总计**　${averages(snapshot.total)}`, ...models.slice(0, 3).map(modelLine)]
  if (scope === '本群' && snapshot.claudeBalance) lines.push("<font color='grey'>未逐笔列出的结算用量按该段最后回复计时</font>")
  if (snapshot.partial) lines.push("<font color='orange'>部分记录缺失，仅统计已读取的用量</font>")
  if (snapshot.cacheSaveFailed) lines.push("<font color='orange'>用量缓存写入失败，下次刷新需重读原件</font>")
  const summary = lines.join('\n')
  if (scope === '本机') return { summary }

  const more: string[] = []
  // 为项目、额度和主机保留空间。超长时只截整行，所有模型仍计入总数。
  let budget = 4096
  for (let i = 3; i < models.length; i++) {
    const line = modelLine(models[i])
    budget -= Buffer.byteLength(JSON.stringify(line))
    if (budget < 0) {
      more.push(`<font color='grey'>已省略 ${models.length - i} 个模型</font>`)
      break
    }
    more.push(line)
  }
  return {
    summary, details: providerContent(snapshot),
    more: more.length ? { title: `其余模型 (${models.length - 3})`, content: more.join('\n') } : undefined,
  }
}

function providerContent(snapshot: TpmSnapshot): string {
  return snapshot.providers?.map(({ provider, rates, partial }) => {
    const value = rates ? averages(rates) + (partial ? '（部分）' : '')
      : partial ? "<font color='red'>MISS</font>" : "<font color='grey'>无历史目录</font>"
    return `**${providerNames[provider]}**　${value}`
  }).join('\n') ?? ''
}

/** 群里发卡失败时，文字也要能看见各后端的读数。 */
export function tpmContent(snapshot: TpmSnapshot | null): string {
  const { summary, more, details } = tpmSections('本群', snapshot)
  return [summary, more && `**${more.title}**\n${more.content}`, details && `**按后端**\n${details}`].filter(Boolean).join('\n')
}

export function tpmElement(scope: Scope, snapshot: TpmSnapshot | 'pending' | null, updating = false): object {
  const { summary, more, details } = tpmSections(scope, snapshot)
  let note = ''
  if (updating && snapshot && snapshot !== 'pending') {
    const date = new Date(snapshot.asOf)
    const day = [date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-')
    note = `<font color='grey'>上次统计 ${day} ${date.toTimeString().slice(0, 8)} · 正在更新</font>\n`
  }
  return {
    tag: 'collapsible_panel', element_id: ELEMENTS.consoleTpm, expanded: true,
    header: { title: { tag: 'plain_text', content: tpmTitle(scope, note || snapshot === 'pending' ? null : snapshot) }, background_color: 'grey-50' },
    border: { color: 'grey-100', corner_radius: '8px' }, padding: '6px', vertical_spacing: '4px',
    elements: [
      { tag: 'markdown', text_size: 'notation', content: note + summary },
      ...(more ? [foldedElement(more.title, more.content)] : []),
      ...(details ? [foldedElement('按后端查看', details + "\n<font color='grey'>TPM 计输入和输出。写入归输入，缓存只计命中。</font>")] : []),
    ],
  }
}
