import { describe, expect, test } from 'bun:test'
import { P2P_REFRESH_ACTION, P2P_STATS_ACTION, p2pConsoleCard, type P2pConsoleOpts } from './p2p'
import { sessionTpmLabel, tpmContent, tpmElement } from './tpm'
import { CARD_JSON_SAFE_BYTES, neutralizeMarkdownImagesInCard, serializedCardBytes } from './elements'
import { TpsCounter } from '../token-stats/tpm'
import type { SysInfo } from '../sysinfo'
import type { AccountUsage } from '../account-usage'

const sysinfo: SysInfo = {
  cpu: { cores: 8, load1: 0.42, load5: 0.37, load15: 0.29 },
  mem: { totalBytes: 16 * 1024 ** 3, availBytes: 6 * 1024 ** 3, usedBytes: 10 * 1024 ** 3, percent: 63 },
  swap: {
    usage: { usedBytes: 2 * 1024 ** 3, totalBytes: 8 * 1024 ** 3 },
    rates: { kind: 'swap', inBytesPerSec: 32 * 1024, outBytesPerSec: 0 },
    errors: [],
  },
  processes: {
    cpu: [{ pid: 101, name: 'node', value: 142.4 }, { pid: 102, name: 'Google Chrome Helper', value: 9.96 }, { pid: 103, name: 'bun', value: 0.44 }],
    mem: [{ pid: 104, name: 'java', value: 3 * 1024 ** 3 }, { pid: 101, name: 'node', value: 437 * 1024 ** 2 }, { pid: 105, name: '企业微信', value: 95 * 1024 ** 2 }],
    errors: [],
  },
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

/** Every project block of the active-projects section, in display order: the project first, one row per derived session. */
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

/** The two actions share the entire last row. */
function expectFooter(card: any): void {
  const footer = card.body.elements.at(-1)
  expect(footer.tag).toBe('column_set')
  expect(footer.columns).toHaveLength(2)
  expect(JSON.stringify(card)).not.toContain('单聊只能查看')
  const [stats, action] = footer.columns
  expect(stats).toMatchObject({ tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center' })
  expect(stats.elements).toEqual([{
    tag: 'button', text: { tag: 'plain_text', content: '统计' }, type: 'default', width: 'fill',
    behaviors: [{ type: 'callback', value: { kind: 'p2p_token_stats' } }],
  }])
  expect(action).toMatchObject({ tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center' })
  expect(action.elements).toEqual([{
    tag: 'button', text: { tag: 'plain_text', content: '刷新' }, type: 'default', width: 'fill',
    behaviors: [{ type: 'callback', value: { kind: 'p2p_panel_refresh' } }],
  }])
}

describe('1:1 read-only panel card', () => {
  test('tps uses at most three digits and one decimal across sessions, panels and group text', () => {
    const examples = [
      [0, '0'], [0.01, '＜0.1'], [0.1, '0.1'], [5.04, '5'], [9.98, '10'],
      [39.61, '39.6'], [99.94, '99.9'], [99.95, '100'], [100, '100'], [123.5, '124'],
      [999.49, '999'], [999.5, '1K'], [12_550, '12.6K'], [112_500, '113K'],
      [999_500, '1M'], [999_500_000, '1G'], [NaN, 'MISS'], [-1, 'MISS'],
    ] as const
    for (const [rate, label] of examples) {
      expect(sessionTpmLabel({ rate, partial: false })).toBe('tps ' + label)
    }
    const sample = new TpsCounter(Date.now())
    const snapshot = sample.snapshot()
    snapshot.total = [39.61, 45.098, 50.389, 0]
    snapshot.models.push({ model: 'model', rates: [9.86, 100.49, 150.65, 0] })
    snapshot.providers = [{ provider: 'codex', rates: [0.02, 99.98, 999.51, 0], partial: false }]
    const text = tpmContent(snapshot)
    expect(text).toContain('**总计**　39.6 / 45.1 / 50.4')
    expect(text).toContain('`model` 9.9 / 100 / 151')
    expect(text).toContain('**Codex**　＜0.1 / 100 / 1K')
    expect(snapshot.total).toEqual([39.61, 45.098, 50.389, 0])
  })

  test('device tps shows only the total and top three even when settlement and both detail panels are available', () => {
    const opts: P2pConsoleOpts = {
      peers: [], accountUsages, sysinfo,
      tpm: {
        asOf: new Date(2026, 11, 31, 9, 5, 7).getTime(), total: [112500, 14500, 5000, 741], partial: false,
        claudeBalance: true,
        providers: [{ provider: 'claude', rates: [12500, 3000, 1800, 220], partial: false }],
        models: [
          { model: 'gpt-5.4', rates: [100000, 7000, 1300, 230] },
          { model: 'claude-opus-5-5', rates: [12500, 3000, 900, 150] },
          { model: 'glm-5.3-flash', rates: [0, 4500, 1900, 291] },
          { model: 'claude-haiku-5-5', rates: [0, 0, 900, 70] },
          { model: 'old-model', rates: [0, 0, 0, 123] },
        ],
      },
    }
    const card = p2pConsoleCard(opts)
    const tpm = section(card, 'console_tpm')
    const host = section(card, 'console_host')
    expect(ids(card).slice(-3)).toEqual(['console_tpm', 'console_host', undefined])
    expect(tpm.expanded).toBe(true)
    expect(tpm.header.title.content).toBe('📈 本机 tps 10m/1h/1d · 09:05')
    expect(tpm.header.background_color).toBe(host.header.background_color)
    expect(tpm.border).toEqual(host.border)
    expect(tpm.elements[0].text_size).toBe('notation')
    expect(tpm.elements[0].content.split('\n')).toEqual([
      '**总计**　113K / 14.5K / 5K',
      '　· `gpt-5.4` 100K / 7K / 1.3K',
      '　· `Opus 5.5` 12.5K / 3K / 900',
      '　· `glm-5.3-flash` 0 / 4.5K / 1.9K',
    ])
    expect(tpm.elements).toHaveLength(1)
    expect(JSON.stringify(card)).not.toMatch(/未逐笔列出|其余模型|按后端查看|Haiku/)
    expect(JSON.stringify(tpm)).not.toMatch(/old-model|741|7天|7d|\||已省略|分页/)
    expectFooter(card)

    const group = tpmElement('本群', opts.tpm!) as any
    expect(group.elements[0].content).toContain('未逐笔列出的结算用量')
    expect(group.elements[1]).toMatchObject({
      tag: 'collapsible_panel', expanded: false, header: { title: { content: '其余模型 (1)' } },
      elements: [{ content: '　· `Haiku 5.5` 0 / 0 / 900' }],
    })
    expect(group.elements[2].header.title.content).toBe('按后端查看')
  })

  test('the tps ranking uses per-second output rates for 10m, then 1h and 1d, excluding older models', () => {
    const now = Date.now()
    const counter = new TpsCounter(now)
    const content = () => section(p2pConsoleCard({ peers: [], tpm: counter.snapshot() }), 'console_tpm').elements[0].content
    counter.add(now - 86_400_000, 'old', 8_000_000)
    expect(content()).toBe('**总计**　0 / 0 / 0')
    counter.add(now - 86_399_999, 'day', 1)
    expect(content()).toBe('**总计**　0 / 0 / 1\n　· `day` 0 / 0 / 1')
    counter.add(now - 20 * 60_000, 'hour', 60)
    counter.add(now - 20 * 60_000, 'tied', 60)
    counter.add(now - 70 * 60_000, 'tied', 300)
    counter.add(now, 'active', 10)
    expect(content().split('\n')).toEqual([
      '**总计**　10 / 65 / 108',
      '　· `active` 10 / 5 / 2.5',
      '　· `tied` 0 / 30 / 90',
      '　· `hour` 0 / 30 / 15',
    ])
  })

  test('only group tps offers backend details, while the device still warns about missing records', () => {
    const opts: P2pConsoleOpts = {
      peers: [], tpm: {
        asOf: Date.now(), total: [1200, 600, 600, 750], partial: true,
        models: [{ model: 'glm-5.3-flash', rates: [1200, 600, 600, 750] }],
        providers: [
          { provider: 'codex', rates: [0, 0, 0, 0], partial: false },
          { provider: 'claude', rates: [1200, 600, 600, 750], partial: true },
          { provider: 'dsh', rates: null, partial: true },
          { provider: 'agy', rates: [0, 0, 0, 0], partial: false },
        ],
      },
    }
    const card = p2pConsoleCard(opts)
    const tpm = section(card, 'console_tpm')
    expect(tpm.elements[0].content).toContain('`glm-5.3-flash` 1.2K / 600 / 600')
    expect(tpm.elements[0].content).not.toContain('Claude Code')
    expect(tpm.elements[0].content).toContain('部分记录缺失')
    expect(tpm.elements).toHaveLength(1)
    const group = tpmElement('本群', opts.tpm!) as any
    expect(group.elements[1]).toMatchObject({
      tag: 'collapsible_panel', expanded: false, header: { title: { content: '按后端查看' } },
      elements: [{ tag: 'markdown', text_size: 'notation', content: [
        '**Codex**　0 / 0 / 0',
        '**Claude Code**　1.2K / 600 / 600（部分）',
        "**DeepSeek Harness**　<font color='red'>MISS</font>",
        '**Antigravity**　0 / 0 / 0',
        "<font color='grey'>tps = 输出 Token（含推理）÷ 活跃秒数</font>",
      ].join('\n') }],
    })
    expect(JSON.stringify(tpm)).not.toContain('750')
    expectFooter(card)
  })

  test('the tps list keeps model names literal and a partial-data warning without expanding for other models', () => {
    const card = p2pConsoleCard({
      peers, accountUsages, sysinfo, chatId: 'oc_test',
      tpm: {
        asOf: Date.now(), total: [1_245_000, 0, 0, 0], partial: true,
        models: Array.from({ length: 500 }, (_, i) => ({ model: 'a`\n<at id=all>_' + i, rates: [2490, 0, 0, 0] })),
      },
    })
    const md = section(neutralizeMarkdownImagesInCard(card), 'console_tpm').elements[0].content
    expect(md).toContain('`a`&#96;` <\u200bat id=all>_0`')
    expect(md).not.toContain('<at')
    expect(md).toContain('**总计**　1.2M / 0 / 0')
    expect(md.split('\n').filter((line: string) => line.startsWith('　· '))).toHaveLength(3)
    expect(md).toContain('部分记录缺失')
    expect(section(card, 'console_tpm').elements).toHaveLength(1)
    expect(md).not.toContain('已省略')
    expect(serializedCardBytes(card)).toBeLessThanOrEqual(CARD_JSON_SAFE_BYTES)
    expect(interactions(card).callbacks).toEqual([
      { ...P2P_STATS_ACTION, chat_id: 'oc_test' }, { ...P2P_REFRESH_ACTION, chat_id: 'oc_test' },
    ])
  })

  test('the panel shows projects with accounts and models, every account quota and the host, without any reader gating', () => {
    const card = p2pConsoleCard({ peers, sysinfo, accountUsages }) as any
    expect(card.header.title.content).toBe('🌟 Lodestar')
    // One project with its temporary session, and three Agents: both sessions plus the running subagent.
    expect(card.header.subtitle.content).toBe('1 个项目 · 3 个 Agent 运行中')
    // Only what needs attention becomes a header tag.
    expect(card.header.text_tag_list).toEqual([{ tag: 'text_tag', text: { tag: 'plain_text', content: '工作中 1' }, color: 'blue' }])
    expect(card.header.template).toBe('blue')
    expect(card.config.summary.content).toBe('Lodestar · 1 个项目 · 3 个 Agent 运行中 · 工作中 1')
    expect(ids(card)).toEqual(['console_projects', 'console_usage', 'console_tpm', 'console_host', undefined])
    // Smaller body text and tighter spacing keep the whole overview compact.
    expect(card.body.padding).toBe('8px')
    expect(card.body.vertical_spacing).toBe('8px')
    const projects = section(card, 'console_projects')
    expect(projects.expanded).toBe(true)
    expect(projects.padding).toBe('6px')
    expect(projects.vertical_spacing).toBe('4px')
    expect(projects.elements[0].text_size).toBe('notation')
    expect(projects.header.title.content).toBe('🗂 活跃项目 (1) · 3 个 Agent')
    // The status dot leads and already says idle/working, so no row carries status words; the project's own
    // session keeps the counts and the uptime on one line, the account with the model it runs on the next.
    // The temporary session is one row under the project, not a project of its own.
    expect(blocks(card)).toEqual([[
      '⚙️ **`foo`**',
      "<font color='grey'>🤖1·⏳2 · 已运行 1m</font>",
      "<font color='grey'>Codex·工作订阅 · gpt-5.2-codex/high</font>",
      "　· 🟢 `*x` <font color='grey'>Claude·备用账号 · claude-opus-5-5/high</font>",
    ].join('\n')])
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
    // The service list starts folded: only its count shows until someone opens it.
    expect(host.elements[0].content).not.toContain('服务')
    expect(host.elements).toHaveLength(2)
    expect(host.elements[1]).toMatchObject({ tag: 'collapsible_panel', expanded: false,
      header: { title: { content: '服务 cc-* / codex-* (1)' } },
      elements: [{ tag: 'markdown', text_size: 'notation', content: '🟢 `codex-probe-runner` · 已运行 2m' }] })
    expectFooter(card)
    expect(JSON.stringify(card)).not.toContain('当前')
    // The refresh is the panel's only button; nothing on it acts on a project.
    expect(interactions(card).callbacks).toEqual([P2P_STATS_ACTION, P2P_REFRESH_ACTION])
  })

  test('the host lists the busiest processes under the load and the memory they add up to', () => {
    const host = (processes: SysInfo['processes']) => section(p2pConsoleCard({ peers: [], accountUsages: [], sysinfo: { ...sysinfo, processes } }), 'console_host')
    expect(host(sysinfo.processes).elements[0].content.split('\n')).toEqual([
      '**负载**　0.42 / 0.37 / 0.29 (8核)',
      '　· `node` 142%',
      '　· `Google Chrome Helper` 10%',
      '　· `bun` 0.4%',
      '**内存**　63% (10G/16G)',
      '　· `java` 3.0G',
      '　· `node` 437M',
      '　· `企业微信` 95M',
      '**虚拟内存**　25% (2.0G/8.0G)',
      '**换页**　换入 32K/s · 换出 0B/s',
      '**硬盘**　占用 80% · 剩余 15G',
    ])

    // One list that could not be read says so in its place; the other keeps its rows, and the reason is folded.
    const partial = host({ cpu: null, mem: [{ pid: 7, name: 'a`b</font>*c*', value: 1024 ** 3 }], errors: ['ps <MISS>'] })
    expect(partial.elements[0].content.split('\n').slice(1, 4)).toEqual([
      '　· 占用最多的进程　MISS',
      '**内存**　63% (10G/16G)',
      // Any program can pick its own name: it stays literal and ends no tag or code span early.
      '　· `a`&#96;`b</font>*c*` 1.0G',
    ])
    expect(partial.elements.at(-1)).toMatchObject({ tag: 'collapsible_panel', expanded: false,
      header: { title: { content: '⚠️ 主机读取失败' } }, elements: [{ content: '进程占用：ps &#60;MISS&#62;' }] })

    // Nothing used any CPU while it was measured: an empty list is not a failed one.
    const idle = host({ ...sysinfo.processes, cpu: [] })
    expect(idle.elements[0].content.split('\n').slice(0, 3)).toEqual(['**负载**　0.42 / 0.37 / 0.29 (8核)', '　· 各进程都空闲', '**内存**　63% (10G/16G)'])
    expect(JSON.stringify(idle)).not.toContain('读取失败')
  })

  test('swap allocation and paging rates can fail independently and Windows labels all paging I/O', () => {
    const host = (swap: SysInfo['swap']) => section(p2pConsoleCard({ peers: [], accountUsages: [], sysinfo: { ...sysinfo, swap } }), 'console_host')
    const partial = host({ usage: { usedBytes: 0, totalBytes: 0 }, rates: null, errors: ['vm_stat <denied>'] })
    expect(partial.elements[0].content).toContain('**虚拟内存**　未分配\n**换页**　MISS')
    expect(partial.elements[0].content).not.toContain('denied')
    expect(partial.elements.at(-1)).toMatchObject({ expanded: false,
      header: { title: { content: '⚠️ 主机读取失败' } }, elements: [{ content: '虚拟内存：vm&#95;stat &#60;denied&#62;' }] })
    const windows = host({ usage: null, rates: { kind: 'paging', inBytesPerSec: 127.7, outBytesPerSec: 2 * 1024 ** 2 }, errors: [] })
    expect(windows.elements[0].content).toContain('**虚拟内存**　MISS\n**换页**　读入 128B/s · 写出 2M/s（含映射文件）')
    const invalid = host({ usage: { usedBytes: 1, totalBytes: 0 }, rates: { kind: 'swap', inBytesPerSec: NaN, outBytesPerSec: -1 }, errors: [] })
    expect(invalid.elements[0].content).toContain('**虚拟内存**　MISS\n**换页**　MISS')
  })

  test('every variant of the panel ends with stats and refresh, and nothing else is clickable', () => {
    const failed: AccountUsage = { id: 'glm', label: 'GLM', usage: { state: 'network', reason: 'offline', windows: [] } }
    const variants = [
      p2pConsoleCard({ peers, sysinfo, accountUsages }),
      p2pConsoleCard({ peers: [], notice: '⚠️ 部分项目读取失败，已隐藏：读取超时', accountUsages: [failed] }),
      p2pConsoleCard({ peers: [{ name: 'bar', status: 'awaiting_permission' }], sysinfo: { ...sysinfo, servicesError: 'launchctl MISS' } }),
    ] as any[]
    for (const card of variants) {
      expectFooter(card)
      expect(interactions(card).callbacks).toEqual([P2P_STATS_ACTION, P2P_REFRESH_ACTION])
      expect(interactions(card).buttons).toHaveLength(2)
    }
    // Refreshing patches the card that was sent, so it stays a shared, updatable card.
    expect(variants.every(card => card.config.update_multi === true)).toBe(true)
  })

  // The refresh result is a Feishu toast: written on the card it would look the same after every refresh.
  test('the panel never carries a refresh result, and its refresh is bound to the 1:1 chat it is sent to', () => {
    const bound = p2pConsoleCard({ peers, sysinfo, accountUsages, chatId: 'oc_p2p' }) as any
    expect(JSON.stringify(bound)).not.toContain('刷新完成')
    expect(bound.body.elements.at(-1).columns).toHaveLength(2)
    expect(interactions(bound).callbacks).toEqual([
      { kind: 'p2p_token_stats', chat_id: 'oc_p2p' }, { kind: 'p2p_panel_refresh', chat_id: 'oc_p2p' },
    ])
    expect(interactions(bound).buttons).toHaveLength(2)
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
    const host = section(card, 'console_host')
    expect(host.header.title.content).toBe('🖥 主机')
    // The folded service list names its failures in the title and stays folded.
    expect(host.elements[1].header.title.content).toBe('服务 cc-* / codex-* (2) · 失败 1')
    expect(host.elements[1].expanded).toBe(false)
    expect(section(card, 'console_usage').elements[0].content).toBe("<font color='grey'>暂无已配置账号</font>")
  })

  test('temp and wt sessions are rows of their project, never projects, even beside projects sharing its prefix', () => {
    const names = ['feishu-web*x', 'feishu*btw', 'feishu_v2', 'feishu[wt]*x', 'feishu-web', 'feishu', 'feishu[wt]', 'alpha']
    const card = p2pConsoleCard({ peers: names.map(name => ({ name, status: 'idle' as const })) }) as any
    expect(blocks(card)).toEqual([
      '🟢 **`alpha`**',
      // The project itself first, then its sessions by name, each on one row with the suffix of its group name.
      '🟢 **`feishu`**\n　· 🟢 `[wt]`\n　· 🟢 `[wt]*x`\n　· 🟢 `*btw`',
      '🟢 **`feishu_v2`**',
      '🟢 **`feishu-web`**\n　· 🟢 `*x`',
    ])
    expect(card.header.subtitle.content).toBe('4 个项目 · 8 个 Agent 运行中')
    expect(section(card, 'console_projects').header.title.content).toBe('🗂 活跃项目 (4) · 8 个 Agent')
  })

  test('the Agent total counts every session once plus the subagents it still runs', () => {
    const card = p2pConsoleCard({ peers: [
      { name: 'foo', status: 'working', workload: { subagents: 2, background: 5 } },
      { name: 'foo*x', status: 'idle', workload: { subagents: 1, background: null } },
      { name: 'foo*y', status: 'idle', workload: { subagents: 0, background: 0 } },
      { name: 'bar', status: 'awaiting_permission' },
    ] }) as any
    // Four sessions and three subagents; background processes are not Agents.
    expect(card.header.subtitle.content).toBe('2 个项目 · 7 个 Agent 运行中')
    expect(card.config.summary.content).toBe('Lodestar · 2 个项目 · 7 个 Agent 运行中 · 等审批 1 · 工作中 1')
    // Every counted subagent is shown on the row of the session running it.
    expect(blocks(card)[1]).toBe([
      '⚙️ **`foo`**', "<font color='grey'>🤖2·⏳5</font>",
      "　· 🟢 `*x` <font color='grey'>🤖1·⏳MISS</font>", '　· 🟢 `*y`',
    ].join('\n'))
  })

  test('a derived session writes its account and model only when they differ from the project\'s own session', () => {
    const own = { claudeAccountName: '默认', model: 'claude-opus-5-5', effort: 'max' }
    const card = p2pConsoleCard({ peers: [
      { name: 'foo', status: 'idle', uptimeMs: 7_200_000, ...own },
      { name: 'foo*a', status: 'working', uptimeMs: 60_000, workload: { subagents: 1, background: 1 }, ...own },
      { name: 'foo*b', status: 'idle', uptimeMs: 60_000, ...own, claudeAccountName: '备用' },
      { name: 'foo*c', status: 'idle', uptimeMs: 60_000, ...own, effort: 'high' },
      { name: 'foo*d', status: 'starting' },
    ] }) as any
    expect(blocks(card)[0]!.split('\n').slice(3)).toEqual([
      "　· ⚙️ `*a` <font color='grey'>🤖1·⏳1 · 已运行 1m</font>",
      "　· 🟢 `*b` <font color='grey'>已运行 1m · Claude·备用 · claude-opus-5-5/max</font>",
      "　· 🟢 `*c` <font color='grey'>已运行 1m · Claude·默认 · claude-opus-5-5/high</font>",
      // Unknown is not the same as shared: say so instead of letting it read like the project's.
      "　· 🚀 `*d` <font color='grey'>账号、模型 MISS</font>",
    ])
  })

  test('a project with only derived sessions is a plain heading, without claiming a status for the project itself', () => {
    const card = p2pConsoleCard({ peers: [
      { name: 'foo[wt]*x', status: 'working', accountLabel: 'GLM', model: 'glm-5.3', effort: 'high' },
      { name: 'foo*y', status: 'idle', accountLabel: 'GLM', model: 'glm-5.3', effort: 'high' },
    ] }) as any
    // Nothing above them carries the account and model, so each row writes its own.
    expect(blocks(card)).toEqual([[
      '📁 **`foo`**',
      "　· ⚙️ `[wt]*x` <font color='grey'>GLM · glm-5.3/high</font>",
      "　· 🟢 `*y` <font color='grey'>GLM · glm-5.3/high</font>",
    ].join('\n')])
    expect(card.header.subtitle.content).toBe('1 个项目 · 2 个 Agent 运行中')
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
    // 主机读不到服务列表时没有可折叠的列表，正文只留 MISS，原因折叠。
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
    expect(blocks(card)).toHaveLength(1)
    expect(blocks(card)[0]).toContain('`*x`')
    expect(interactions(card).callbacks).toEqual([
      { ...P2P_STATS_ACTION, chat_id: 'oc_panel' }, { ...P2P_REFRESH_ACTION, chat_id: 'oc_panel' },
    ])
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
    expect(card.header.subtitle.content).toBe('501 个项目 · 503 个 Agent 运行中')
    expect(ids(card).slice(-3)).toEqual(['console_tpm', 'console_host', undefined])
    expect(JSON.stringify(card)).toContain('部分项目已隐藏')
    expect(JSON.stringify(section(card, 'console_usage'))).toContain('已省略 1 项')
    expect(JSON.stringify(section(card, 'console_usage'))).toContain('DeepSeek')
    expect(JSON.stringify(section(card, 'console_host'))).toContain('已省略')
    expect(JSON.stringify(section(card, 'console_projects'))).toContain('已省略')
    expect(interactions(card).callbacks).toEqual([
      { ...P2P_STATS_ACTION, chat_id: 'oc_panel' }, { ...P2P_REFRESH_ACTION, chat_id: 'oc_panel' },
    ])
  })

  test('a project with too many sessions keeps itself and the rows that fit, and says how many are left out', () => {
    const total = 600
    const card = p2pConsoleCard({ sysinfo, accountUsages, peers: [
      { name: 'foo', status: 'working', model: 'glm-5.3' },
      ...Array.from({ length: total }, (_, i) => ({ name: `foo*t${String(i).padStart(3, '0')}`, status: 'idle' as const, model: 'glm-5.3', uptimeMs: 60_000 })),
      { name: 'zoo', status: 'idle' },
    ] }) as any
    expect(serializedCardBytes(card)).toBeLessThanOrEqual(CARD_JSON_SAFE_BYTES)
    expect(card.header.subtitle.content).toBe(`2 个项目 · ${total + 2} 个 Agent 运行中`)
    const text = blocks(card).join('\n')
    expect(text).toContain('⚙️ **`foo`**')
    expect(text).toContain('`*t000`')
    const shown = text.match(/^(?:\S+ \*\*|　· )/gm)!.length
    expect(shown).toBeGreaterThan(100)
    expect(text).toContain(`已省略 ${total + 2 - shown} 项`)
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
