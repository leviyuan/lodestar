import { networkFetch } from '../src/network'
import { readFeishuResponse } from '../src/feishu-retry'
import { formatFeishuError, redactMemberIds } from '../src/feishu-errors'
/** Card Kit schema/transaction acceptance. Creates one unsent card under the configured app; never sends an IM message. */
import assert from 'node:assert/strict'
import * as feishu from '../src/feishu'
import * as cardkit from '../src/cardkit'
import { CodexAccountCard } from '../src/codex-account-card'
import { aggregateCodexUsage } from '../src/codex-account-usage'
import type { CodexAccountCardView } from '../src/cards/codex-account'
import { rankCodexQuota } from '../src/codex-quota'

if (!process.argv.includes('--unsent')) throw new Error('显式传入 --unsent：创建未发送的 Card Kit 验收对象，不向任何群发消息')
const total = aggregateCodexUsage(Array.from({ length: 5 }, (_, i) => ({
  account: { id: `test-${i}`, name: `验收账号 ${i + 1}` }, fingerprint: `test-${i}`,
  usage: { state: 'ok' as const, fiveHour: { percent: i * 20, resetsAt: new Date(Date.now() + 4 * 3600_000) },
    weekly: { percent: i * 25, resetsAt: new Date(Date.now() + 6 * 86400_000) },
    resetCredits: 0, subscriptionType: 'plus', fetchedAt: Date.now() },
})))
const frames: CodexAccountCardView[] = [
  { phase: 'waiting', flow: 'login', name: '验收', verification: { code: 'TEST-0000', url: 'https://auth.openai.com/codex/device' }, hint: '取消：codex-login-cancel 验收' },
  { phase: 'checking', flow: 'login', name: '验收', message: '授权完成，正在读取模型…' },
  { phase: 'selected', name: '验收 B', current: '默认', selected: '验收 B', hint: '发送 restart 生效' },
  { phase: 'accounts', total, currentId: 'test-0', selectedId: 'test-1' },
  { phase: 'accounts', total, page: 2 },
  ...([false, true] as const).map(ultra => ({ phase: 'accounts' as const, total,
    scheduling: { ultra, candidates: total.entries.map(entry => ({ ...entry, identity: entry.fingerprint!,
      ...rankCodexQuota(entry.usage, 'gpt-6-astra', Date.now(), ultra ? 'ultra' : 'max') })) } })),
  { phase: 'cancelled', name: '验收', message: '登录已取消' },
  { phase: 'expired', name: '验收', message: '等待授权超时' },
  { phase: 'error', name: '验收', message: '连接失败', details: 'HTTP 503\n验收用错误详情，未使用真实账号。' },
  { phase: 'checking', name: '重置卡验收', title: '正在使用重置卡', message: '正在提交重置请求…' },
  { phase: 'success', name: '重置卡验收', title: '额度已重置', message: '已使用 1 次重置卡。', resetUsage: total.entries[0]!.usage },
  { phase: 'success', name: '重置卡验收', title: '本次重置已完成', message: '本次请求此前已处理，没有重复使用重置卡。', resetUsage: total.entries[0]!.usage },
  { phase: 'current', name: '重置卡验收', title: '无需重置', message: '当前没有符合条件的额度窗口，未使用重置卡。', resetUsage: total.entries[0]!.usage },
  { phase: 'warning', name: '重置卡验收', title: '没有可用重置卡', message: '该账号没有可用的重置卡，额度未重置。', resetUsage: total.entries[0]!.usage },
  { phase: 'warning', name: '重置卡验收', title: '额度已重置', message: '已使用 1 次重置卡。',
    resetUsage: { state: 'network', reason: '验收用额度查询失败' }, details: '额度刷新失败：验收用额度查询失败\n控制连接关闭失败：验收用错误' },
]
let created = ''
const card = await CodexAccountCard.open('UNSENT', { phase: 'connecting', flow: 'login', name: '验收' }, {
  sendCard: async (_chatId, json) => {
    const token = await feishu.getTenantToken()
    const response = await networkFetch(`${feishu.OPEN_API_BASE}/cardkit/v1/cards`, {
      signal: AbortSignal.timeout(15_000),
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'card_json', data: JSON.stringify(json) }),
    })
    const body = await readFeishuResponse(response, '创建未发送的验收卡片')
    const id = body.data?.card_id
    assert(typeof id === 'string' && id.trim(), '创建未发送的验收卡片缺少 card_id')
    created = id
    return created
  },
  // This acceptance adapter uses an unsent Card Kit id, so no IM id conversion or message send is performed.
  convertMessageToCard: async id => id,
  recordCardCreated: cardkit.recordCardCreated,
  replaceElementChecked: cardkit.replaceElementChecked,
  patchSettingsChecked: cardkit.patchSettingsChecked,
  dispose: cardkit.dispose,
})
try {
  for (const frame of frames) {
    await card.update(frame)
    console.log(JSON.stringify({ phase: frame.phase, page: frame.page, result: 'accepted' }))
  }
  await card.finish({ phase: 'success', flow: 'login', name: '验收', plan: 'plus', hint: '验收完成 · 未发送群消息' })
  console.log(JSON.stringify({ result: 'passed', frames: frames.length + 2, sentMessages: 0 }))
} finally {
  if (!cardkit.isDisposed(created)) {
    // A successful finish already disposes the card. Preserve the original
    // exception when the best-effort cleanup of a failed run also fails.
    let failure: unknown
    const closed = await cardkit.patchSettingsChecked(created, { config: { streaming_mode: false } }, error => { failure = error })
    if (closed) await cardkit.dispose(created)
    else {
      console.error('未发送的验收卡片无法关闭流式状态', redactMemberIds(formatFeishuError(failure)))
      process.exitCode = 1
    }
  }
}
