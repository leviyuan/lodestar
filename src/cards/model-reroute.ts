import type { ModelReroutedNotice } from '../agent-process'
import { escapeInlineMarkdown } from './account-usage'

export interface ModelRerouteSource {
  /** 状态卡同款账号标注（`Codex·备注`、中转站名）；读不到为 null。 */
  account: string | null
  /** Codex 订阅账号被 OpenAI 判为高风险。中转站等 API 来源回报别的模型名时原因同名，不能照抄成账号被标记。 */
  flagged: boolean
}

/** 卡片标题与群列表预览共用的一句话（纯文本）。 */
export function modelRerouteNoticeTitle(notice: ModelReroutedNotice, source: ModelRerouteSource): string {
  return `⚠️ ${source.flagged ? '安全改道 · ' : ''}实际由 ${notice.toModel} 回答`
}

function noticeLines(notice: ModelReroutedNotice, source: ModelRerouteSource, markdown: boolean): string[] {
  const value = markdown ? escapeInlineMarkdown : (text: string): string => text
  const bold = (text: string): string => markdown ? `**${text}**` : text
  const link = (label: string, url: string): string => markdown ? `[${label}](${url})` : `${label} ${url}`
  const from = value(notice.fromModel)
  const to = value(notice.toModel)
  const unchanged = `会话选的模型没变，每一轮仍先请求 ${from}。实际回答的模型写在卡片页脚，同样的情况不再重复提醒。`
  if (!source.flagged) {
    return [
      bold(`会话选的是 ${from}，${value(source.account ?? '上游')} 实际用 ${to} 回答。`),
      unchanged,
    ]
  }
  return [
    bold(`OpenAI 认为账号 ${value(source.account ?? 'MISS')} 可能涉及高风险网络安全操作，把请求从 ${from} 改由 ${to} 回答，不用重发。`),
    unchanged,
    `要恢复使用 ${from}：${link('申请可信访问', 'https://chatgpt.com/cyber')}（${link('官方说明', 'https://developers.openai.com/codex/concepts/cyber-safety')}）。`,
  ]
}

/** Codex 上游换了模型来回答时单独发到群里的提醒卡；不进本轮对话卡，没有按钮。 */
export function modelRerouteNoticeCard(notice: ModelReroutedNotice, source: ModelRerouteSource): object {
  const title = modelRerouteNoticeTitle(notice, source)
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: title } },
    header: { title: { tag: 'plain_text', content: title }, template: 'orange' },
    body: { elements: [{ tag: 'markdown', content: noticeLines(notice, source, true).join('\n') }] },
  }
}

/** 卡片发送失败时的纯文本兜底，文案与卡片相同。 */
export function modelRerouteNoticeText(notice: ModelReroutedNotice, source: ModelRerouteSource): string {
  return [modelRerouteNoticeTitle(notice, source), ...noticeLines(notice, source, false)].join('\n')
}
