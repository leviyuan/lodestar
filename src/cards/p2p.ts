/**
 * 单聊（1:1）只读面板：全局总览，以清晰为先。群里的 `hi` 只看本项目，全部项目、主机与全部账号额度都在这里。
 * 标题副标题写运行中的项目数与 Agent 总数（含子 Agent），标签写出等审批、工作中的会话数和挂掉的服务数；
 * 活跃项目按主项目归并：项目自己的会话多行（账号与当前模型同一行），名下的临时群、WT 群会话各占一行；
 * 账号额度每个账号一块、每个窗口一行。模板不判断可见性，只渲染调用方给的行，
 * 进程说明由调用方按本次读者可见的项目过滤。正文用辅助字号、间距收紧，整张卡更紧凑。
 * 结尾的「统计」另发本机用量报告，「刷新」只重读这张面板。两者都不操作任何项目。
 */
import type { AccountUsage } from '../account-usage'
import { mainSessionName } from '../session-name'
import type { SysInfo } from '../sysinfo'
import type { TpmSnapshot } from '../token-stats/tpm'
import { accountUsageBlock, accountUsageError, escapeInlineMarkdown } from './account-usage'
import { consoleHostElement, errorDetailsElement, failedServiceCount, fmtUptime, sessionStatusEmoji, type ConsolePeer } from './console'
import { CARD_JSON_SAFE_BYTES, ELEMENTS, serializedCardBytes } from './elements'
import { sessionWorkloadLabel } from './task-kind'
import { sessionTpmLabel, tpmElement } from './tpm'

/** 结尾两个按钮的回调值。kind 是协议：daemon 按它分流、admission 白名单里有它，改名须同步分发与测试。
 * 面板发出时另带 `chat_id`（发出面板的单聊），daemon 只在这个单聊里执行。 */
export const P2P_REFRESH_ACTION = { kind: 'p2p_panel_refresh' } as const
export const P2P_STATS_ACTION = { kind: 'p2p_token_stats' } as const

/** 一个 markdown 元素最多放这么多块（同 bl），避免项目或账号很多时单元素内容超限；卡片组件数也远低于 200。 */
const PROJECTS_PER_MARKDOWN = 20
const ACCOUNTS_PER_MARKDOWN = 10

export interface P2pConsoleOpts {
  /** 发起人可见的运行中会话。 */
  peers: ConsolePeer[]
  sysinfo?: SysInfo
  accountUsages?: AccountUsage[]
  /** 设备上最近七天有过用量的公开模型，和「统计」的可见范围一致。 */
  tpm?: TpmSnapshot | 'pending' | null
  updatingTpm?: boolean
  /** 部分项目读取失败等提示，不含 ID。 */
  notice?: string
  /** 两个按钮都绑定发出面板的单聊。 */
  chatId?: string
}

const grey = (text: string): string => `<font color='grey'>${text}</font>`

/** 面板正文用更小的辅助字号，整张卡更紧凑。 */
const md = (content: string): object => ({ tag: 'markdown', content, text_size: 'notation' })

/** 一块正文：首段（可以多行）和它下面各占一行的附属行。 */
interface TextBlock {
  readonly head: string
  readonly rows?: readonly string[]
}

/** 多个块合进一个 markdown，块之间空一行；超过上限再开下一个元素。
 * 预算不够时只省略完整的首段或附属行（首段放不下就连同附属行一起省略），超长的单个条目不能把后面的挤掉。 */
function blockElements(blocks: readonly TextBlock[], perElement: number, budget = Infinity): object[] {
  let omitted = 0
  const fits = (text: string): boolean => {
    const bytes = serializedCardBytes(md(text)) + 4
    if (bytes > budget) {
      omitted++
      return false
    }
    budget -= bytes
    return true
  }
  const texts: string[] = []
  for (const { head, rows = [] } of blocks) {
    if (fits(head)) texts.push([head, ...rows.filter(fits)].join('\n'))
    else omitted += rows.length
  }
  if (omitted) texts.push(grey(`超出卡片容量，已省略 ${omitted} 项`))
  const elements: object[] = []
  for (let index = 0; index < texts.length; index += perElement) {
    elements.push(md(texts.slice(index, index + perElement).join('\n\n')))
  }
  return elements
}

/** 一个项目：它自己的会话（没在运行或读者看不到时为空），以及名下 `名*…` 临时群、`名[…]` WT 群的会话。 */
interface ProjectGroup {
  readonly name: string
  main?: ConsolePeer
  readonly derived: ConsolePeer[]
}

const byZhName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name, 'zh-Hans-CN')

/** 会话按所属主项目归并，临时群、WT 群不单独算项目；同前缀的其他项目（`名_v2`、`名-web`）各算各的。
 * 项目之间、项目名下都按名称排序，每次顺序相同。 */
function projectGroups(peers: readonly ConsolePeer[]): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>()
  for (const peer of [...peers].sort(byZhName)) {
    const name = mainSessionName(peer.name)
    const group: ProjectGroup = groups.get(name) ?? { name, derived: [] }
    groups.set(name, group)
    if (peer.name === name && !group.main) group.main = peer
    else group.derived.push(peer)
  }
  return [...groups.values()].sort(byZhName)
}

/** 圆点只说明主线程的状态；后台进程和子 Agent 仍在跑时写出数量，读不到后台集合时写 MISS。其后接运行时长。 */
function activityText(peer: ConsolePeer): string {
  const uptime = peer.uptimeMs != null && peer.uptimeMs > 0 ? `已运行 ${fmtUptime(peer.uptimeMs)}` : ''
  return [sessionWorkloadLabel(peer.workload), uptime, sessionTpmLabel(peer.tpm)].filter(Boolean).join(' · ')
}

/** 实际账号和当前模型写在一起，一眼看到这个会话在用谁、跑哪个模型；两项都不知道时为空。 */
function identityText(peer: ConsolePeer): string {
  // 实际账号：GLM、中转站等来源写来源名（与启动卡同口径，优先），订阅写 `Claude·备注` / `Codex·备注`。
  const account = peer.accountLabel ? escapeInlineMarkdown(peer.accountLabel)
    : peer.claudeAccountName !== undefined ? `Claude·${escapeInlineMarkdown(peer.claudeAccountName)}`
    : peer.codexAccountName !== undefined ? `Codex·${escapeInlineMarkdown(peer.codexAccountName)}`
    : null
  const model = peer.model
    ? `${escapeInlineMarkdown(peer.model)}${peer.effort ? `/${escapeInlineMarkdown(peer.effort)}` : ''}`
    : null
  return [account, model].filter(Boolean).join(' · ')
}

/** 项目自己的会话占几行，一行只放一类信息：首行状态圆点打头（各行对齐，一眼扫完），只写项目名——
 * 空闲、工作中、等审批这些状态已经由圆点表达，不再重复文字；其下灰字一行写计数与运行时长，再一行写账号和模型。
 * 项目名再长也只在首行换行，不会把后面的计数与账号挤成回绕的长句。
 * 只有名下会话时首行仅作分组标题：项目自己的会话可能没在运行，也可能读者看不到，所以不写状态。 */
function projectHead({ name, main }: ProjectGroup): string {
  const title = `**\`${name}\`**`
  if (!main) return `📁 ${title}`
  const details = [activityText(main), identityText(main)].filter(Boolean).map(grey)
  return [`${sessionStatusEmoji(main.status)} ${title}`, ...details].join('\n')
}

/** 名下会话各占一行：状态圆点、群名后缀（`*备注`、`[分支]`）、计数与运行时长。
 * 账号、模型和项目自己的会话相同时不重复写，不同或无从比较时写全，读不到写 MISS。 */
function derivedRow(peer: ConsolePeer, { name, main }: ProjectGroup): string {
  const identity = identityText(peer)
  const shared = main !== undefined && identity === identityText(main)
  const details = [activityText(peer), shared ? '' : identity || '账号、模型 MISS'].filter(Boolean).join(' · ')
  return `　· ${sessionStatusEmoji(peer.status)} \`${peer.name.slice(name.length) || name}\`${details ? ` ${grey(details)}` : ''}`
}

function section(elementId: string, title: string, elements: object[]): object {
  return {
    tag: 'collapsible_panel', element_id: elementId, expanded: true,
    header: { title: { tag: 'plain_text', content: title }, background_color: 'blue-50' },
    border: { color: 'blue-100', corner_radius: '8px' }, padding: '6px', vertical_spacing: '4px',
    elements,
  }
}

function projectsSection(groups: ProjectGroup[], agents: number, budget?: number): object {
  const blocks = groups.map(group => ({ head: projectHead(group), rows: group.derived.map(peer => derivedRow(peer, group)) }))
  return section(ELEMENTS.consoleProjects, `🗂 活跃项目 (${groups.length})${agents ? ` · ${agents} 个 Agent` : ''}`,
    blocks.length ? blockElements(blocks, PROJECTS_PER_MARKDOWN, budget) : [md(grey('暂无运行中的项目'))])
}

function usageSection(rows: AccountUsage[] | undefined, budget?: number): object {
  const elements: object[] = rows === undefined ? [md('加载中…')]
    : rows.length ? blockElements(rows.map(row => ({ head: accountUsageBlock(row) })), ACCOUNTS_PER_MARKDOWN, budget)
    : [md(grey('暂无已配置账号'))]
  // 失败账号行内只留 MISS，原因收进默认折叠的错误详情，长错误不挤坏版面。
  const failures = (rows ?? []).flatMap(row => {
    const reason = accountUsageError(row.usage)
    return reason ? [`**${escapeInlineMarkdown(row.label)}**　${escapeInlineMarkdown(reason)}`] : []
  })
  if (failures.length) elements.push(budget === undefined
    ? errorDetailsElement(`额度读取失败 (${failures.length})`, failures)
    : md(grey(`超出卡片容量，已省略 ${failures.length} 条额度错误详情`)))
  return section(ELEMENTS.consoleUsage, '📊 账号额度', elements)
}

function textTag(content: string, color: string): object {
  return { tag: 'text_tag', text: { tag: 'plain_text', content }, color }
}

/** 统计和刷新等宽并排。操作结果留给独立进度卡或刷新 toast。 */
function footerElement(chatId?: string): object {
  const button = (content: string, action: { kind: string }) => ({
    tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
    elements: [{
      tag: 'button', text: { tag: 'plain_text', content }, type: 'default', width: 'fill',
      behaviors: [{ type: 'callback', value: { ...action, ...(chatId ? { chat_id: chatId } : {}) } }],
    }],
  })
  return {
    tag: 'column_set',
    columns: [
      button('统计', P2P_STATS_ACTION),
      button('刷新', P2P_REFRESH_ACTION),
    ],
  }
}

/** 其他读取较慢时先发本机读数或索引状态。可见性确认前，不能包含任何项目、进程或会话行。 */
export function p2pTpmPreviewCard(chatId: string, device: TpmSnapshot | null, updating: boolean, failed = false): object {
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: 'Lodestar · 本机 TPM' } },
    header: { title: { tag: 'plain_text', content: '🌟 Lodestar' }, template: 'blue' },
    body: { padding: '8px', vertical_spacing: '8px', elements: [
      tpmElement('本机', device ?? (updating ? 'pending' : null), updating),
      ...(failed ? [md(grey('其他信息读取失败'))] : device ? [md(grey('加载中…'))] : []),
      footerElement(chatId),
    ] },
  }
}

/** 单聊（1:1）只读面板。账号与当前模型写在各会话自己的行里。 */
export function p2pConsoleCard(opts: P2pConsoleOpts): object {
  const count = (status: ConsolePeer['status']) => opts.peers.filter(peer => peer.status === status).length
  const awaiting = count('awaiting_permission')
  const working = count('working')
  const failed = failedServiceCount(opts.sysinfo)
  const groups = projectGroups(opts.peers)
  // 每个会话自己算一个 Agent，再加上它正在跑的子 Agent（正文里的 🤖）。
  const agents = opts.peers.reduce((sum, peer) => sum + 1 + (peer.workload?.subagents ?? 0), 0)
  const subtitle = groups.length ? `${groups.length} 个项目 · ${agents} 个 Agent 运行中` : ''
  // 标题标签只写要留意的：等审批、工作中的会话数与挂掉的服务数（飞书最多显示 3 个）。
  const tags = [
    ...(awaiting ? [{ text: `等审批 ${awaiting}`, color: 'orange' }] : []),
    ...(working ? [{ text: `工作中 ${working}`, color: 'blue' }] : []),
    ...(failed ? [{ text: `服务失败 ${failed}`, color: 'red' }] : []),
  ]
  const summary = ['Lodestar', subtitle, ...tags.map(tag => tag.text)].filter(Boolean).join(' · ')
  const tpm = tpmElement('本机', opts.tpm ?? null, opts.updatingTpm)
  const card = (projects: object, usage: object, host: object) => ({
    schema: '2.0',
    config: { update_multi: true, summary: { content: summary } },
    header: {
      title: { tag: 'plain_text', content: '🌟 Lodestar' },
      ...(subtitle ? { subtitle: { tag: 'plain_text', content: subtitle } } : {}),
      ...(tags.length ? { text_tag_list: tags.map(tag => textTag(tag.text, tag.color)) } : {}),
      template: awaiting ? 'orange' : working ? 'blue' : 'green',
    },
    body: {
      padding: '8px',
      vertical_spacing: '8px',
      elements: [
        ...(opts.notice ? [md(opts.notice)] : []),
        projects,
        usage,
        tpm,
        host,
        footerElement(opts.chatId),
      ],
    },
  })
  let projects = projectsSection(groups, agents)
  let usage = usageSection(opts.accountUsages)
  let host = consoleHostElement(opts.sysinfo)
  const full = card(projects, usage, host)
  if (serializedCardBytes(full) <= CARD_JSON_SAFE_BYTES) return full

  // 普通消息、刷新应答与后续 patch 必须是同一张可写入的卡。先缩减错误详情和服务列表，
  // 仍放不下才缩减项目或账号。总数、可见性提示和绑定单聊的两个按钮始终保留。
  usage = usageSection(opts.accountUsages, Infinity)
  if (serializedCardBytes(card(projects, usage, host)) <= CARD_JSON_SAFE_BYTES) return card(projects, usage, host)
  if (serializedCardBytes(host) > 6_000) {
    host = section(ELEMENTS.consoleHost, '🖥 主机', [md(grey('超出卡片容量，已省略主机详情'))])
    if (serializedCardBytes(card(projects, usage, host)) <= CARD_JSON_SAFE_BYTES) return card(projects, usage, host)
  }
  // 给两个面板的外框和省略提示预留空间。项目少时可把余量用于账号，反之亦然。
  const free = CARD_JSON_SAFE_BYTES - serializedCardBytes(card({}, {}, host)) - 1_500
  const usageBudget = Math.max(Math.floor(free / 2), free - serializedCardBytes(projects))
  if (serializedCardBytes(usage) > usageBudget) usage = usageSection(opts.accountUsages, usageBudget)
  if (serializedCardBytes(card(projects, usage, host)) > CARD_JSON_SAFE_BYTES) {
    projects = projectsSection(groups, agents, free - serializedCardBytes(usage))
  }
  return card(projects, usage, host)
}
