import { describe, expect, test } from 'bun:test'
import type { ModelReroutedNotice } from '../agent-process'
import { modelRerouteNoticeCard, modelRerouteNoticeText, modelRerouteNoticeTitle } from './model-reroute'

const notice: ModelReroutedNotice = { fromModel: 'gpt-6.3-astra', toModel: 'gpt-5.2', reason: 'highRiskCyberActivity' }

describe('Codex model reroute notice', () => {
  test('a flagged account names the account, both models and the official way back', () => {
    const source = { account: 'Codex·备用_1', flagged: true }
    const card = modelRerouteNoticeCard(notice, source) as any
    expect(card.header).toEqual({ title: { tag: 'plain_text', content: '⚠️ 安全改道 · 实际由 gpt-5.2 回答' }, template: 'orange' })
    expect(card.config.summary.content).toBe('⚠️ 安全改道 · 实际由 gpt-5.2 回答')
    expect(card.body.elements).toHaveLength(1)
    const text: string = card.body.elements[0].content
    expect(text).toContain('**OpenAI 认为账号 Codex·备用&#95;1 可能涉及高风险网络安全操作，把请求从 gpt-6.3-astra 改由 gpt-5.2 回答，不用重发。**')
    expect(text).toContain('会话选的模型没变，每一轮仍先请求 gpt-6.3-astra。实际回答的模型写在卡片页脚，同样的情况不再重复提醒。')
    expect(text).toContain('[申请可信访问](https://chatgpt.com/cyber)')
    // No buttons: the card is a reminder only.
    expect(JSON.stringify(card)).not.toContain('callback')
    const plain = modelRerouteNoticeText(notice, source)
    expect(plain).toStartWith('⚠️ 安全改道 · 实际由 gpt-5.2 回答\nOpenAI 认为账号 Codex·备用_1 可能涉及')
    expect(plain).toContain('申请可信访问 https://chatgpt.com/cyber')
    expect(plain).not.toContain('**')
  })

  test('an API source is not told that an OpenAI account was flagged', () => {
    const source = { account: '某中转站', flagged: false }
    expect(modelRerouteNoticeTitle(notice, source)).toBe('⚠️ 实际由 gpt-5.2 回答')
    const text = (modelRerouteNoticeCard(notice, source) as any).body.elements[0].content as string
    expect(text).toContain('**会话选的是 gpt-6.3-astra，某中转站 实际用 gpt-5.2 回答。**')
    expect(text).not.toContain('OpenAI')
    expect(text).not.toContain('chatgpt.com')
  })
})
