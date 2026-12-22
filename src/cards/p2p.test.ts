import { describe, expect, test } from 'bun:test'
import { P2P_CONSOLE_HINT, P2P_REFRESH_ACTION, p2pConsoleCard, type P2pConsoleOpts } from './p2p'
import { CARD_JSON_SAFE_BYTES, serializedCardBytes } from './elements'
import type { SysInfo } from '../sysinfo'
import type { AccountUsage } from '../account-usage'

const sysinfo: SysInfo = {
  cpu: { cores: 8, load1: 0.42, load5: 0.37, load15: 0.29 },
  mem: { totalBytes: 16 * 1024 ** 3, availBytes: 6 * 1024 ** 3, usedBytes: 10 * 1024 ** 3, percent: 63 },
  // 工作目录所在磁盘：80% 已用，剩 15G。
  disks: [{ totalBytes: 75 * 1024 ** 3, availBytes: 15 * 1024 ** 3, usedBytes: 60 * 1024 ** 3, percent: 80 }],
  services: [{ name: 'codex-probe-runner', active: 'active', sub: 'running', lastActiveAgoSec: 120, stateAgoSec: 120 }],
  servicesError: null,
}
const accountUsages: AccountUsage[] = [
  { id: 'deepseek', label: 'DeepSeek', usage: { state: 'ok', kind: 'balance', balance: { remaining: 12.34, currency: 'CNY' }, windows: [] } },
  { id: 'glm', label: 'GLM', usage: { state: 'ok', windows: [{ kind: 'monthly', label: '月度工具', percent: 50, resetsAt: null }] } },
]
const peers: P2pConsoleOpts['peers'] = [
  // A caller may hand over account names and the live model; the 1:1 card decides what to show.
  { name: 'foo*x', status: 'idle', claudeAccountName: '备用账号', model: 'claude-opus-5-5', effort: 'high' },
  { name: 'foo', status: 'working', uptimeMs: 65_000, codexAccountName: '工作订阅', model: 'gpt-5.2-codex', effort: 'high', workload: { background: 2, subagents: 1 } },
]

function ids(card: any): unknown[] {
  return card.body.elements.map((element: any) => element.element_id)
}

function section(card: any, id: string): any {
  return card.body.elements.find((element: any) => element.element_id === id)
}

/** Every project block of the active-projects section, in display order. */
function blocks(card: any): string[] {
  return section(card, 'console_projects').elements.flatMap((element: any) => element.content.split('\n\n'))
}

/** Every interactive element anywhere in the card: buttons and callback values. */
function interactions(card: any): { buttons: any[]; callbacks: unknown[] } {
  const buttons: any[] = []
  const callbacks: unknown[] = []
  JSON.stringify(card, (_key, node) => {
    if (node && typeof node === 'object' && node.tag === 'button') buttons.push(node)
    if (node && typeof node === 'object' && node.type === 'callback') callbacks.push(node.value)
    return node
  })
  return { buttons, callbacks }
}

/** The last row: the 1:1 hint on the left, the refresh button on the right, both vertically centred, nothing else. */
function expectFooter(card: any): void {
  const footer = card.body.elements.at(-1)
  expect(footer.tag).toBe('column_set')
  expect(footer.columns).toHaveLength(2)
  const [hint, action] = footer.columns
  expect(hint).toMatchObject({ tag: 'column', width: 'weighted', weight: 3, vertical_align: 'center' })
  expect(hint.elements).toEqual([{ tag: 'markdown', text_size: 'notation', content: P2P_CONSOLE_HINT }])
  expect(action).toMatchObject({ tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center' })
  expect(action.elements).toEqual([{
    tag: 'button', text: { tag: 'plain_text', content: '刷新' }, type: 'default', width: 'fill',
    behaviors: [{ type: 'callback', value: { kind: 'p2p_panel_refresh' } }],
  }])
}

describe('1:1 read-only panel card', () => {
  test('the panel shows projects with accounts and models, every account quota and the host, without any reader gating', () => {
    const card = p2pConsoleCard({ peers, sysinfo, accountUsages }) as any
    expect(card.header.title.content).toBe('🌟 Lodestar')
    expect(card.header.subtitle.content).toBe('2 个项目运行中')
    // Only what needs attention becomes a header tag.
    expect(card.header.text_tag_list).toEqual([{ tag: 'text_tag', text: { tag: 'plain_text', content: '工作中 1' }, color: 'blue' }])
    expect(card.header.template).toBe('blue')
    expect(card.config.summary.content).toBe('Lodestar · 2 个项目运行中 · 工作中 1')
    expect(ids(card)).toEqual(['console_projects', 'console_usage', 'console_host', undefined])
    // Smaller body text and tighter spacing keep the whole overview compact.
    expect(card.body.padding).toBe('8px')
    expect(card.body.vertical_spacing).toBe('8px')
    const projects = section(card, 'console_projects')
    expect(projects.expanded).toBe(true)
    expect(projects.padding).toBe('6px')
    expect(projects.vertical_spacing).toBe('4px')
    expect(projects.elements[0].text_size).toBe('notation')
    expect(projects.header.title.content).toBe('🗂 活跃项目 (2)')
    // Sorted by name, so a group's temp and wt groups sit next to it; the status dot leads each block
    // and already says idle/working, so the row carries no status words; the counts and the uptime keep
    // their own line, and the account shares one line with the model the project actually runs.
    expect(blocks(card)).toEqual([
      "⚙️ **`foo`**\n<font color='grey'>🤖1·⏳2 · 已运行 1m</font>\n<font color='grey'>Codex·工作订阅 · gpt-5.2-codex/high</font>",
      "🟢 **`foo*x`**\n<font color='grey'>Claude·备用账号 · claude-opus-5-5/high</font>",
    ])
    const usage = section(card, 'console_usage')
    expect(usage.expanded).toBe(true)
    expect(usage.header.title.content).toBe('📊 账号额度')
    expect(usage.elements).toEqual([{ tag: 'markdown', text_size: 'notation', content:
      "**DeepSeek**　余额 ¥12.34\n\n**GLM**\n月工具　<font color='green'>▰▰▰▱▱▱</font> 50%" }])
    const host = section(card, 'console_host')
    // The host opens with the card, titled by its section name; the values are in the body.
    expect(host.expanded).toBe(true)
    expect(host.header.title.content).toBe('🖥 主机')
    // 硬盘按工作目录所在的磁盘显示占用与剩余。
    expect(host.elements[0].content).toContain('**硬盘**　占用 80% · 剩余 15G')
    expectFooter(card)
    expect(JSON.stringify(card)).not.toContain('当前')
    // The refresh is the panel's only button; nothing on it acts on a project.
    expect(interactions(card)).toEqual({ buttons: [expect.objectContaining({ text: { tag: 'plain_text', content: '刷新' } })], callbacks: [P2P_REFRESH_ACTION] })
  })

  test('every variant of the panel ends with the same refresh, and nothing else is clickable', () => {
    const failed: AccountUsage = { id: 'glm', label: 'GLM', usage: { state: 'network', reason: 'offline', windows: [] } }
    const variants = [
      p2pConsoleCard({ peers, sysinfo, accountUsages }),
      p2pConsoleCard({ peers: [], notice: '⚠️ 部分项目读取失败，已隐藏：读取超时', accountUsages: [failed] }),
      p2pConsoleCard({ peers: [{ name: 'bar', status: 'awaiting_permission' }], sysinfo: { ...sysinfo, servicesError: 'launchctl MISS' } }),
    ] as any[]
    for (const card of variants) {
      expectFooter(card)
      expect(interactions(card).callbacks).toEqual([{ kind: 'p2p_panel_refresh' }])
      expect(interactions(card).buttons).toHaveLength(1)
    }
    // Refreshing patches the card that was sent, so it stays a shared, updatable card.
    expect(variants.every(card => card.config.update_multi === true)).toBe(true)
  })

  // The refresh result is a Feishu toast: written on the card it would look the same after every refresh.
  test('the panel never carries a refresh result, and its refresh is bound to the 1:1 chat it is sent to', () => {
    const bound = p2pConsoleCard({ peers, sysinfo, accountUsages, chatId: 'oc_p2p' }) as any
    expect(JSON.stringify(bound)).not.toContain('刷新完成')
    expect(bound.body.elements.at(-1).columns).toHaveLength(2)
    expect(interactions(bound).callbacks).toEqual([{ kind: 'p2p_panel_refresh', chat_id: 'oc_p2p' }])
    expect(interactions(bound).buttons).toHaveLength(1)
  })

  test('approvals and failed services are called out in the header, approvals in orange', () => {
    const failed: SysInfo = { ...sysinfo, services: [
      { name: 'cc-a', active: 'failed', sub: 'failed', lastActiveAgoSec: 60, stateAgoSec: 60 },
      ...sysinfo.services,
    ] }
    const card = p2pConsoleCard({ sysinfo: failed, accountUsages: [], peers: [
      ...peers, { name: 'bar', status: 'awaiting_permission', uptimeMs: 8_000 },
    ] }) as any
    expect(card.header.template).toBe('orange')
    expect(card.header.text_tag_list.map((tag: any) => [tag.text.content, tag.color])).toEqual([
      ['等审批 1', 'orange'], ['工作中 1', 'blue'], ['服务失败 1', 'red'],
    ])
    expect(blocks(card)[0]).toBe("🔐 **`bar`**\n<font color='grey'>已运行 8s</font>")
    expect(section(card, 'console_host').header.title.content).toBe('🖥 主机')
    expect(section(card, 'console_usage').elements[0].content).toBe("<font color='grey'>暂无已配置账号</font>")
  })

  test('a project\'s temp and wt groups stay next to it, even beside other projects sharing its prefix', () => {
    const names = ['feishu-web*x', 'feishu*btw', 'feishu_v2', 'feishu[wt]*x', 'feishu-web', 'feishu', 'feishu[wt]', 'alpha']
    const card = p2pConsoleCard({ peers: names.map(name => ({ name, status: 'idle' as const })) }) as any
    const shown = blocks(card).map(block => block.match(/`([^`]+)`/)![1])
    expect(shown).toHaveLength(names.length)
    expect(shown[0]).toBe('alpha')
    // Each project's own groups form one contiguous run, the project itself first.
    const run = (project: string) => shown.map((name, index) => [name, index] as const)
      .filter(([name]) => name === project || name.startsWith(`${project}*`) || name.startsWith(`${project}[`))
      .map(([, index]) => index)
    for (const [project, size] of [['feishu', 4], ['feishu_v2', 1], ['feishu-web', 2]] as const) {
      const indexes = run(project)
      expect(indexes).toHaveLength(size)
      expect(indexes.at(-1)! - indexes[0]!).toBe(size - 1)
      expect(shown[indexes[0]!]).toBe(project)
    }
  })

  test('an empty list renders and a lookup note goes first', () => {
    const card = p2pConsoleCard({ peers: [], notice: '⚠️ 部分项目读取失败，已隐藏' }) as any
    const elements = card.body.elements
    expect(elements[0]).toEqual({ tag: 'markdown', text_size: 'notation', content: '⚠️ 部分项目读取失败，已隐藏' })
    expect(elements[1].header.title.content).toBe('🗂 活跃项目 (0)')
    expect(elements[1].elements).toEqual([{ tag: 'markdown', text_size: 'notation', content: "<font color='grey'>暂无运行中的项目</font>" }])
    expectFooter(card)
    expect(card.header.subtitle).toBeUndefined()
    expect(card.header.text_tag_list).toBeUndefined()
    expect(card.header.template).toBe('green')
  })

  test('failed accounts keep only MISS inline and their reasons fold into a collapsed panel', () => {
    const failed: AccountUsage = { id: 'glm', label: 'GLM', usage: { state: 'network', reason: 'upstream <offline>', windows: [] } }
    const ok: AccountUsage = { id: 'deepseek', label: 'DeepSeek', usage: { state: 'ok', kind: 'balance', balance: { remaining: 1, currency: 'CNY' }, windows: [] } }
    const card = p2pConsoleCard({ peers: [], accountUsages: [ok, failed] }) as any
    const usage = section(card, 'console_usage')
    expect(usage.elements[0].content).toBe("**DeepSeek**　余额 ¥1.00\n\n**GLM**　<font color='red'>MISS</font>")
    const details = usage.elements[1]
    expect(details.tag).toBe('collapsible_panel')
    expect(details.expanded).toBe(false)
    expect(details.header.title.content).toBe('⚠️ 额度读取失败 (1)')
    // 原因完整放进折叠面板，并且按行内文本转义，不注入卡片标签。
    expect(details.elements[0].content).toContain('GLM')
    expect(details.elements[0].content).toContain('upstream &#60;offline&#62;')
    // 主机读不到服务列表时也只留 MISS，原因折叠。
    const hostCard = p2pConsoleCard({ peers: [], accountUsages: [], sysinfo: { ...sysinfo, servicesError: 'launchctl MISS' } }) as any
    const host = section(hostCard, 'console_host')
    expect(host.elements[0].content).toContain("<font color='red'>MISS</font>")
    expect(host.elements[0].content).not.toContain('launchctl MISS')
    expect(host.elements[1].expanded).toBe(false)
    expect(host.elements[1].header.title.content).toBe('⚠️ 主机读取失败')
    expect(host.elements[1].elements[0].content).toBe('服务列表：launchctl MISS')
  })

  test('many projects and accounts stay well inside the card component limit', () => {
    const many = Array.from({ length: 45 }, (_, index) => ({ name: `p${String(index).padStart(2, '0')}`, status: 'idle' as const }))
    const usages = Array.from({ length: 25 }, (_, index) => ({ id: `a${index}`, label: `a${index}`, usage: accountUsages[0]!.usage }))
    const card = p2pConsoleCard({ peers: many, sysinfo, accountUsages: usages }) as any
    // 20 projects and 10 accounts per markdown element.
    expect(section(card, 'console_projects').elements).toHaveLength(3)
    expect(section(card, 'console_usage').elements).toHaveLength(3)
    expect(blocks(card)).toHaveLength(45)
    const count = (elements: any[]): number => elements.reduce((sum, element) => sum + 1 + count(element.elements ?? []), 0)
    expect(count(card.body.elements)).toBeLessThan(20)
  })

  test('large account errors do not break the whole panel or hide healthy accounts and projects', () => {
    const failed: AccountUsage = {
      id: 'err', label: '故障账号', usage: { state: 'network', windows: [], reason: '&错误'.repeat(6000) },
    }
    const card = p2pConsoleCard({ peers, sysinfo, accountUsages: [...Array(24).fill(failed), ...accountUsages], chatId: 'oc_panel' })
    expect(serializedCardBytes(card)).toBeLessThanOrEqual(CARD_JSON_SAFE_BYTES)
    const text = JSON.stringify(section(card, 'console_usage'))
    expect(text).toContain('故障账号')
    expect(text).toContain('MISS')
    expect(text).toContain('已省略 24 条额度错误详情')
    expect(text).toContain('DeepSeek')
    expect(blocks(card)).toHaveLength(2)
    expect(interactions(card).callbacks).toEqual([{ ...P2P_REFRESH_ACTION, chat_id: 'oc_panel' }])
  })

  test('oversized sections keep full totals and explicitly omit whole rows within the serialized byte budget', () => {
    const card = p2pConsoleCard({
      peers: [...peers, ...Array.from({ length: 500 }, (_, i) => ({
        name: `项目${i}`, status: 'working' as const, model: '模型😀'.repeat(6),
      }))],
      accountUsages: [{ ...accountUsages[0]!, label: '大'.repeat(50_000) }, ...accountUsages],
      sysinfo: { ...sysinfo, servicesError: 'offline'.repeat(6000) },
      notice: '部分项目已隐藏', chatId: 'oc_panel',
    }) as any
    expect(serializedCardBytes(card)).toBeLessThanOrEqual(CARD_JSON_SAFE_BYTES)
    expect(card.header.subtitle.content).toBe('502 个项目运行中')
    expect(JSON.stringify(card)).toContain('部分项目已隐藏')
    expect(JSON.stringify(section(card, 'console_usage'))).toContain('已省略 1 项')
    expect(JSON.stringify(section(card, 'console_usage'))).toContain('DeepSeek')
    expect(JSON.stringify(section(card, 'console_host'))).toContain('已省略')
    expect(JSON.stringify(section(card, 'console_projects'))).toContain('已省略')
    expect(interactions(card).callbacks).toEqual([{ ...P2P_REFRESH_ACTION, chat_id: 'oc_panel' }])
  })

  test('element ids stay within the Card Kit limit and unique', () => {
    const card = p2pConsoleCard({ peers: [], sysinfo, accountUsages }) as any
    const elementIds = ids(card).filter(Boolean) as string[]
    for (const id of elementIds) expect(id).toMatch(/^[A-Za-z][A-Za-z0-9_]{0,19}$/)
    expect(new Set(elementIds).size).toBe(elementIds.length)
  })
})

describe('1:1 panel account row', () => {
  test('non-subscription sources write their source name; subscriptions keep Claude·/Codex·', () => {
    const card = p2pConsoleCard({ peers: [
      { name: 'a-glm', status: 'idle', accountLabel: 'GLM', model: 'glm-5.3', effort: 'high' },
      { name: 'b-relay', status: 'idle', accountLabel: '中转*站', model: 'claude-opus-5-5' },
      { name: 'c-sub', status: 'idle', claudeAccountName: '备_用', model: 'opus' },
      { name: 'd-codex', status: 'idle', codexAccountName: '工作订阅' },
    ] }) as any
    // 与启动卡同口径：GLM、中转站等写来源名，账号文字照样转义 markdown。
    expect(blocks(card)).toEqual([
      "🟢 **`a-glm`**\n<font color='grey'>GLM · glm-5.3/high</font>",
      "🟢 **`b-relay`**\n<font color='grey'>中转&#42;站 · claude-opus-5-5</font>",
      "🟢 **`c-sub`**\n<font color='grey'>Claude·备&#95;用 · opus</font>",
      "🟢 **`d-codex`**\n<font color='grey'>Codex·工作订阅</font>",
    ])
  })
})
