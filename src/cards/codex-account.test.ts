import { describe, expect, test } from 'bun:test'
import { codexAccountCard, codexAccountPanel, CODEX_ACCOUNTS_PAGE_SIZE, type CodexAccountCardView } from './codex-account'
import { aggregateCodexUsage, type CodexAccountUsage } from '../codex-account-usage'
import { rankCodexQuota } from '../codex-quota'
import { snapshotFromReadResponse } from '../usage'

const waiting: CodexAccountCardView = { phase: 'waiting', name: '工作',
  verification: { url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234' }, hint: '取消：codex-login-cancel 工作' }
function entry(index: number): CodexAccountUsage {
  return { account: { id: String(index), name: `账号 ${index}` }, fingerprint: String(index), usage: {
    state: 'ok', fiveHour: { percent: index * 10, resetsAt: null }, weekly: { percent: 25, resetsAt: null },
    subscriptionType: 'plus', resetCredits: 0, fetchedAt: 1,
    credits: { hasCredits: false, unlimited: false, balance: 0 },
  } }
}
describe('compact Codex account cards', () => {
  test('Plus weekly-only responses omit short windows from account rows and reset receipts', () => {
    const usage = snapshotFromReadResponse({ rateLimits: { limitId: 'codex', planType: 'plus',
      primary: { usedPercent: 24, windowDurationMins: 10080, resetsAt: (Date.now() + 3 * 86400_000) / 1000 },
      credits: { hasCredits: false, unlimited: false, balance: '0' },
    }, rateLimitResetCredits: { availableCount: 0 } })
    const panel = codexAccountPanel({ phase: 'accounts', total: aggregateCodexUsage([{ ...entry(0), usage }]) }) as any
    expect(panel.elements[0].elements).toHaveLength(2)
    expect(panel.elements[0].elements[1].content).toBe("周　<font color='green'>▰▱▱▱▱▱</font>　24% <font color='grey'>「3.0d」</font>")
    const reset = JSON.stringify(codexAccountPanel({ phase: 'success', resetUsage: usage }))
    expect(reset).toContain('周 · 24%')
    expect(JSON.stringify(panel)).not.toMatch(/5h|满窗/)
    expect(reset).not.toMatch(/5h|满窗/)
  })
  test('omits an absent weekly window and keeps incomplete reported short windows visible', () => {
    const usage = snapshotFromReadResponse({ rateLimits: { limitId: 'codex', planType: 'plus',
      primary: { windowDurationMins: 300 },
      credits: { hasCredits: false, unlimited: false, balance: '0' },
    }, rateLimitResetCredits: { availableCount: 0 } })
    const panel = codexAccountPanel({ phase: 'accounts', total: aggregateCodexUsage([{ ...entry(0), usage }]) }) as any
    expect(panel.elements[0].elements).toHaveLength(2)
    expect(panel.elements[0].elements[1].content).toBe('5h　MISS')
    const reset = JSON.stringify(codexAccountPanel({ phase: 'success', resetUsage: usage }))
    expect(reset).toContain('5h · MISS')
    expect(reset).not.toContain('周 ·')
    if (usage.state !== 'ok') throw new Error('fixture')
    usage.fiveHour!.percent = 0
    const missingReset = codexAccountPanel({ phase: 'accounts', total: aggregateCodexUsage([{ ...entry(0), usage }]) }) as any
    expect(missingReset.elements[0].elements[1].content).toBe("5h　<font color='green'>▱▱▱▱▱▱</font>　0% <font color='grey'>「MISS」</font>")
    expect(JSON.stringify(codexAccountPanel({ phase: 'success', resetUsage: usage }))).toContain('重置时间 MISS')
  })
  test.each([undefined, 'ultra'] as const)('credit-only accounts show their balance and scheduling rank without a fabricated hourly score (%s)', effort => {
    const rows = [entry(0), entry(1)]
    for (const row of rows) {
      if (row.usage.state !== 'ok') throw new Error('fixture')
      row.usage.weekly!.percent = 100
      row.usage.ordinaryUsageAllowed = false
      row.usage.rateLimitReachedType = 'rate_limit_reached'
      row.usage.spendControlReached = false
      row.usage.credits = { hasCredits: true, unlimited: false, balance: row.account.id === '0' ? 10 : 62500 }
    }
    const candidates = rows.map(row => ({ ...row, identity: row.fingerprint!, ...rankCodexQuota(row.usage, 'model', Date.now(), effort) }))
    const panel = codexAccountPanel({ phase: 'accounts', total: aggregateCodexUsage(rows), scheduling: { candidates, ultra: effort === 'ultra' } }) as any
    expect(panel.elements[0].header.title.content).toBe('#1·账号 1「积分」 · 重置 0')
    expect(panel.elements[1].header.title.content).toBe('#2·账号 0「积分」 · 重置 0')
    expect(JSON.stringify(panel.elements[0])).toContain('积分 62.5k')
    expect(JSON.stringify(panel.elements[0])).not.toContain('耗尽')
    if (rows[0].usage.state !== 'ok') throw new Error('fixture')
    rows[0].usage.credits = null
    expect(JSON.stringify(codexAccountPanel({ phase: 'accounts', total: aggregateCodexUsage(rows) }))).toContain('积分 MISS')
  })
  test('shows descending shares/hour in both modes and explains Ultra exclusions', () => {
    const rows = [entry(0), entry(1), entry(2)]
    for (const [i, row] of rows.entries()) {
      if (row.usage.state !== 'ok') throw new Error('fixture')
      row.usage.subscriptionType = i === 0 ? 'pro' : i === 1 ? 'prolite' : 'plus'
      row.usage.weekly!.resetsAt = new Date(Date.now() + 24 * 3600_000)
      if (i === 2) row.usage.weekly!.percent = 100
    }
    const total = aggregateCodexUsage(rows)
    const candidates = rows.map(row => ({ ...row, identity: row.fingerprint!, ...rankCodexQuota(row.usage, 'model') }))
    const normal = JSON.stringify(codexAccountCard({ phase: 'accounts', total, scheduling: { candidates, ultra: false } }))
    expect(normal).not.toContain('最高分优先')
    expect(normal).not.toContain('个记录')
    expect(normal).toContain('#1·账号 0「0.789/h」')
    expect(normal).not.toContain('Pro 20×'); expect(normal).not.toContain('Pro 5×')
    expect(normal).toContain('暂不可用')
    expect(normal).toContain('额度耗尽')
    if (rows[2].usage.state !== 'ok') throw new Error('fixture')
    rows[2].usage.weekly!.percent = 50
    const ultraCandidates = rows.map(row => ({ ...row, identity: row.fingerprint!, ...rankCodexQuota(row.usage, 'model', Date.now(), 'ultra') }))
    const ultra = JSON.stringify(codexAccountCard({ phase: 'accounts', total, scheduling: { candidates: ultraCandidates, ultra: true } }))
    expect(ultra).not.toContain('Ultra · Pro ≥ 0.5 份'); expect(ultra).toContain('#1·账号 0「0.789/h」')
    expect(ultra).toContain('Plus 无可用积分 · 不参与 Ultra')
  })
  test('renders the scheduling order before pagination, compact quota lines and an unchanged folded command panel', () => {
    const now = Date.now()
    const rows = [entry(0), entry(1), entry(2), entry(3), entry(4)]
    for (const [index, row] of rows.entries()) {
      row.email = `account-${index}@example.test`
      if (row.usage.state !== 'ok') throw new Error('fixture')
      row.usage = { ...row.usage, subscriptionType: 'pro', fetchedAt: now, fiveHour: null,
        weekly: { percent: index === 1 ? 0 : 50,
          resetsAt: new Date(index === 1 ? Math.floor(now / 1000) * 1000 + 168 * 3600_000
            : now + [100, 168, 4, 50, 24][index] * 3600_000), durationMins: 10080 } }
    }
    const firstUsage = rows[1].usage
    if (firstUsage.state !== 'ok') throw new Error('fixture')
    firstUsage.fiveHour = { percent: 0, resetsAt: new Date(now + 2 * 3600_000), durationMins: 300 }
    const total = aggregateCodexUsage(rows)
    const candidates = rows.map(row => ({ ...row, identity: row.fingerprint!, ...rankCodexQuota(row.usage, 'model', now) }))
    const view: CodexAccountCardView = { phase: 'accounts', total, scheduling: { candidates, ultra: false } }
    const panel = codexAccountPanel(view) as any
    const displayed = panel.elements.slice(0, 4)
    expect(displayed.map((row: any) => row.header.title.content.split('「')[0])).toEqual([
      '#1·账号 2', '#2·账号 4', '#3·账号 3', '#4·账号 1',
    ])
    expect(displayed[0].header.title.content).toBe('#1·账号 2「临期优先」 · 重置 0')
    expect(displayed[3].elements).toHaveLength(3)
    expect(displayed[3].elements[0].content).toBe("<font color='grey'>邮箱：account-1@example.test</font>")
    expect(displayed[3].elements[1].content).toBe("周　<font color='green'>▱▱▱▱▱▱</font>　0% <font color='grey'>「7.0d」</font>")
    expect(displayed[3].elements[2].content).toBe("5h　<font color='green'>▱▱▱▱▱▱</font>　0% <font color='grey'>「2.0h」</font>")
    expect(displayed[0].elements).toHaveLength(2)
    expect(displayed[0].elements[1].content).toContain('「4.0h」') // Display the real reset time, not the scoring horizon.
    expect(displayed.every((row: any) => row.expanded && row.vertical_spacing === '2px')).toBe(true)
    const next = codexAccountPanel({ ...view, page: 2 }) as any
    expect(next.elements[0].header.title.content).toStartWith('#5·账号 0「')
    expect(next.elements.at(-1)).toEqual(panel.elements.at(-1))
    expect(panel.elements.at(-1).expanded).toBe(false)
    expect(panel.elements.at(-1).header.title.content).toBe('⌨️ Codex 命令')
    expect(total.entries.map(row => row.account.id)).toEqual(['0', '1', '2', '3', '4'])
  })
  test('background activation errors are visible on the account without changing quota or ranking', () => {
    const rows = [entry(0)]
    if (rows[0].usage.state !== 'ok') throw new Error('fixture')
    rows[0].usage.weekly!.resetsAt = new Date(Date.now() + 24 * 3600_000)
    rows[0].usage.fiveHour!.resetsAt = new Date(Date.now() + 5 * 3600_000)
    const total = aggregateCodexUsage(rows)
    const candidates = rows.map(row => ({ ...row, identity: row.fingerprint!, ...rankCodexQuota(row.usage, 'model') }))
    const view: CodexAccountCardView = { phase: 'accounts', total, scheduling: { candidates, ultra: false } }
    const plain = codexAccountPanel(view) as any
    const failed = codexAccountPanel({ ...view, activationErrors: { '0': 'request succeeded; refresh <failed>' } }) as any
    expect(plain.elements[0].header.title.content).toStartWith('#1·')
    expect(failed.elements[0].header).toEqual(plain.elements[0].header)
    expect(failed.elements[0].elements.at(-1)).toMatchObject({ tag: 'collapsible_panel', expanded: false,
      header: { title: { content: '后台激活 MISS' } } })
    expect(JSON.stringify(failed)).toContain('request succeeded; refresh &#60;failed&#62;')
  })
  test('authorization is prominent and terminal cards remove the code and link', () => {
    const initial = JSON.stringify(codexAccountCard(waiting, true))
    expect(initial).toContain('ABCD-1234')
    expect(initial).toContain('打开授权页')
    expect(initial).toContain('blue-50')
    for (const phase of ['success', 'deleted', 'cancelled', 'expired', 'error'] as const) {
      const final = JSON.stringify(codexAccountCard({ ...waiting, phase, message: phase === 'error' ? '连接失败' : undefined }))
      expect(final).not.toContain('ABCD-1234')
      expect(final).not.toContain('https://auth.openai.com')
      expect(JSON.parse(final).config.streaming_mode).toBe(false)
    }
  })
  test('long diagnostics are collapsed and untrusted names cannot inject mentions or Markdown images', () => {
    const panel = codexAccountPanel({ phase: 'error', name: '<at id=all>![x](bad)', message: '登录失败', details: 'HTTP 503\nservice unavailable' }) as any
    const detail = panel.elements.find((e: any) => e.tag === 'collapsible_panel')
    expect(detail.expanded).toBe(false)
    expect(JSON.stringify(detail)).toContain('HTTP 503')
    expect(panel.header.title.tag).toBe('plain_text')
    const selected = JSON.stringify(codexAccountCard({ phase: 'selected', current: '<at id=all>', selected: '![x](bad)' }))
    expect(selected).not.toContain('<at id=all>')
    expect(selected).not.toContain('![x](bad)')
  })
  test('accounts retain zero and MISS distinctly and use bounded pages', () => {
    const entries = Array.from({ length: CODEX_ACCOUNTS_PAGE_SIZE + 1 }, (_, i) => entry(i))
    entries[1].usage = { state: 'network', reason: 'upstream offline' }
    if (entries[2].usage.state !== 'ok' || entries[3].usage.state !== 'ok') throw new Error('fixture')
    entries[2].usage.resetCredits = null
    entries[3].usage.resetCredits = 3
    const total = aggregateCodexUsage(entries)
    const panel = codexAccountPanel({ phase: 'accounts', total }) as any
    expect(panel.elements.slice(0, 4).map((row: any) => row.header.title.content)).toEqual([
      '#—·账号 0「MISS」 · 重置 0', '#—·账号 1「MISS」 · 重置 MISS',
      '#—·账号 2「MISS」 · 重置 MISS', '#—·账号 3「MISS」 · 重置 3',
    ])
    const first = JSON.stringify(codexAccountCard({ phase: 'accounts', total, currentId: '0', selectedId: '1' }))
    expect(first).not.toContain('实际邮箱')
    expect(first).toContain('邮箱：MISS')
    expect(first).toContain("5h　<font color='green'>▱▱▱▱▱▱</font>　0%")
    expect(first).toContain('额度 MISS')
    expect(first).toContain('upstream offline')
    expect(first).toContain('codex-accounts 2')
    expect(first).toContain('codex-reset [备注]')
    expect(first).not.toContain(`账号 ${CODEX_ACCOUNTS_PAGE_SIZE}`)
    expect(first).not.toContain('份额')
    const second = JSON.stringify(codexAccountCard({ phase: 'accounts', total, page: 2 }))
    expect(second).toContain(`账号 ${CODEX_ACCOUNTS_PAGE_SIZE}`)
    expect(second).not.toContain('账号 0')
    expect(() => codexAccountCard({ phase: 'accounts', total, page: 3 })).toThrow('页码')
  })
  test('an account that has to be signed in says so with its command, and leaves out quota, ranking and an unknown email', () => {
    const rows = [entry(0), entry(1), entry(2), entry(3)]
    rows[0].usage = { state: 'auth_failed', reason: 'refresh token was <revoked>. Please log out and sign in again.' }
    rows[1].usage = { state: 'auth_failed' }
    rows[2].usage = { state: 'no_credentials' }
    rows[2].account = { id: 'default', name: '默认' }
    rows[0].account.name = '工作 <at id=all>'
    rows[1].email = 'known@example.test'
    rows[0].emailError = rows[2].emailError = '该账号未登录 ChatGPT'
    const total = aggregateCodexUsage(rows)
    const candidates = rows.map(row => ({ ...row, identity: row.fingerprint!, ...rankCodexQuota(row.usage, 'model') }))
    for (const scheduling of [undefined, { candidates, ultra: false }]) {
      const panel = codexAccountPanel({ phase: 'accounts', total, ...(scheduling ? { scheduling } : {}) }) as any
      const row = (id: string) => panel.elements.find((e: any) => e.header?.title.content.includes(id))
      expect(row('工作').header.title.content).toBe('#—·工作 <at id=all>「登录已失效」')
      expect(row('工作').elements).toHaveLength(2)
      expect(row('工作').elements[0].content).toMatch(/^🔑 发送 \*\*codex-login 工作 .*\*\* 重新登录$/)
      expect(row('工作').elements[0].content).not.toContain('<at')
      expect(row('工作').elements[1]).toMatchObject({ tag: 'collapsible_panel', expanded: false, header: { title: { content: '查询错误' } } })
      expect(row('工作').elements[1].elements[0].content).toContain('Please log out and sign in again.')
      expect(row('账号 1').header.title.content).toBe('#—·账号 1「登录已失效」')
      expect(row('账号 1').elements.map((e: any) => e.content)).toEqual([
        "<font color='grey'>邮箱：known@example.test</font>", '🔑 发送 **codex-login 账号 1** 重新登录'])
      expect(row('默认').header.title.content).toBe('#—·默认「未登录」')
      expect(row('默认').elements.map((e: any) => e.content)).toEqual(['🔑 发送 **codex-login** 登录'])
      expect(row('账号 3').header.title.content).toContain(' · 重置 0')
    }
  })
  test('rejects malformed authorization fields before creating unsafe card links', () => {
    expect(() => codexAccountCard({ ...waiting, verification: { url: 'javascript:alert(1)', code: 'CODE' } })).toThrow()
    expect(() => codexAccountCard({ ...waiting, verification: { url: 'https://auth.openai.com', code: '`<at id=all>' } })).toThrow()
  })
  test('reset receipts show authoritative windows, zero cards, and explicit missing data', () => {
    const view: CodexAccountCardView = { phase: 'success', title: '额度已重置', message: '已使用 1 次重置卡。',
      resetUsage: { state: 'ok', fiveHour: { percent: 4, resetsAt: null }, weekly: { percent: 7, resetsAt: null }, resetCredits: 0, fetchedAt: 1,
        credits: { hasCredits: true, unlimited: false, balance: 1_250_000 } } }
    const card = JSON.stringify(codexAccountCard(view))
    expect(card).toContain('0 次可用'); expect(card).toContain('5h · 4%'); expect(card).toContain('周 · 7%')
    expect(card).toContain('积分 1.3m')
    expect(card).not.toContain('登录成功')
    const failed = JSON.stringify(codexAccountCard({ ...view, phase: 'warning', resetUsage: { state: 'network', reason: 'offline' }, details: 'offline' }))
    expect(failed).toContain('额度已重置'); expect(failed).toContain('额度 MISS'); expect(failed).toContain('offline')
    expect(failed).not.toContain('0 次可用')
  })
})

test('verbose upstream errors cannot crowd the account rows and command hints out of the card', () => {
  const reason = '<上游失败>🌕'.repeat(5000)
  const total = aggregateCodexUsage(Array.from({ length: 4 }, (_, i) => ({ ...entry(i), emailError: reason })))
  const json = JSON.stringify(codexAccountCard({ phase: 'accounts', total, details: reason,
    activationErrors: Object.fromEntries(total.entries.map(item => [item.account.id, reason])) }))
  expect(Buffer.byteLength(json)).toBeLessThan(28000)
  expect(json).toContain('详情过长，已截断')
  expect(json).toContain('codex-login')
  expect(json).toContain('账号 3')
})
