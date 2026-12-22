/**
 * 单聊（1:1）只读面板：全局总览，以清晰为先。群里的 `hi` 只看本项目，全部项目、主机与全部账号额度都在这里。
 * 标题副标题写运行中的项目数，标签写出等审批、工作中的项目数和挂掉的服务数；活跃项目每个多行，
 * 账号与当前模型同一行，账号额度每个账号一块、每个窗口一行。模板不判断可见性，只渲染调用方给的行，
 * 也不区分读者：谁能拿到这张面板就看到同样的账号、模型、主机和额度。正文用辅助字号、间距收紧，整张卡更紧凑。
 * 唯一的按钮是结尾的「刷新」：只重读这张面板（`p2p_panel_refresh`），不碰任何项目；结果只用飞书 toast 提示，不写在卡上。
 */
import type { AccountUsage } from '../account-usage'
import { mainSessionName } from '../session-name'
import type { SysInfo } from '../sysinfo'
import { accountUsageBlock, accountUsageError, escapeInlineMarkdown } from './account-usage'
import { consoleHostElement, errorDetailsElement, failedServiceCount, fmtUptime, sessionStatusEmoji, type ConsolePeer } from './console'
import { CARD_JSON_SAFE_BYTES, ELEMENTS, serializedCardBytes } from './elements'
import { sessionWorkloadLabel } from './task-kind'

/** 单聊面板结尾的说明：单聊不做任何项目操作（旁边的刷新只重读这张面板）。 */
export const P2P_CONSOLE_HINT = '单聊只能查看；在项目群里发 hi / btw 使用。'
/** 结尾刷新按钮的回调值。kind 是协议：daemon 按它分流、admission 白名单里有它，改名须同步分发与测试。
 * 面板发出时另带 `chat_id`（发出面板的单聊），daemon 只在这个单聊里执行刷新。 */
export const P2P_REFRESH_ACTION = { kind: 'p2p_panel_refresh' } as const

/** 一个 markdown 元素最多放这么多块（同 bl），避免项目或账号很多时单元素内容超限；卡片组件数也远低于 200。 */
const PROJECTS_PER_MARKDOWN = 20
const ACCOUNTS_PER_MARKDOWN = 10

export interface P2pConsoleOpts {
  /** 发起人可见的运行中会话。 */
  peers: ConsolePeer[]
  sysinfo?: SysInfo
  accountUsages?: AccountUsage[]
  /** 部分项目读取失败等提示，不含 ID。 */
  notice?: string
  /** 面板要发往的单聊：刷新按钮绑定它，转发到别处的卡不能刷新。 */
  chatId?: string
}

const grey = (text: string): string => `<font color='grey'>${text}</font>`

/** 面板正文用更小的辅助字号，整张卡更紧凑。 */
const md = (content: string): object => ({ tag: 'markdown', content, text_size: 'notation' })

/** 多个块合进一个 markdown，块之间空一行；超过上限再开下一个元素。 */
function blockElements(blocks: string[], perElement: number, budget?: number): object[] {
  if (budget !== undefined && Number.isFinite(budget)) {
    // 只省略完整条目，超长的单个账号或模型不能把后面所有条目挤掉。
    const kept: string[] = []
    for (const block of blocks) {
      const bytes = serializedCardBytes(md(block)) + 4
      if (bytes > budget) continue
      budget -= bytes
      kept.push(block)
    }
    if (kept.length < blocks.length) kept.push(grey(`超出卡片容量，已省略 ${blocks.length - kept.length} 项`))
    blocks = kept
  }
  const elements: object[] = []
  for (let index = 0; index < blocks.length; index += perElement) {
    elements.push(md(blocks.slice(index, index + perElement).join('\n\n')))
  }
  return elements
}

/** 项目按所属主项目、再按名称排序：主群和它的 `名*` 临时群、`名[` wt 群总排在一起，
 * 不会被同前缀的其他项目（`名_v2`、`名-web`）隔开；每次顺序相同。 */
function byName(a: ConsolePeer, b: ConsolePeer): number {
  return mainSessionName(a.name).localeCompare(mainSessionName(b.name), 'zh-Hans-CN')
    || a.name.localeCompare(b.name, 'zh-Hans-CN')
}

/** 项目一块多行，一行只放一类信息：首行状态圆点打头（各行对齐，一眼扫完），只写项目名——
 * 空闲、工作中、等审批这些状态已经由圆点表达，不再重复文字；其下灰字一行写仍在运行的子 Agent
 * 与后台进程数、运行时长，再一行写实际账号和当前模型。项目名再长也只在首行换行，不会把后面的
 * 计数与账号挤成回绕的长句。 */
function projectBlock(peer: ConsolePeer): string {
  const head = `${sessionStatusEmoji(peer.status)} **\`${peer.name}\`**`
  // 圆点只说明主线程的状态；后台进程和子 Agent 仍在跑时写出数量，读不到后台集合时写 MISS。
  const workload = sessionWorkloadLabel(peer.workload)
  const uptime = peer.uptimeMs != null && peer.uptimeMs > 0 ? `已运行 ${fmtUptime(peer.uptimeMs)}` : ''
  const running = [workload, uptime].filter(Boolean).join(' · ')
  // 实际账号：GLM、中转站等来源写来源名（与启动卡同口径，优先），订阅写 `Claude·备注` / `Codex·备注`。
  const account = peer.accountLabel ? escapeInlineMarkdown(peer.accountLabel)
    : peer.claudeAccountName !== undefined ? `Claude·${escapeInlineMarkdown(peer.claudeAccountName)}`
    : peer.codexAccountName !== undefined ? `Codex·${escapeInlineMarkdown(peer.codexAccountName)}`
    : null
  // 当前模型与账号同一行：一眼看到这个项目在用谁、跑哪个模型。
  const model = peer.model
    ? `${escapeInlineMarkdown(peer.model)}${peer.effort ? `/${escapeInlineMarkdown(peer.effort)}` : ''}`
    : null
  const identity = [account, model].filter(Boolean).join(' · ') || null
  return [head, running ? grey(running) : null, identity ? grey(identity) : null]
    .filter((line): line is string => line !== null)
    .join('\n')
}

function section(elementId: string, title: string, elements: object[]): object {
  return {
    tag: 'collapsible_panel', element_id: elementId, expanded: true,
    header: { title: { tag: 'plain_text', content: title }, background_color: 'blue-50' },
    border: { color: 'blue-100', corner_radius: '8px' }, padding: '6px', vertical_spacing: '4px',
    elements,
  }
}

function projectsSection(peers: ConsolePeer[], budget?: number): object {
  const blocks = [...peers].sort(byName).map(peer => projectBlock(peer))
  return section(ELEMENTS.consoleProjects, `🗂 活跃项目 (${peers.length})`,
    blocks.length ? blockElements(blocks, PROJECTS_PER_MARKDOWN, budget) : [md(grey('暂无运行中的项目'))])
}

function usageSection(rows: AccountUsage[] | undefined, budget?: number): object {
  const elements: object[] = rows === undefined ? [md('加载中…')]
    : rows.length ? blockElements(rows.map(accountUsageBlock), ACCOUNTS_PER_MARKDOWN, budget)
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

/** 卡片结尾一行：左边是单聊说明，右边是刷新按钮，两边垂直居中，不另占一行。
 * 点了按点击人重读整张面板：原卡能更新就原地更新，不能就发一张新的（`p2p-panel.ts` 的 `refreshP2pPanel`）；
 * 结果用飞书 toast 提示，卡上不写。 */
function footerElement(chatId?: string): object {
  return {
    tag: 'column_set',
    columns: [
      { tag: 'column', width: 'weighted', weight: 3, vertical_align: 'center', elements: [md(P2P_CONSOLE_HINT)] },
      {
        tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
        elements: [{
          tag: 'button', text: { tag: 'plain_text', content: '刷新' }, type: 'default', width: 'fill',
          behaviors: [{ type: 'callback', value: { ...P2P_REFRESH_ACTION, ...(chatId ? { chat_id: chatId } : {}) } }],
        }],
      },
    ],
  }
}

/** 单聊（1:1）只读面板：没有会话名和全局当前模型，唯一的按钮是结尾的刷新；每个项目的账号行带它的当前模型。 */
export function p2pConsoleCard(opts: P2pConsoleOpts): object {
  const count = (status: ConsolePeer['status']) => opts.peers.filter(peer => peer.status === status).length
  const awaiting = count('awaiting_permission')
  const working = count('working')
  const failed = failedServiceCount(opts.sysinfo)
  const subtitle = opts.peers.length ? `${opts.peers.length} 个项目运行中` : ''
  // 标题标签只写要留意的：等审批、工作中的项目数与挂掉的服务数（飞书最多显示 3 个）。
  const tags = [
    ...(awaiting ? [{ text: `等审批 ${awaiting}`, color: 'orange' }] : []),
    ...(working ? [{ text: `工作中 ${working}`, color: 'blue' }] : []),
    ...(failed ? [{ text: `服务失败 ${failed}`, color: 'red' }] : []),
  ]
  const summary = ['Lodestar', subtitle, ...tags.map(tag => tag.text)].filter(Boolean).join(' · ')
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
        host,
        footerElement(opts.chatId),
      ],
    },
  })
  let projects = projectsSection(opts.peers)
  let usage = usageSection(opts.accountUsages)
  let host = consoleHostElement(opts.sysinfo)
  const full = card(projects, usage, host)
  if (serializedCardBytes(full) <= CARD_JSON_SAFE_BYTES) return full

  // 普通消息、刷新应答与后续 patch 必须是同一张可写入的卡。先缩减错误详情和服务列表，
  // 仍放不下才缩减项目或账号。总数、可见性提示和绑定单聊的刷新按钮始终保留。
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
    projects = projectsSection(opts.peers, free - serializedCardBytes(usage))
  }
  return card(projects, usage, host)
}
