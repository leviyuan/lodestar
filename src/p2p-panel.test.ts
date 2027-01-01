import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import {
  chatMemberChecks, preferredChatForSession, resetFeishuMock, sentCards, sentRawTexts,
  setChatMemberCheckError, setChatMembers, setChatOwners, setChatOwnersError, setUpdateCardHandler, updatedCards,
} from './feishu-test-mock'
import type { AccountUsage } from './account-usage'
import type { ChatOwner } from './feishu'
import { FeishuRequestError } from './feishu-retry'
import { readProcessDetails } from './process-details'
import { mainSessionName, sanitizeSessionName } from './session-name'
import type { SysInfo } from './sysinfo'
import type { PanelTpm } from './token-stats/tpm'

const feishu = await import('./feishu')
const {
  P2P_LOOKUP_FAILED_NOTE, P2P_MEMBERSHIP_CONCURRENCY, P2P_REFRESH_ANSWER_MS, P2P_REFRESH_DONE_TOAST, P2P_REFRESH_ELSEWHERE_TEXT,
  P2P_REFRESH_SLOW_TOAST, P2P_REFRESH_TIMEOUT_TEXT, P2P_REFRESH_UNVERIFIED_TEXT,
  anchoredOwnedGroups, buildP2pPanelCard, isDerivedSessionName, isP2pMessage, p2pRefreshRefusal, p2pRefreshResponse, p2pSessionVisible,
  refreshP2pPanel, replyP2pPanel,
} = await import('./p2p-panel')
const { ActionDeduper, PerKeyActor, createCardActionAdmission } = await import('./card-action-runtime')
const { drainDynamicWork, trackWork } = await import('./inflight-work')
type P2pPanelDeps = import('./p2p-panel').P2pPanelDeps
type P2pPanelSession = import('./p2p-panel').P2pPanelSession
type P2pRefreshReply = import('./p2p-panel').P2pRefreshReply

// Real open_id shape: ou_ + 32 lowercase hex characters.
const REQUESTER = `ou_${'1a2b3c4d'.repeat(4)}`
const SOMEONE_ELSE = `ou_${'9f8e7d6c'.repeat(4)}`

const sysinfo: SysInfo = {
  cpu: { cores: 4, load1: 1.5, load5: 1, load15: 0.5 },
  mem: { totalBytes: 8 * 1024 ** 3, availBytes: 4 * 1024 ** 3, usedBytes: 4 * 1024 ** 3, percent: 50 },
  swap: null,
  processes: { cpu: [], mem: [], errors: [] },
  disks: [],
  services: [],
  servicesError: null,
}
const usage: AccountUsage[] = [
  { id: 'glm', label: 'GLM Coding Plan', usage: { state: 'ok', kind: 'balance', balance: { remaining: 3, currency: 'CNY' }, windows: [] } },
]

/** A running session that records every property the panel touches beyond those it may read. */
function fakeSession(name: string, chatId: string, account?: string, unexpected: string[] = []): P2pPanelSession {
  const target: Record<string, unknown> = {
    sessionName: name,
    chatId,
    workDir: '/projects/' + name.split('*')[0],
    peerSnapshot: () => ({
      name, status: 'idle' as const, uptimeMs: 120_000,
      ...(account ? { codexAccountName: account } : {}),
    }),
    workload: async () => ({ background: 0, subagents: 0 }),
  }
  return new Proxy(target, {
    get(object, key) {
      if (typeof key === 'string' && !(key in object) && key !== 'then') unexpected.push(key)
      return object[key as string]
    },
  }) as unknown as P2pPanelSession
}

interface Harness {
  deps: P2pPanelDeps
  calls: string[]
  memberChecks: Array<[string, string]>
  cards: any[]
  /** Cards written over an existing message by a refresh: [message_id, card]. */
  updates: Array<[string, any]>
}

function harness(opts: {
  sessions: P2pPanelSession[]
  owners?: ChatOwner[] | Error
  /** Session name -> its persisted chat binding (`boundChatIdForSession`). */
  bindings?: Record<string, string>
  members?: Record<string, string[]>
  memberErrors?: Record<string, unknown>
  sendCard?: P2pPanelDeps['sendCard']
  /** Thrown by `updateCard` after the attempt is recorded (the clicked card cannot be updated). */
  updateError?: unknown
  deadlineMs?: number
  /** A lookup is recorded when it is issued, then waits here before answering (a stalled request). */
  ownersGate?: Promise<unknown>
  memberGate?: Promise<unknown>
  /** `chat_mode` of the chat a legacy refresh button was clicked in; an Error is thrown. */
  chatMode?: string | null | Error
}): Harness {
  const calls: string[] = []
  const memberChecks: Array<[string, string]> = []
  const cards: any[] = []
  const updates: Array<[string, any]> = []
  const deps: P2pPanelDeps = {
    runningSessions: () => { calls.push('runningSessions'); return opts.sessions },
    listChatOwners: async () => {
      calls.push('listChatOwners')
      await opts.ownersGate
      if (opts.owners instanceof Error) throw opts.owners
      return opts.owners ?? []
    },
    isChatMember: async (chatId, openId) => {
      calls.push('isChatMember')
      memberChecks.push([chatId, openId])
      await opts.memberGate
      const error = opts.memberErrors?.[chatId]
      if (error) throw error
      return (opts.members?.[chatId] ?? []).includes(openId)
    },
    boundChatIdForSession: name => { calls.push('boundChatIdForSession'); return opts.bindings?.[name] ?? null },
    readAllAccountUsage: async () => { calls.push('readAllAccountUsage'); return usage },
    readTpm: async running => {
      calls.push('readTpm')
      return {
        device: { asOf: Date.now(), total: [0, 0, 0, 0], partial: false, models: [] },
        sessions: new Map(running.map(session => [session, { rate: 0, partial: false }])),
      }
    },
    readSysInfo: async () => { calls.push('readSysInfo'); return sysinfo },
    readProcessDetails: async processes => processes,
    sendCard: opts.sendCard ?? (async (_chatId, card) => { calls.push('sendCard'); cards.push(card); return 'om_card' }),
    sendTextRaw: async (_chatId, text) => { calls.push(`sendTextRaw:${text}`); return 'om_text' },
    updateCard: async (messageId, card) => {
      calls.push('updateCard')
      updates.push([messageId, card])
      if (opts.updateError !== undefined) throw opts.updateError
    },
    chatMode: async chatId => {
      calls.push(`chatMode:${chatId}`)
      if (opts.chatMode instanceof Error) throw opts.chatMode
      return opts.chatMode === undefined ? 'p2p' : opts.chatMode
    },
    ...(opts.deadlineMs === undefined ? {} : { deadlineMs: opts.deadlineMs }),
  }
  return { deps, calls, memberChecks, cards, updates }
}

const EMPTY_PROJECTS = "<font color='grey'>暂无运行中的项目</font>"

/** Project blocks as displayed: sorted by name, blank-line separated, a project's temp and wt sessions on rows below it. */
function rows(card: any): string[] {
  const projects = card.body.elements.find((element: any) => element.element_id === 'console_projects')
  return projects.elements.flatMap((element: any) => element.content === EMPTY_PROJECTS ? [] : element.content.split('\n\n'))
}

/** Every listed session in display order: a project's own block, then the rows of its temp and wt sessions,
 * whose names are the project's plus the suffix shown. A 📁 heading is no session of its own. */
function names(card: any): string[] {
  return rows(card).flatMap(block => {
    const [head, ...lines] = block.split('\n')
    const project = head!.match(/`([^`]+)`/)![1]!
    const derived = lines.filter(line => line.startsWith('　· ')).map(line => project + line.match(/`([^`]+)`/)![1]!)
    return head!.startsWith('📁') ? derived : [project, ...derived]
  })
}

/** The panel lists sessions by their main project, then by name: the project first, its temp and wt sessions below. */
function byName(names: string[]): string[] {
  return [...names].sort((a, b) => mainSessionName(a).localeCompare(mainSessionName(b), 'zh-Hans-CN')
    || a.localeCompare(b, 'zh-Hans-CN'))
}

/** A project's own session: the status dot and the name first, then the running counts with the uptime, then the account. */
const row = (name: string, ...details: string[]) => [
  `🟢 **\`${name}\`**`,
  ...details.map(line => `<font color='grey'>${line}</font>`),
].join('\n')

function elementIds(card: any): unknown[] {
  return card.body.elements.map((element: any) => element.element_id)
}

/** How the SDK transport rethrows an HTTP 400 business rejection. */
function sdkRejection(code: number, msg: string): Error {
  return Object.assign(new Error(`code=${code} message=${msg} log_id=log-x`), {
    response: { status: 400, data: { code, msg } },
  })
}

describe('1:1 visibility rule', () => {
  test('an anchored owned group covers its own chat, its temp groups and its worktree groups only', () => {
    const groups = anchoredOwnedGroups([{ chatId: 'oc_foo', name: 'foo', ownerOpenId: REQUESTER }], REQUESTER,
      name => name === 'foo' ? 'oc_foo' : null)
    expect(groups).toEqual([{ chatId: 'oc_foo', sessionName: 'foo' }])
    const visible = (sessionName: string, chatId: string) => p2pSessionVisible({ sessionName, chatId }, groups, false)
    expect(visible('foo', 'oc_foo')).toBe(true)
    // Same name in another chat: not this group's session.
    expect(visible('foo', 'oc_other_foo')).toBe(false)
    expect(visible('foo*x', 'oc_foo_x')).toBe(true)
    expect(visible('foo[b]', 'oc_foo_b')).toBe(true)
    expect(visible('foo[b]*x', 'oc_foo_b_x')).toBe(true)
    expect(visible('foo-bar', 'oc_foo_bar')).toBe(false)
    expect(visible('foobar', 'oc_foobar')).toBe(false)
    expect(isDerivedSessionName('foo*x', '')).toBe(false)
  })

  test('a group only counts when its project name is bound to that very chat', () => {
    // Real group-name to project-name mapping: these all collide with existing projects.
    const long = 'p'.repeat(64)
    expect(sanitizeSessionName('foo bar')).toBe('foo_bar')
    expect(sanitizeSessionName('foo.bar')).toBe('foo_bar')
    expect(sanitizeSessionName('アイウ')).toBe('___')
    expect(sanitizeSessionName('テスト')).toBe('___')
    expect(sanitizeSessionName(`${long}-tail`)).toBe(long)
    const bindings: Record<string, string> = {
      foo: 'oc_real_foo', foo_bar: 'oc_real_foo_bar', ___: 'oc_real_kana', [long]: 'oc_real_long', my_proj: 'oc_my_proj',
    }
    const owners: ChatOwner[] = [
      { chatId: 'oc_my_dup', name: 'foo', ownerOpenId: REQUESTER },
      { chatId: 'oc_my_space', name: 'foo bar', ownerOpenId: REQUESTER },
      { chatId: 'oc_my_dot', name: 'foo.bar', ownerOpenId: REQUESTER },
      { chatId: 'oc_my_kana', name: 'アイウ', ownerOpenId: REQUESTER },
      { chatId: 'oc_my_long', name: `${long}-tail`, ownerOpenId: REQUESTER },
      { chatId: 'oc_unbound', name: 'nobody-bound-me', ownerOpenId: REQUESTER },
      { chatId: 'oc_real_foo', name: 'foo', ownerOpenId: SOMEONE_ELSE },
      { chatId: 'oc_bot', name: 'bot-owned', ownerOpenId: null },
      // A legitimately owned group whose name needs sanitising still anchors.
      { chatId: 'oc_my_proj', name: 'my proj', ownerOpenId: REQUESTER },
    ]
    expect(anchoredOwnedGroups(owners, REQUESTER, name => bindings[name] ?? null))
      .toEqual([{ chatId: 'oc_my_proj', sessionName: 'my_proj' }])
    expect(anchoredOwnedGroups(owners, '', name => bindings[name] ?? null)).toEqual([])
  })

  // daemon rebinds a project name to whichever same-name group spoke last, so a binding alone can
  // be taken by posting once in a self-made copy of the group.
  test('a same-name group owned by someone else stops owner anchoring for both owners', () => {
    const original = { chatId: 'oc_original', name: 'foo', ownerOpenId: SOMEONE_ELSE }
    const copy = { chatId: 'oc_copy', name: 'foo', ownerOpenId: REQUESTER }
    const derived = [{ sessionName: 'foo*0917-1234', chatId: 'oc_temp' }, { sessionName: 'foo[secret]', chatId: 'oc_wt' }]
    // The copy just took the binding by posting a message: its owner still sees nothing through it.
    const taken = anchoredOwnedGroups([original, copy], REQUESTER, () => 'oc_copy')
    expect(taken).toEqual([])
    expect(derived.filter(session => p2pSessionVisible(session, taken, false))).toEqual([])
    expect(anchoredOwnedGroups([original, copy], SOMEONE_ELSE, () => 'oc_original')).toEqual([])
    // Membership still decides, and a lone group (rename, disband then recreate) anchors as before.
    expect(p2pSessionVisible(derived[0]!, taken, true)).toBe(true)
    expect(anchoredOwnedGroups([original], SOMEONE_ELSE, () => 'oc_original')).toEqual([{ chatId: 'oc_original', sessionName: 'foo' }])
    // Recreating the group yourself while the old one still has the bot keeps your anchor.
    const mine = [{ ...original, ownerOpenId: REQUESTER }, copy]
    expect(anchoredOwnedGroups(mine, REQUESTER, () => 'oc_copy')).toEqual([{ chatId: 'oc_copy', sessionName: 'foo' }])
  })

  test('owning a temp group shows that group but not its parent project', () => {
    const groups = anchoredOwnedGroups([{ chatId: 'oc_foo_x', name: 'foo*x', ownerOpenId: REQUESTER }], REQUESTER,
      name => name === 'foo*x' ? 'oc_foo_x' : null)
    expect(p2pSessionVisible({ sessionName: 'foo*x', chatId: 'oc_foo_x' }, groups, false)).toBe(true)
    expect(p2pSessionVisible({ sessionName: 'foo', chatId: 'oc_foo' }, groups, false)).toBe(false)
    expect(p2pSessionVisible({ sessionName: 'foo*y', chatId: 'oc_foo_y' }, groups, false)).toBe(false)
  })

  test('membership alone is enough, and nothing else is', () => {
    expect(p2pSessionVisible({ sessionName: 'bar', chatId: 'oc_bar' }, [], true)).toBe(true)
    expect(p2pSessionVisible({ sessionName: 'bar', chatId: 'oc_bar' }, [], false)).toBe(false)
  })

  test('only 1:1 chat events are routed to the panel', () => {
    expect(isP2pMessage({ chat_type: 'p2p', chat_id: 'oc_p2p' })).toBe(true)
    expect(isP2pMessage({ chat_type: 'group' })).toBe(false)
    expect(isP2pMessage({ chat_id: 'oc_group' })).toBe(false)
    expect(isP2pMessage(null)).toBe(false)
    expect(isP2pMessage(undefined)).toBe(false)
  })

})

describe('1:1 panel builder', () => {
  test('process detail follows the reader on every build, even for a shared host snapshot', async () => {
    const h = harness({
      sessions: [fakeSession('web*tmp', 'oc_web'), fakeSession('game[wt]', 'oc_game'), fakeSession('hidden', 'oc_hidden')],
      members: { oc_web: [REQUESTER], oc_game: [SOMEONE_ELSE] },
      memberErrors: { oc_hidden: new Error('denied') },
    })
    const host = { ...sysinfo, processes: {
      cpu: [{ pid: 41235, name: 'node', value: 91 }, { pid: 41236, name: 'python', value: 30 }],
      mem: [{ pid: 41237, name: 'Godot', value: 2 * 1024 ** 3 }], errors: [],
    } }
    h.deps.readSysInfo = async () => host
    h.deps.readProcessDetails = (processes, projects) => readProcessDetails(processes, projects, {
      platform: 'darwin',
      command: async file => file === '/bin/ps' ? [
        '41235 01:00 node /projects/web/server.js --key SECRET',
        '41236 02:00 python /projects/hidden/internal.py',
        '41237 10:00 Godot --path /projects/game[wt] -e',
      ].join('\n') : '',
    })
    const web = JSON.stringify(await buildP2pPanelCard(REQUESTER, h.deps))
    expect(web).toContain('`node` 91% · `web · server.js`')
    expect(web).toContain('`Godot` 2.0G · `编辑器`')
    expect(web).not.toContain('game')
    await refreshP2pPanel('oc_p2p', 'om_old', SOMEONE_ELSE, h.deps)
    const game = JSON.stringify(h.updates[0][1])
    expect(game).toContain('`Godot` 2.0G · `game[wt] · 编辑器`')
    expect(game).toContain('`node` 91% · 已运行 1m')
    expect(game).not.toMatch(/server\.js|web/)
    for (const card of [web, game]) {
      expect(card).toContain(P2P_LOOKUP_FAILED_NOTE)
      expect(card).not.toMatch(/4123[567]|\/projects|hidden|internal\.py|SECRET|--key|--path/)
    }
    h.deps.readProcessDetails = async () => { throw new Error('SECRET') }
    const failed = JSON.stringify(await buildP2pPanelCard(REQUESTER, h.deps))
    expect(failed).toContain('`node` 91%')
    expect(failed).not.toMatch(/SECRET|server\.js/)
  })

  test('an owner sees the anchored project and its associated groups, with accounts, models, host and quota', async () => {
    const sessions = [
      fakeSession('foo', 'oc_foo', '工作订阅'),
      fakeSession('foo*x', 'oc_foo_x'),
      fakeSession('foo[b]', 'oc_foo_b'),
      fakeSession('foo[b]*x', 'oc_foo_b_x'),
      fakeSession('foo-bar', 'oc_foo_bar'),
      fakeSession('my_proj', 'oc_my_proj'),
      fakeSession('elsewhere', 'oc_elsewhere'),
      fakeSession('member-only', 'oc_member_only', '备用'),
    ]
    const h = harness({
      sessions,
      owners: [
        { chatId: 'oc_foo', name: 'foo', ownerOpenId: REQUESTER },
        { chatId: 'oc_my_proj', name: 'my proj', ownerOpenId: REQUESTER },
        { chatId: 'oc_foo_bar', name: 'foo-bar', ownerOpenId: SOMEONE_ELSE },
        { chatId: 'oc_bot', name: 'elsewhere', ownerOpenId: null },
      ],
      bindings: { foo: 'oc_foo', my_proj: 'oc_my_proj', 'foo-bar': 'oc_foo_bar' },
      members: { oc_member_only: [REQUESTER] },
    })
    const card = await buildP2pPanelCard(REQUESTER, h.deps) as any

    expect(names(card)).toEqual(byName(['foo', 'foo*x', 'foo[b]', 'foo[b]*x', 'my_proj', 'member-only']))
    // Its temp and wt sessions are rows of the project, so six sessions make three projects.
    expect(rows(card)).toHaveLength(3)
    expect(rows(card)[0]!.startsWith(`${row('foo', '已运行 2m · tps 0', 'Codex·工作订阅')}\n　· 🟢 \``)).toBe(true)
    expect(rows(card)[0]!.split('\n')).toHaveLength(6)
    expect(card.header.subtitle.content).toBe('3 个项目 · 6 个 Agent 运行中')
    expect(rows(card).find(block => block.includes('member-only'))).toContain('Codex·备用')
    // Membership is only asked for the sessions ownership did not already cover.
    expect(h.memberChecks).toEqual([
      ['oc_foo_bar', REQUESTER], ['oc_elsewhere', REQUESTER], ['oc_member_only', REQUESTER],
    ])
    expect(h.calls.filter(call => call === 'listChatOwners')).toHaveLength(1)
    expect(elementIds(card)).toEqual(['console_projects', 'console_usage', 'console_tpm', 'console_host', undefined])
    expect(JSON.stringify(card)).toContain('GLM Coding Plan')
    expect(JSON.stringify(card)).not.toContain(P2P_LOOKUP_FAILED_NOTE)
  })

  test('the live model rides on the same row as the account', async () => {
    const session = fakeSession('foo', 'oc_foo', '工作订阅')
    ;(session as any).peerSnapshot = () => ({
      name: 'foo', status: 'idle' as const, uptimeMs: 120_000,
      codexAccountName: '工作订阅', model: 'gpt-5.2-codex', effort: 'high',
    })
    const h = harness({ sessions: [session], members: { oc_foo: [REQUESTER] } })
    const card = await buildP2pPanelCard(REQUESTER, h.deps) as any
    expect(rows(card)).toEqual([row('foo', '已运行 2m · tps 0', 'Codex·工作订阅 · gpt-5.2-codex/high')])
  })

  test('owning a same-named or colliding group reveals nothing (name-spoof regression)', async () => {
    const running = [
      fakeSession('foo', 'oc_real_foo', 'acct-foo'),
      fakeSession('foo*fix', 'oc_real_foo_tmp'),
      fakeSession('foo[b]', 'oc_real_foo_wt'),
      fakeSession('foo_bar', 'oc_real_foo_dot_bar'),
      fakeSession('___', 'oc_real_kana'),
    ]
    const owners: ChatOwner[] = [
      { chatId: 'oc_my_dup', name: 'foo', ownerOpenId: REQUESTER },
      { chatId: 'oc_my_space', name: 'foo bar', ownerOpenId: REQUESTER },
      { chatId: 'oc_my_kana', name: 'ペン', ownerOpenId: SOMEONE_ELSE },
      { chatId: 'oc_my_kana2', name: 'ねこ犬', ownerOpenId: REQUESTER },
      { chatId: 'oc_my_kana3', name: 'アイウ', ownerOpenId: REQUESTER },
    ]
    // The projects stay bound to their real groups; with no binding at all nothing anchors either.
    const bindingSets: Array<Record<string, string>> = [{ foo: 'oc_real_foo', foo_bar: 'oc_real_foo_dot_bar', ___: 'oc_real_kana' }, {}]
    for (const bindings of bindingSets) {
      const h = harness({ sessions: running, owners, bindings })
      const card = await buildP2pPanelCard(REQUESTER, h.deps) as any
      expect(rows(card)).toEqual([])
      expect(JSON.stringify(card)).not.toContain(P2P_LOOKUP_FAILED_NOTE)
      expect(h.memberChecks.map(([chatId]) => chatId)).toEqual(running.map(session => session.chatId))
    }
  })

  test('a duplicate group of an owned project does not show the other chat\'s session', async () => {
    const h = harness({
      sessions: [fakeSession('foo', 'oc_foo'), fakeSession('foo', 'oc_other_foo'), fakeSession('foo*x', 'oc_foo_x')],
      owners: [{ chatId: 'oc_foo', name: 'foo', ownerOpenId: REQUESTER }],
      bindings: { foo: 'oc_foo' },
    })
    const card = await buildP2pPanelCard(REQUESTER, h.deps) as any
    expect(names(card)).toEqual(['foo', 'foo*x'])
    expect(h.memberChecks).toEqual([['oc_other_foo', REQUESTER]])
  })

  test('a failed membership lookup hides only that row and says so', async () => {
    const h = harness({
      sessions: [fakeSession('alpha', 'oc_alpha'), fakeSession('beta', 'oc_beta'), fakeSession('gamma', 'oc_gamma')],
      members: { oc_alpha: [REQUESTER], oc_beta: [REQUESTER], oc_gamma: [REQUESTER] },
      memberErrors: { oc_beta: sdkRejection(99991400, 'request trigger frequency limit chat oc_beta') },
    })
    const card = await buildP2pPanelCard(REQUESTER, h.deps) as any

    expect(names(card)).toEqual(['alpha', 'gamma'])
    expect(card.body.elements[0]).toEqual({ tag: 'markdown', text_size: 'notation', content: P2P_LOOKUP_FAILED_NOTE })
    // The note never carries the failing group's identity.
    expect(JSON.stringify(card)).not.toContain('oc_beta')
    expect(JSON.stringify(card)).not.toContain('beta')
  })

  test('a gone chat or a bot no longer in it counts as not a member, without the note', async () => {
    const sessions = [
      fakeSession('alpha', 'oc_alpha'), fakeSession('invalid', 'oc_invalid'),
      fakeSession('dissolved', 'oc_dissolved'), fakeSession('bot-left', 'oc_bot_left'),
    ]
    const gone = {
      oc_invalid: sdkRejection(232006, 'Your request specifies a chat_id which is invalid.'),
      oc_dissolved: new FeishuRequestError('feishu chatMembers.get failed code=232009', 400, 232009),
      oc_bot_left: sdkRejection(232011, 'Operator can NOT be out of the chat.'),
    }
    const quiet = harness({ sessions, members: { oc_alpha: [REQUESTER] }, memberErrors: gone })
    const card = await buildP2pPanelCard(REQUESTER, quiet.deps) as any
    expect(names(card)).toEqual(['alpha'])
    expect(JSON.stringify(card)).not.toContain(P2P_LOOKUP_FAILED_NOTE)

    // Any other rejection, e.g. another tenant's chat, still hides the row with the note.
    const noisy = harness({
      sessions: [...sessions, fakeSession('foreign', 'oc_foreign')],
      members: { oc_alpha: [REQUESTER] },
      memberErrors: { ...gone, oc_foreign: sdkRejection(232010, 'Operator and chat can NOT be in different tenants.') },
    })
    const noted = await buildP2pPanelCard(REQUESTER, noisy.deps) as any
    expect(names(noted)).toEqual(['alpha'])
    expect(noted.body.elements[0].content).toBe(P2P_LOOKUP_FAILED_NOTE)
  })

  test('a failed owner list still checks membership and adds the note', async () => {
    const h = harness({
      sessions: [fakeSession('foo', 'oc_foo'), fakeSession('foo*x', 'oc_foo_x')],
      owners: new Error('chat.list failed'),
      bindings: { foo: 'oc_foo' },
      members: { oc_foo: [REQUESTER] },
    })
    const card = await buildP2pPanelCard(REQUESTER, h.deps) as any

    expect(names(card)).toEqual(['foo'])
    expect(h.memberChecks.map(([chatId]) => chatId)).toEqual(['oc_foo', 'oc_foo_x'])
    expect(card.body.elements[0].content).toBe(P2P_LOOKUP_FAILED_NOTE)
  })

  test('an empty list renders without any lookup', async () => {
    const h = harness({ sessions: [] })
    const card = await buildP2pPanelCard(REQUESTER, h.deps) as any

    expect(rows(card)).toEqual([])
    expect(card.body.elements[0].header.title.content).toBe('🗂 活跃项目 (0)')
    expect(card.body.elements[0].elements[0].content).toBe(EMPTY_PROJECTS)
    expect(h.calls).not.toContain('listChatOwners')
    expect(h.calls).not.toContain('isChatMember')
  })

  test('an unknown sender sees no project and the note', async () => {
    const h = harness({ sessions: [fakeSession('foo', 'oc_foo')], members: { oc_foo: [''] } })
    const card = await buildP2pPanelCard('', h.deps) as any

    expect(rows(card)).toEqual([])
    expect(card.body.elements[0].content).toBe(P2P_LOOKUP_FAILED_NOTE)
    expect(h.calls).not.toContain('listChatOwners')
    expect(h.calls).not.toContain('isChatMember')
  })

  test('membership lookups run with bounded concurrency', async () => {
    let inFlight = 0
    let peak = 0
    const sessions = Array.from({ length: 10 }, (_, index) => fakeSession(`p${index}`, `oc_p${index}`))
    const h = harness({ sessions })
    h.deps.isChatMember = async () => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise(resolve => setTimeout(resolve, 1))
      inFlight--
      return true
    }
    const card = await buildP2pPanelCard(REQUESTER, h.deps) as any

    expect(names(card)).toEqual(sessions.map(session => session.sessionName))
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(P2P_MEMBERSHIP_CONCURRENCY)
  })

  test('host and quota failures show MISS and keep the quota failure reason', async () => {
    const h = harness({ sessions: [] })
    h.deps.readAllAccountUsage = async () => { throw new Error('usage cache unavailable') }
    h.deps.readSysInfo = async () => { throw new Error('ps failed') }
    const card = await buildP2pPanelCard(REQUESTER, h.deps) as any
    const body = JSON.stringify(card)
    expect(body).toContain('**负载**　MISS')
    expect(body).toContain('usage cache unavailable')
  })

  test('session tps omits the window label across grouping, membership changes and refresh', async () => {
    const hidden = fakeSession('z', 'oc_hidden')
    const temp = fakeSession('app*feature', 'oc_child', 'common')
    const main = fakeSession('app', 'oc_app', 'common')
    const wt = fakeSession('app[wt]', 'oc_wt', 'common')
    const members = { oc_child: [REQUESTER], oc_app: [REQUESTER], oc_wt: [REQUESTER], oc_hidden: [SOMEONE_ELSE] }
    const h = harness({ sessions: [temp, hidden, wt, main], members })
    let refreshed = false
    h.deps.readTpm = async () => ({
      device: { asOf: Date.now(), total: [12500, 3100, 610, 211], models: [], partial: false },
      sessions: new Map([
        [main, { rate: 9300, partial: false }], [temp, { rate: 0, partial: false }],
        [wt, { rate: refreshed ? 24 : 0.01, partial: true }], [hidden, { rate: 749, partial: false }],
      ]),
    })
    await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
    const first = h.cards[0]
    const block = rows(first)[0]
    expect(block).toBe([
      row('app', '已运行 2m · tps 9.3K', 'Codex·common'),
      "　· 🟢 `[wt]` <font color='grey'>已运行 2m · tps ＜0.1（部分）</font>",
      "　· 🟢 `*feature` <font color='grey'>已运行 2m · tps 0</font>",
    ].join('\n'))
    expect(JSON.stringify(first)).not.toContain('749')
    expect(elementIds(first)).toEqual(['console_projects', 'console_usage', 'console_tpm', 'console_host', undefined])
    expect(JSON.stringify(first)).toContain('本机 tps 10m/1h/1d')
    expect(JSON.stringify(first)).toContain('**总计**　12.5K / 3.1K / 610')
    refreshed = true
    members.oc_app.length = 0
    await refreshP2pPanel('oc_p2p', 'om_panel', REQUESTER, h.deps)
    const updated = h.updates[0]![1]
    expect(rows(updated)[0].split('\n')[0]).toBe('📁 **`app`**')
    expect(rows(updated)[0]).toContain('tps 24（部分）')
    expect(rows(updated)[0]).not.toMatch(/9\.3K|749|3\.1K|10m|1小时|1天|7天/)
    expect(rows(updated)[0].match(/tps/g)).toHaveLength(2)
    expect(JSON.stringify(updated)).toContain('**总计**　12.5K / 3.1K / 610')
    h.deps.readTpm = async () => null
    const missed = await buildP2pPanelCard(REQUESTER, h.deps)
    expect(rows(missed)[0].match(/tps MISS/g)).toHaveLength(2)
    expect(rows(missed)[0]).not.toContain('10m')
  })

  test('a refresh re-reads device tps even without visible projects and isolates failed or stalled reads', async () => {
    const h = harness({ sessions: [], deadlineMs: 200 })
    const tpmText = (card: any) => card.body.elements.find((e: any) => e.element_id === 'console_tpm').elements[0].content
    await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
    expect(tpmText(h.cards[0])).toBe('**总计**　0 / 0 / 0')
    h.deps.readTpm = async () => ({
      device: {
        asOf: Date.now(), partial: false, total: [40, 20, 10, 1],
        models: [{ model: 'gpt-5.4', rates: [40, 20, 10, 1] }],
      },
      sessions: new Map(),
    })
    await refreshP2pPanel('oc_p2p', 'om_panel', REQUESTER, h.deps)
    expect(tpmText(h.updates[0][1])).toBe('**总计**　40 / 20 / 10\n　· `gpt-5.4` 40 / 20 / 10')
    for (const [read, expected] of [
      [async () => { throw new Error('private-path') }, 'MISS'],
      [() => new Promise<never>(() => {}), '索引中'],
    ] as const) {
      h.deps.readTpm = read
      const outcome = await refreshP2pPanel('oc_p2p', 'om_panel', REQUESTER, h.deps)
      expect(outcome).toBe('updated')
      const card = h.updates.at(-1)![1]
      expect(tpmText(card)).toContain(expected)
      expect(tpmText(card)).not.toContain('0 / 0 / 0')
      expect(JSON.stringify(card)).not.toContain('private-path')
      expect(JSON.stringify(card)).toContain('GLM Coding Plan')
    }
  })
})

describe('slow 1:1 tps', () => {
  function stall(h: Harness) {
    let resolve!: (t: PanelTpm | null) => void, reject!: (e: Error) => void
    const job = new Promise<PanelTpm | null>((ok, fail) => { resolve = ok; reject = fail })
    let reads = 0
    h.deps.readTpm = () => { reads++; return job }
    return { resolve, reject, reads: () => reads }
  }
  const device = { asOf: 1_800_000_000_000, total: [42, 21, 7, 1] as [number, number, number, number], partial: true, models: [] }
  const flush = () => new Promise(resolve => setTimeout(resolve, 15))

  test('cached numbers go on the first card and the refresh ACK immediately, without waiting on a blocked rescan', async () => {
    const allowed = fakeSession('current', 'oc_a'), hidden = fakeSession('hidden', 'oc_b')
    const h = harness({ sessions: [allowed, hidden], members: { oc_a: [REQUESTER] } })
    const s = stall(h)
    const prior = { ...device, asOf: Date.now() - 30_000, partial: false }
    h.deps.readTpm.cached = () => ({ device: prior, sessions: new Map([
      [allowed, { rate: 33, partial: false }], [hidden, { rate: 987, partial: false }],
    ]) })
    const start = performance.now()
    await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
    const replies: P2pRefreshReply[] = []
    await refreshP2pPanel('oc_p2p', 'om_card', REQUESTER, h.deps, async r => { replies.push(r); return true })
    expect(performance.now() - start).toBeLessThan(500)
    expect(JSON.stringify(p2pRefreshResponse(replies[0]))).toContain('tps 正在更新')
    for (const card of [h.cards[0], h.updates[0][1]]) {
      expect(rows(card)[0]).toContain('tps 33（上次）')
      expect(JSON.stringify(card)).toContain('上次统计')
      expect(JSON.stringify(card)).toContain('42 / 21 / 7')
      expect(JSON.stringify(card)).not.toMatch(/hidden|987|tps 统计中/)
    }
    s.resolve({ device: { ...device, total: [71, 35, 12, 3] }, sessions: new Map([[allowed, { rate: 48, partial: false }]]) })
    await flush()
    expect(h.updates).toHaveLength(2)
    expect(JSON.stringify(h.updates[1][1])).toContain('71 / 35 / 12')
    expect(JSON.stringify(h.updates[1][1])).not.toMatch(/上次统计|正在更新|（上次）/)
    expect(rows(h.updates[1][1])[0]).toContain('tps 48')
  })

  test('an exact fresh snapshot does not launch a worker, and changed scopes only reuse the device total', async () => {
    const session = fakeSession('project', 'oc_a')
    const h = harness({ sessions: [session], members: { oc_a: [REQUESTER] } })
    const s = stall(h)
    const recent = { ...device, asOf: Date.now(), partial: false }
    h.deps.readTpm.cached = () => ({ device: recent, sessions: new Map([[session, { rate: 19, partial: false }]]) })
    await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
    expect(s.reads()).toBe(0)
    expect(rows(h.cards[0])[0]).toContain('tps 19')
    h.deps.readTpm.cached = () => ({ device: recent, sessions: new Map() })
    await refreshP2pPanel('oc_p2p', 'om_card', REQUESTER, h.deps)
    expect(s.reads()).toBe(1)
    expect(rows(h.updates[0][1])[0]).toContain('tps 统计中')
    expect(JSON.stringify(h.updates[0][1])).toContain('42 / 21 / 7')
    s.resolve(null)
    await flush()
    expect(JSON.stringify(h.updates.at(-1))).toContain('未能读取用量')
  })

  test('a manual refresh always checks for new usage even when the last panel is less than a second old', async () => {
    const h = harness({ sessions: [] })
    const s = stall(h)
    h.deps.readTpm.cached = () => ({ device: { ...device, partial: false, asOf: Date.now() }, sessions: new Map() })
    await refreshP2pPanel('oc_p2p', 'om_card', REQUESTER, h.deps)
    expect(s.reads()).toBe(1)
    expect(JSON.stringify(h.updates[0][1])).toContain('上次统计')
    s.resolve({ device: { ...device, total: [93, 34, 25, 6] }, sessions: new Map() })
    await flush()
    expect(JSON.stringify(h.updates[1][1])).toContain('93 / 34 / 25')
    expect(JSON.stringify(h.updates[1][1])).not.toContain('上次统计')
  })

  test('a cached total is sent within two seconds even while membership is blocked, without leaking projects', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const session = fakeSession('private-project', 'oc_a')
    const h = harness({ sessions: [session], members: { oc_a: [REQUESTER] }, ownersGate: gate })
    h.deps.readTpm.cached = () => ({ device: { ...device, partial: false, asOf: Date.now() },
      sessions: new Map([[session, { rate: 75, partial: false }]]) })
    const started = performance.now()
    await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
    expect(performance.now() - started).toBeLessThan(2_000)
    const preview = JSON.stringify(h.cards[0])
    expect(preview).toContain('42 / 21 / 7')
    expect(preview).not.toMatch(/private-project|tps 75|暂无运行中的项目/)
    expect(refreshValues(h.cards[0])).toEqual([{ kind: 'p2p_panel_refresh', chat_id: 'oc_p2p' }])
    expect(h.updates).toHaveLength(0)
    release()
    await flush()
    expect(h.updates).toHaveLength(1)
    expect(h.updates[0][0]).toBe('om_card')
    expect(rows(h.updates[0][1])[0]).toContain('tps 75')
    expect(h.calls.filter(x => x === 'listChatOwners')).toHaveLength(1)
    expect(h.calls).not.toContain('readTpm')
  })

  test('first indexing has a short pending label even when membership is also slow', async () => {
    let release!: () => void
    const ownersGate = new Promise<void>(resolve => { release = resolve })
    const session = fakeSession('private-project', 'oc_a')
    const h = harness({ sessions: [session], members: { oc_a: [REQUESTER] }, ownersGate, deadlineMs: 3_000 })
    const s = stall(h)
    try {
      const start = performance.now()
      await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
      expect(performance.now() - start).toBeLessThan(2_000)
      expect(h.cards).toHaveLength(1)
      const preview = JSON.stringify(h.cards[0])
      expect(preview).toContain('索引中')
      expect(preview).not.toMatch(/private-project|自动更新|正在读取|加载中|MISS/)
      expect(refreshValues(h.cards[0])).toEqual([{ kind: 'p2p_panel_refresh', chat_id: 'oc_p2p' }])
    } finally {
      s.resolve({ device, sessions: new Map([[session, { rate: 75, partial: false }]]) })
      release()
    }
    await flush()
    expect(s.reads()).toBe(1)
    expect(h.updates).toHaveLength(1)
    expect(JSON.stringify(h.updates[0][1])).not.toContain('索引中')
    expect(rows(h.updates[0][1])[0]).toContain('tps 75')
  })

  test('a slow worker fills in the sent card once, rechecking the reader and matching sessions by object', async () => {
    const a = fakeSession('allowed', 'oc_a'), b = fakeSession('revoked', 'oc_b')
    const members = { oc_a: [REQUESTER], oc_b: [REQUESTER] }
    const h = harness({ sessions: [a, b], members, deadlineMs: 80 })
    const s = stall(h)
    await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
    expect(h.cards).toHaveLength(1)
    const tpm = h.cards[0].body.elements.find((element: any) => element.element_id === 'console_tpm')
    expect(tpm.elements.map((element: any) => element.content)).toEqual(["<font color='grey'>索引中</font>"])
    expect(rows(h.cards[0])[0]).toContain('tps 统计中')
    expect(h.updates).toHaveLength(0)
    members.oc_b.length = 0
    s.resolve({ device, sessions: new Map([[b, { rate: 734, partial: false }], [a, { rate: 23, partial: false }]]) })
    await flush()
    expect(s.reads()).toBe(1)
    expect(h.cards).toHaveLength(1)
    expect(h.updates).toHaveLength(1)
    const [target, card] = h.updates[0]
    expect(target).toBe('om_card')
    expect(JSON.stringify(card)).toContain('42 / 21 / 7')
    expect(rows(card)).toHaveLength(1)
    expect(rows(card)[0]).toContain('tps 23')
    expect(JSON.stringify(card)).not.toMatch(/revoked|734|索引中|统计中/)
    expect(refreshValues(card)).toEqual([{ kind: 'p2p_panel_refresh', chat_id: 'oc_p2p' }])
  })

  test('a newer successful refresh supersedes a slow reading, even if its worker resolves much later', async () => {
    const h = harness({ sessions: [], deadlineMs: 80 })
    const normal = h.deps.readTpm
    const s = stall(h)
    await refreshP2pPanel('oc_p2p', 'om_old', REQUESTER, h.deps)
    expect(JSON.stringify(h.updates[0][1])).toContain('索引中')
    h.deps.readTpm = normal
    await refreshP2pPanel('oc_p2p', 'om_old', REQUESTER, h.deps)
    s.resolve({ device, sessions: new Map() })
    await flush()
    expect(h.updates).toHaveLength(2)
    expect(JSON.stringify(h.updates.at(-1))).toContain('0 / 0 / 0')
  })

  test('an in-flight automatic update cannot overwrite a later explicit refresh', async () => {
    const h = harness({ sessions: [], deadlineMs: 80 })
    const normal = h.deps.readTpm, patch = h.deps.updateCard
    const s = stall(h)
    let start!: () => void, release!: () => void
    const writing = new Promise<void>(resolve => { start = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    h.deps.updateCard = async (id, card) => {
      if (JSON.stringify(card).includes('42 / 21 / 7')) { start(); await gate }
      await patch(id, card)
    }
    await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
    s.resolve({ device, sessions: new Map() })
    await writing
    h.deps.readTpm = normal
    const refresh = refreshP2pPanel('oc_p2p', 'om_card', REQUESTER, h.deps)
    await flush()
    expect(h.updates).toHaveLength(0)
    release()
    await refresh
    expect(h.updates).toHaveLength(2)
    expect(JSON.stringify(h.updates[1])).toContain('0 / 0 / 0')
  })

  test('only the delivered replacement receives a late result; worker failure ends the placeholder with MISS', async () => {
    const h = harness({ sessions: [], deadlineMs: 80, updateError: new Error('old card') })
    const s = stall(h)
    expect(await refreshP2pPanel('oc_p2p', 'om_old', REQUESTER, h.deps)).toBe('sent')
    h.deps.updateCard = async (id, card) => { h.updates.push([id, card]) }
    s.reject(new Error('private text'))
    await flush()
    expect(h.updates.map(([id]) => id)).toEqual(['om_old', 'om_card'])
    expect(JSON.stringify(h.updates[1])).toContain('未能读取用量')
    expect(JSON.stringify(h.updates[1])).not.toMatch(/自动更新|private text/)
    expect(s.reads()).toBe(1)
  })

  test('there is no follow-up when the whole panel expired or the first message failed', async () => {
    for (const sendFailed of [true, false]) {
      const h = harness({ sessions: [fakeSession('a', 'oc_a')], deadlineMs: 80,
        ...(sendFailed ? { sendCard: async () => null } : { ownersGate: new Promise<never>(() => {}) }) })
      const s = stall(h)
      await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
      s.resolve({ device, sessions: new Map() })
      await flush()
      expect(h.updates).toHaveLength(0)
      expect(s.reads()).toBe(1)
    }
  })

  test('if a late permission recheck stalls or the patch fails, keep the original card and disclose no new data', async () => {
    for (const blocked of [true, false]) {
      const h = harness({ sessions: [fakeSession('visible', 'oc_a')], members: { oc_a: [REQUESTER] },
        deadlineMs: 80, updateError: new Error('private upstream failure') })
      const s = stall(h)
      await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
      if (blocked) h.deps.listChatOwners = () => new Promise<never>(() => {})
      const text = new Promise<string>(resolve => {
        h.deps.sendTextRaw = async (_, msg) => { resolve(msg); return 'sent' }
      })
      s.resolve({ device, sessions: new Map() })
      expect(await text).toBe('⚠️ tps 自动更新失败，请重新打开单聊面板')
      expect(h.updates).toHaveLength(blocked ? 0 : 1)
      expect(h.cards).toHaveLength(1)
      expect(s.reads()).toBe(1)
    }
  })
})

describe('1:1 reply', () => {
  test('replies with exactly one card and touches nothing but reads', async () => {
    const unexpected: string[] = []
    const h = harness({
      sessions: [fakeSession('foo', 'oc_foo', undefined, unexpected)],
      owners: [{ chatId: 'oc_foo', name: 'foo', ownerOpenId: REQUESTER }],
      bindings: { foo: 'oc_foo' },
    })
    await replyP2pPanel('oc_p2p', REQUESTER, h.deps)

    // Reading the host takes a moment, so it runs beside the lookups instead of after them.
    expect(h.calls).toEqual(['readSysInfo', 'runningSessions', 'readTpm', 'listChatOwners', 'boundChatIdForSession', 'readAllAccountUsage', 'sendCard'])
    // The session objects are only read: no start, stop, command or binding call reaches them.
    expect(unexpected).toEqual([])
  })

  test('a stalled lookup is cut off at the deadline with a fail-closed reply and no further reads', async () => {
    for (const stall of ['owners', 'membership'] as const) {
      {
        let release!: () => void
        const gate = new Promise<void>(resolve => { release = resolve })
        const h = harness({
          sessions: [fakeSession('foo', 'oc_foo', '工作订阅'), fakeSession('bar', 'oc_bar'), fakeSession('baz', 'oc_baz')],
          owners: [{ chatId: 'oc_foo', name: 'foo', ownerOpenId: REQUESTER }],
          bindings: { foo: 'oc_foo' },
          members: { oc_bar: [REQUESTER], oc_baz: [REQUESTER] },
          deadlineMs: 20,
          ...(stall === 'owners' ? { ownersGate: gate } : { memberGate: gate }),
        })

        const started = Date.now()
        await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
        expect(Date.now() - started).toBeLessThan(5_000)
        expect(h.cards).toHaveLength(1)
        const card = h.cards[0]
        expect(rows(card)).toEqual([])
        expect(card.body.elements[0].content).toBe(`${P2P_LOOKUP_FAILED_NOTE}：读取超时`)
        expect(elementIds(card)).toEqual([undefined, 'console_projects', 'console_usage', 'console_tpm', 'console_host', undefined])
        expect(JSON.stringify(card)).not.toContain('工作订阅')
        // Nothing updates this reply later: the quota section names the timeout instead of staying on 加载中…,
        // and the host section shows MISS.
        const section = (id: string) => card.body.elements.find((element: any) => element.element_id === id)
        const usageSection = section('console_usage')
        expect(JSON.stringify(usageSection)).not.toContain('加载中')
        expect(usageSection.elements[0].content).toBe("**额度**　<font color='red'>MISS</font>")
        expect(usageSection.elements[1].header.title.content).toBe('⚠️ 额度读取失败 (1)')
        expect(usageSection.elements[1].elements[0].content).toBe('**额度**　读取超时')
        expect(section('console_host').elements[0].content.split('\n'))
          .toEqual(['**负载**　MISS', '**内存**　MISS', '**虚拟内存**　MISS', '**换页**　MISS', '**硬盘**　MISS', '**服务** cc-* / codex-*　MISS'])

        // Once the stalled request answers, the abandoned build issues nothing more:
        // no further owner or membership lookup, no quota read, no second message.
        const issuedAtReply = [...h.calls]
        release()
        await new Promise(resolve => setTimeout(resolve, 20))
        expect(h.calls).toEqual(issuedAtReply)
        expect(h.cards).toHaveLength(1)
      }
    }
  })

  test('after a stall the next message shares the lookup cap with the abandoned build', async () => {
    let inFlight = 0
    let peak = 0
    // 0: first message pending, 1: first replied, 2: second replied.
    let phase = 0
    const issued: Array<{ chatId: string; phase: number }> = []
    const groups = (prefix: string) => Array.from({ length: 24 }, (_, index) => fakeSession(`${prefix}${index}`, `oc_${prefix}${index}`))
    const first = groups('p')
    const second = groups('q')
    // Both messages use the daemon's single dependency set, as in production.
    const h = harness({ sessions: [], deadlineMs: 30 })
    let message = 0
    h.deps.runningSessions = () => (message++ === 0 ? first : second)
    h.deps.isChatMember = async chatId => {
      issued.push({ chatId, phase })
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise(resolve => setTimeout(resolve, 40))
      inFlight--
      return false
    }

    await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
    phase = 1
    await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
    phase = 2
    // Let every request that was already in flight finish.
    await new Promise(resolve => setTimeout(resolve, 200))

    expect(issued.filter(call => call.chatId.startsWith('oc_p') && call.phase > 0)).toEqual([])
    expect(issued.filter(call => call.phase > 1)).toEqual([])
    expect(issued.filter(call => call.chatId.startsWith('oc_p')).length).toBeLessThanOrEqual(P2P_MEMBERSHIP_CONCURRENCY)
    expect(peak).toBeLessThanOrEqual(P2P_MEMBERSHIP_CONCURRENCY)
    expect(h.cards).toHaveLength(2)
    for (const card of h.cards) expect(rows(card)).toEqual([])
  })

  test('a card send failure falls back to text with the diagnostics but no member ids', async () => {
    const hidden = `ou_${'0a1b2c3d'.repeat(4)}`
    const h = harness({
      sessions: [],
      sendCard: async (_chatId, _card, onFailure) => {
        onFailure?.({ code: 230013, msg: `bot is invisible to user ids: [${hidden}]`, error: { log_id: 'log-p2p' } })
        return null
      },
    })
    await replyP2pPanel('oc_p2p', REQUESTER, h.deps)

    const text = h.calls.find(call => call.startsWith('sendTextRaw:'))!
    expect(text).toContain('❌ 面板发送失败')
    expect(text).toContain('code=230013')
    expect(text).toContain('log_id=log-p2p')
    expect(text).not.toContain(hidden)
  })

  test('a build failure tells the requester why, with member ids redacted', async () => {
    // Redaction recognises the real open_id shape: ou_ + 32 lowercase hex characters.
    const leaked = `ou_${'5e6f7a8b'.repeat(4)}`
    const broken = fakeSession('foo', 'oc_foo')
    ;(broken as any).peerSnapshot = () => { throw new Error(`snapshot broke for ${leaked}`) }
    const h = harness({ sessions: [broken], members: { oc_foo: [REQUESTER] } })
    await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
    expect(h.calls.filter(call => call.startsWith('sendTextRaw:')))
      .toEqual(['sendTextRaw:❌ 面板生成失败：snapshot broke for …'])
    expect(h.calls).not.toContain('sendCard')
  })
})

/** The refresh callback value carried by a panel card. */
function refreshValues(card: any): unknown[] {
  const values: unknown[] = []
  JSON.stringify(card, (_key, node) => {
    if (node && typeof node === 'object' && node.type === 'callback' && node.value?.kind === 'p2p_panel_refresh') values.push(node.value)
    return node
  })
  return values
}

/** The refresh result is a toast: a panel never says it, or consecutive refreshes would look the same. */
function saysRefreshed(card: any): boolean {
  return JSON.stringify(card).includes('刷新完成')
}

/** The daemon's wiring of a refresh click over the real admission: the ACK waits up to `answerMs` for the panel. */
function refreshClicks(h: Harness, answerMs = P2P_REFRESH_ANSWER_MS) {
  const actor = new PerKeyActor()
  const work = new Set<Promise<unknown>>()
  const admission = createCardActionAdmission<string, object>({
    actor,
    deduper: new ActionDeduper(),
    scope: data => String(data.context.open_chat_id),
    execute: (data, answer) => refreshP2pPanel(data.context.open_chat_id, data.context.open_message_id, data.operator.open_id, h.deps,
      reply => answer(p2pRefreshResponse(reply))),
    present: async () => {},
    presentExecutionFailure: async () => {},
    presentPresentationFailure: async () => {},
    businessSucceeded: (_data, outcome) => outcome !== 'failed',
    completion: () => null,
    track: promise => { trackWork(work, promise) },
    answerWithinMs: () => answerMs,
    responses: {
      accepted: () => ({ toast: { type: 'info', content: P2P_REFRESH_SLOW_TOAST } }),
      inflight: () => ({ toast: { type: 'info', content: '相同操作正在处理…' } }),
      completed: () => ({ toast: { type: 'info', content: 'completed' } }),
      closed: () => ({ toast: { type: 'error', content: 'closed' } }),
      invalid: (_data, message) => ({ toast: { type: 'error', content: message } }),
    },
  })
  return {
    click: (eventId: string): object | Promise<object> => admission.accept({
      event_id: eventId,
      context: { open_chat_id: 'oc_p2p', open_message_id: 'om_panel' },
      operator: { open_id: REQUESTER },
      action: { value: { kind: 'p2p_panel_refresh', chat_id: 'oc_p2p' } },
    }),
    drain: () => drainDynamicWork(() => [...actor.pending(), ...work]),
  }
}

describe('1:1 refresh', () => {
  test('rebuilds the panel for the clicker and updates the clicked card in place, touching nothing but reads', async () => {
    const unexpected: string[] = []
    const h = harness({
      sessions: [fakeSession('foo', 'oc_foo', '工作订阅', unexpected), fakeSession('bar', 'oc_bar', undefined, unexpected)],
      members: { oc_foo: [REQUESTER], oc_bar: [SOMEONE_ELSE] },
    })
    expect(await refreshP2pPanel('oc_p2p', 'om_panel', REQUESTER, h.deps)).toBe('updated')

    expect(h.calls).toEqual([
      'readSysInfo', 'runningSessions', 'readTpm', 'listChatOwners', 'isChatMember', 'isChatMember', 'readAllAccountUsage', 'updateCard',
    ])
    // Visibility follows whoever clicked, exactly as for a message.
    expect(h.memberChecks).toEqual([['oc_foo', REQUESTER], ['oc_bar', REQUESTER]])
    expect(h.updates).toHaveLength(1)
    const [messageId, card] = h.updates[0]!
    expect(messageId).toBe('om_panel')
    expect(names(card)).toEqual(['foo'])
    // The refreshed panel keeps its refresh button, bound to this 1:1 chat, so it can be refreshed again here only.
    expect(refreshValues(card)).toEqual([{ kind: 'p2p_panel_refresh', chat_id: 'oc_p2p' }])
    expect(saysRefreshed(card)).toBe(false)
    expect(h.cards).toEqual([])
    expect(unexpected).toEqual([])
  })

  // Feishu wants the click answered within about 3 s. A panel read by then is that answer: the refreshed card and
  // the success toast land together, so every refresh visibly ends with the toast.
  test('a click read within the budget is answered with the refreshed card and the success toast together', async () => {
    const h = harness({ sessions: [fakeSession('foo', 'oc_foo')], members: { oc_foo: [REQUESTER] } })
    const clicks = refreshClicks(h)
    const ack = await clicks.click('refresh-fast') as any
    expect(ack.toast).toEqual({ type: 'success', content: P2P_REFRESH_DONE_TOAST })
    expect(P2P_REFRESH_DONE_TOAST).toBe('刷新完成')
    expect(ack.card.type).toBe('raw')
    expect(names(ack.card.data)).toEqual(['foo'])
    expect(refreshValues(ack.card.data)).toEqual([{ kind: 'p2p_panel_refresh', chat_id: 'oc_p2p' }])
    expect(saysRefreshed(ack.card.data)).toBe(false)
    // Nothing is written over the clicked card before the answer is out: that is the rollback the ACK-first rule prevents.
    expect(h.updates).toEqual([])
    await clicks.drain()
    // Feishu does not report whether the answered card replaced the old one, so the same card is then written over
    // the clicked message; a refused write sends a new panel instead.
    expect(h.updates).toEqual([['om_panel', ack.card.data]])
    expect(p2pRefreshResponse({ card: h.updates[0]![1] })).toEqual(ack)
    expect(h.cards).toEqual([])
    expect(h.calls.some(call => call.startsWith('sendTextRaw:'))).toBe(false)
  })

  test('a slow read is answered at the budget with a short note, and the card is updated in place once read', async () => {
    let release!: () => void
    const h = harness({
      sessions: [fakeSession('foo', 'oc_foo')], members: { oc_foo: [REQUESTER] },
      ownersGate: new Promise<void>(resolve => { release = resolve }),
    })
    const clicks = refreshClicks(h, 20)
    const ack = await clicks.click('refresh-slow')
    // Never says it is "refreshing": only that the read is slow and the card follows.
    expect(ack).toEqual({ toast: { type: 'info', content: P2P_REFRESH_SLOW_TOAST } })
    expect(P2P_REFRESH_SLOW_TOAST).not.toContain('正在刷新')
    // A double click while it is still reading is merged into the first.
    expect(clicks.click('refresh-double')).toEqual({ toast: { type: 'info', content: '相同操作正在处理…' } })
    expect(h.updates).toEqual([])
    release()
    await clicks.drain()
    expect(h.updates).toHaveLength(1)
    expect(h.updates[0]![0]).toBe('om_panel')
    expect(names(h.updates[0]![1])).toEqual(['foo'])
    expect(h.cards).toEqual([])
    expect(h.calls.some(call => call.startsWith('sendTextRaw:'))).toBe(false)
    expect(h.calls.filter(call => call === 'runningSessions')).toHaveLength(1)
  })

  test('a build failure within the budget is an error toast without member ids, and nothing is sent', async () => {
    const leaked = `ou_${'5e6f7a8b'.repeat(4)}`
    const broken = fakeSession('foo', 'oc_foo')
    ;(broken as any).peerSnapshot = () => { throw new Error(`snapshot broke for ${leaked}`) }
    const h = harness({ sessions: [broken], members: { oc_foo: [REQUESTER] } })
    const clicks = refreshClicks(h)
    expect(await clicks.click('refresh-broken')).toEqual({ toast: { type: 'error', content: '❌ 面板生成失败：snapshot broke for …' } })
    await clicks.drain()
    // The reason went out with the answer: the card stays as it was and no text follows.
    expect(h.calls.some(call => call.startsWith('sendTextRaw:'))).toBe(false)
    expect(h.updates).toEqual([])
    expect(h.cards).toEqual([])
  })

  test('a card answered in place that cannot be written over still gets a new panel', async () => {
    const replies: P2pRefreshReply[] = []
    const h = harness({
      sessions: [fakeSession('foo', 'oc_foo')], members: { oc_foo: [REQUESTER] },
      updateError: sdkRejection(230031, 'the message is too old to update'),
    })
    const answer = async (reply: P2pRefreshReply) => { h.calls.push('answer'); replies.push(reply); return true }
    expect(await refreshP2pPanel('oc_p2p', 'om_old_panel', REQUESTER, h.deps, answer)).toBe('sent')
    expect(h.calls.slice(-3)).toEqual(['answer', 'updateCard', 'sendCard'])
    expect(replies).toEqual([{ card: h.cards[0] }])
    expect(h.calls.some(call => call.startsWith('sendTextRaw:'))).toBe(false)
  })

  test('a panel binds its refresh to the 1:1 chat it is sent to, including the timed-out reply', async () => {
    const h = harness({ sessions: [] })
    await replyP2pPanel('oc_p2p', REQUESTER, h.deps)
    expect(refreshValues(h.cards[0])).toEqual([{ kind: 'p2p_panel_refresh', chat_id: 'oc_p2p' }])
    expect(saysRefreshed(h.cards[0])).toBe(false)

    let release!: () => void
    const stalled = harness({ sessions: [fakeSession('foo', 'oc_foo')], deadlineMs: 20, ownersGate: new Promise<void>(resolve => { release = resolve }) })
    await replyP2pPanel('oc_p2p_other', REQUESTER, stalled.deps)
    release()
    expect(refreshValues(stalled.cards[0])).toEqual([{ kind: 'p2p_panel_refresh', chat_id: 'oc_p2p_other' }])
    expect(saysRefreshed(stalled.cards[0])).toBe(false)
  })

  // Forwarding the panel into a group must not let a group member's click post that member's
  // visible projects there: the click is refused before anything is read or sent.
  test('a refresh is refused anywhere but the 1:1 chat the panel was sent to, failing closed for old panels', async () => {
    const bound = { kind: 'p2p_panel_refresh', chat_id: 'oc_p2p' }
    const legacy = { kind: 'p2p_panel_refresh' }
    const quiet = harness({ sessions: [] })
    expect(await p2pRefreshRefusal(bound, 'oc_p2p', quiet.deps)).toBeNull()
    // Forwarded to a group (or any other chat): no lookup decides it, the binding does.
    for (const chatId of ['oc_group_never_seen', 'oc_p2p_someone_else', '']) {
      expect(await p2pRefreshRefusal(bound, chatId, quiet.deps)).toBe(P2P_REFRESH_ELSEWHERE_TEXT)
    }
    expect(await p2pRefreshRefusal({ ...legacy, chat_id: 42 }, 'oc_p2p', quiet.deps)).toBe(P2P_REFRESH_ELSEWHERE_TEXT)
    expect(quiet.calls).toEqual([])

    // A panel sent before the binding existed: only a chat Feishu reports as 1:1 may refresh.
    expect(await p2pRefreshRefusal(legacy, 'oc_p2p', harness({ sessions: [], chatMode: 'p2p' }).deps)).toBeNull()
    for (const mode of ['group', 'topic', null]) {
      const h = harness({ sessions: [], chatMode: mode })
      expect(await p2pRefreshRefusal(legacy, 'oc_unnamed_group', h.deps)).toBe(P2P_REFRESH_ELSEWHERE_TEXT)
      expect(h.calls).toEqual(['chatMode:oc_unnamed_group'])
    }
    const failing = harness({ sessions: [], chatMode: new Error('chat.get failed') })
    expect(await p2pRefreshRefusal(legacy, 'oc_new_group', failing.deps)).toBe(P2P_REFRESH_UNVERIFIED_TEXT)
    expect(failing.calls).toEqual(['chatMode:oc_new_group'])
    expect(failing.cards).toEqual([])
    expect(failing.updates).toEqual([])
  })

  test('a card that cannot be updated is answered with a new panel right away', async () => {
    const h = harness({
      sessions: [fakeSession('foo', 'oc_foo')],
      members: { oc_foo: [REQUESTER] },
      updateError: sdkRejection(230001, 'definitive rejection'),
    })
    expect(await refreshP2pPanel('oc_p2p', 'om_old_panel', REQUESTER, h.deps)).toBe('sent')

    expect(h.calls.slice(-2)).toEqual(['updateCard', 'sendCard'])
    // The very card that could not be written over goes out as a new message, with no text alongside.
    expect(h.cards).toEqual([h.updates[0]![1]])
    expect(names(h.cards[0])).toEqual(['foo'])
    expect(h.calls.some(call => call.startsWith('sendTextRaw:'))).toBe(false)
  })

  test('when neither the update nor a new card gets through, the reason goes out as text without member ids', async () => {
    const hidden = `ou_${'0a1b2c3d'.repeat(4)}`
    const h = harness({
      sessions: [],
      updateError: new Error('message.patch rejected'),
      sendCard: async (_chatId, _card, onFailure) => {
        onFailure?.({ code: 230013, msg: `bot is invisible to user ids: [${hidden}]`, error: { log_id: 'log-refresh' } })
        return null
      },
    })
    expect(await refreshP2pPanel('oc_p2p', 'om_panel', REQUESTER, h.deps)).toBe('failed')

    const texts = h.calls.filter(call => call.startsWith('sendTextRaw:'))
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain('❌ 面板发送失败')
    expect(texts[0]).toContain('code=230013')
    expect(texts[0]).toContain('log_id=log-refresh')
    expect(texts[0]).not.toContain(hidden)
  })

  test('a build failure leaves the clicked card alone and explains why in text', async () => {
    const leaked = `ou_${'5e6f7a8b'.repeat(4)}`
    const broken = fakeSession('foo', 'oc_foo')
    ;(broken as any).peerSnapshot = () => { throw new Error(`snapshot broke for ${leaked}`) }
    const h = harness({ sessions: [broken], members: { oc_foo: [REQUESTER] } })
    expect(await refreshP2pPanel('oc_p2p', 'om_panel', REQUESTER, h.deps)).toBe('failed')

    expect(h.calls.filter(call => call.startsWith('sendTextRaw:')))
      .toEqual(['sendTextRaw:❌ 面板生成失败：snapshot broke for …'])
    expect(h.updates).toEqual([])
    expect(h.cards).toEqual([])
  })

  test('a stalled refresh keeps the clicked card as it was and says so, instead of blanking it with MISS', async () => {
    for (const stall of ['owners', 'membership'] as const) {
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const h = harness({
        sessions: [fakeSession('foo', 'oc_foo', '工作订阅'), fakeSession('bar', 'oc_bar')],
        owners: [{ chatId: 'oc_foo', name: 'foo', ownerOpenId: REQUESTER }],
        bindings: { foo: 'oc_foo' },
        members: { oc_bar: [REQUESTER] },
        deadlineMs: 20,
        ...(stall === 'owners' ? { ownersGate: gate } : { memberGate: gate }),
      })
      const started = Date.now()
      expect(await refreshP2pPanel('oc_p2p', 'om_panel', REQUESTER, h.deps)).toBe('failed')
      expect(Date.now() - started).toBeLessThan(5_000)

      // The last good snapshot stays on the card; only a short text explains the refresh timed out.
      expect(h.updates).toEqual([])
      expect(h.cards).toEqual([])
      expect(h.calls.filter(call => call.startsWith('sendTextRaw:'))).toEqual([`sendTextRaw:${P2P_REFRESH_TIMEOUT_TEXT}`])
      // The abandoned build issues nothing more once the stalled lookup answers.
      const issued = [...h.calls]
      release()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(h.calls).toEqual(issued)
      expect(h.updates).toEqual([])
      expect(h.cards).toEqual([])
    }
  })

  test('a panel with some lookups failed is still a fresh read and replaces the card', async () => {
    const h = harness({
      sessions: [fakeSession('alpha', 'oc_alpha'), fakeSession('beta', 'oc_beta')],
      members: { oc_alpha: [REQUESTER], oc_beta: [REQUESTER] },
      memberErrors: { oc_beta: sdkRejection(99991400, 'request trigger frequency limit') },
    })
    expect(await refreshP2pPanel('oc_p2p', 'om_panel', REQUESTER, h.deps)).toBe('updated')
    const card = h.updates[0]![1]
    expect(names(card)).toEqual(['alpha'])
    expect(card.body.elements[0].content).toBe(P2P_LOOKUP_FAILED_NOTE)
  })

  // The daemon's admission already rejects callbacks without open_message_id; this only guards direct calls.
  test('given no message id it never patches and sends a new panel', async () => {
    const h = harness({ sessions: [] })
    expect(await refreshP2pPanel('oc_p2p', '', REQUESTER, h.deps)).toBe('sent')
    expect(h.calls).not.toContain('updateCard')
    expect(h.cards).toHaveLength(1)
  })
})

describe('1:1 panel with the Feishu helpers', () => {
  beforeEach(() => { resetFeishuMock() })

  function feishuDeps(sessions: P2pPanelSession[]): P2pPanelDeps {
    return {
      runningSessions: () => sessions,
      listChatOwners: feishu.listChatOwners,
      isChatMember: feishu.isChatMember,
      boundChatIdForSession: feishu.boundChatIdForSession,
      readAllAccountUsage: async () => usage,
      readTpm: async () => null,
      readSysInfo: async () => sysinfo,
      readProcessDetails: async processes => processes,
      sendCard: feishu.sendCard,
      sendTextRaw: feishu.sendTextRaw,
      updateCard: feishu.updateCardFailFast,
      chatMode: async () => 'p2p',
    }
  }

  test('owner list and live membership come from the helpers, and the card goes out once', async () => {
    setChatOwners([{ chatId: 'oc_foo', name: 'foo', ownerOpenId: REQUESTER }])
    preferredChatForSession.set('foo', 'oc_foo')
    setChatMembers('oc_bar', [REQUESTER])
    setChatMembers('oc_baz', [SOMEONE_ELSE])
    setChatMemberCheckError('oc_qux', new Error('chatMembers.get failed'))
    const sessions = [fakeSession('foo[b]', 'oc_foo_b'), fakeSession('bar', 'oc_bar'), fakeSession('baz', 'oc_baz'), fakeSession('qux', 'oc_qux')]
    await replyP2pPanel('oc_p2p', REQUESTER, feishuDeps(sessions))

    expect(chatMemberChecks).toEqual([['oc_bar', REQUESTER], ['oc_baz', REQUESTER], ['oc_qux', REQUESTER]])
    expect(sentCards).toHaveLength(1)
    expect(names(sentCards[0])).toEqual(['bar', 'foo[b]'])
    expect((sentCards[0] as any).body.elements[0].content).toBe(P2P_LOOKUP_FAILED_NOTE)
    expect(sentRawTexts).toEqual([])
  })

  test('a failing owner list is reported as hidden rows, not as an error', async () => {
    setChatOwnersError(new Error('chat.list failed'))
    setChatMembers('oc_bar', [REQUESTER])
    await replyP2pPanel('oc_p2p', REQUESTER, feishuDeps([fakeSession('bar', 'oc_bar')]))

    expect(names(sentCards[0])).toEqual(['bar'])
    expect((sentCards[0] as any).body.elements[0].content).toBe(P2P_LOOKUP_FAILED_NOTE)
    expect(sentRawTexts).toEqual([])
  })

  test('a refresh writes over the clicked card, and falls back to one new card when that is refused', async () => {
    setChatMembers('oc_bar', [REQUESTER])
    const deps = feishuDeps([fakeSession('bar', 'oc_bar')])
    expect(await refreshP2pPanel('oc_p2p', 'om_panel', REQUESTER, deps)).toBe('updated')
    expect(updatedCards.map(([messageId]) => messageId)).toEqual(['om_panel'])
    expect(names(updatedCards[0]![1])).toEqual(['bar'])
    expect(sentCards).toEqual([])

    setUpdateCardHandler(async () => { throw new Error('message.patch refused') })
    expect(await refreshP2pPanel('oc_p2p', 'om_old_panel', REQUESTER, deps)).toBe('sent')
    expect(updatedCards.map(([messageId]) => messageId)).toEqual(['om_panel', 'om_old_panel'])
    expect(sentCards).toHaveLength(1)
    expect(names(sentCards[0])).toEqual(['bar'])
    expect(sentRawTexts).toEqual([])
  })
})

describe('1:1 panel modules', () => {
  const root = fileURLToPath(new URL('../', import.meta.url))

  // Only types and pure helpers may be imported, so the panel cannot reach sessions, Feishu or state.
  test.each([
    // `./card-action` only shapes the callback answer (`actionCardResponse`).
    ['src/p2p-panel.ts', ['./card-action', './cards/p2p', './feishu-errors', './log', './session-name', './token-stats/tpm']],
    ['src/cards/p2p.ts', ['../session-name', './account-usage', './console', './elements', './task-kind', './tpm']],
  ])('%s imports nothing stateful', (file, allowed) => {
    const text = readFileSync(join(root, file), 'utf8')
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const valueImports: string[] = []
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause
        const bindings = clause?.namedBindings
        const typeOnly = clause?.isTypeOnly === true || (!!clause && !clause.name && !!bindings
          && ts.isNamedImports(bindings) && bindings.elements.every(element => element.isTypeOnly))
        if (!typeOnly) valueImports.push((statement.moduleSpecifier as ts.StringLiteral).text)
      } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && !statement.isTypeOnly) {
        valueImports.push((statement.moduleSpecifier as ts.StringLiteral).text)
      }
    }
    expect([...new Set(valueImports)].sort()).toEqual([...allowed].sort())
    expect(text).not.toMatch(/\bimport\s*\(|\brequire\s*\(/)
  })
})

describe('daemon routing for 1:1 chats', () => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const source = ts.createSourceFile('daemon.ts', readFileSync(join(root, 'daemon.ts'), 'utf8'), ts.ScriptTarget.Latest, true)

  // daemon.ts boots the service on import, so its routing is checked structurally:
  // the 1:1 branch must answer and return before anything creates, binds or records state.
  test('answers before any session, chat binding, debug context or activity write', () => {
    const handler = source.statements.find((statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === 'handleMessage')
    const statements = [...handler!.body!.statements]
    const route = statements.findIndex(statement => ts.isIfStatement(statement)
      && statement.expression.getText(source) === 'isP2pMessage(message)')
    expect(route).toBeGreaterThan(-1)
    const branch = (statements[route] as ts.IfStatement).thenStatement as ts.Block
    expect(branch.statements.map(statement => statement.getText(source))).toEqual([
      'await replyP2pPanel(chatId, userOpenId, p2pPanelDeps)',
      'return',
    ])
    const first = (pattern: RegExp) => statements.findIndex(statement => pattern.test(statement.getText(source)))
    expect(first(/seenMessageIds\.has\(/)).toBeLessThan(route)
    expect(first(/isStaleAtReceipt\(/)).toBeLessThan(route)
    for (const pattern of [
      /\[DEBUG\]/, /writeJsonStateAtomic\(/, /refreshChatList\(/, /fetchChatName\(/, /chatBinding\.admit\(/,
      /sessionFor\(/, /recordUserMessage\(/, /runCommand\(/, /downloadAttachment\(/,
    ]) {
      expect(first(pattern)).toBeGreaterThan(route)
    }
  })

  test('the panel is wired only to read-only helpers and senders', () => {
    const declaration = source.statements
      .flatMap(statement => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
      .find(candidate => ts.isIdentifier(candidate.name) && candidate.name.text === 'p2pPanelDeps')
    const initializer = declaration?.initializer
    expect(initializer && ts.isObjectLiteralExpression(initializer)).toBe(true)
    const wiring = Object.fromEntries((initializer as ts.ObjectLiteralExpression).properties.map(property => [
      property.name!.getText(source),
      ts.isPropertyAssignment(property) ? property.initializer.getText(source) : property.getText(source),
    ]))
    expect(wiring).toEqual({
      runningSessions: '() => [...Session.all].filter(session => session.isRunning())',
      listChatOwners: 'feishu.listChatOwners',
      isChatMember: 'feishu.isChatMember',
      boundChatIdForSession: 'feishu.boundChatIdForSession',
      readAllAccountUsage: 'readAllAccountUsage',
      readTpm: 'tpmIndex.panelReader(config.codex.env.CODEX_HOME, claudeHistoryDirs)',
      // 硬盘按项目工作目录所在的磁盘（[runtime].projects_root）显示，不是固定的 / 或 $HOME。
      readSysInfo: '() => readSysInfo(config.runtime.projects_root)',
      readProcessDetails: 'readProcessDetails',
      sendCard: 'feishu.sendCard',
      sendTextRaw: 'feishu.sendTextRaw',
      // 刷新用快速失败的更新：飞书明确拒绝时马上改发新面板，不等一分钟的输出宽限期。
      updateCard: 'feishu.updateCardFailFast',
      // 只读的群模式查询，核对按钮还没绑定单聊的旧面板。
      chatMode: 'feishu.fetchChatMode',
    })
  })

  test('group tps, device tps and the token report share the live Claude directory lookup', () => {
    const calls = new Map<string, string>()
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const name = node.expression.getText(source)
        if (['tpmIndex.group', 'tpmIndex.panelReader', 'deviceScan'].includes(name)) {
          calls.set(name, node.arguments.at(-1)!.getText(source))
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(Object.fromEntries(calls)).toEqual({
      'tpmIndex.group': 'claudeHistoryDirs',
      'tpmIndex.panelReader': 'claudeHistoryDirs',
      deviceScan: 'claudeHistoryDirs',
    })
  })

  test('statistics are routed before the Session guard and delivered outside the actor with completion tracking', () => {
    const handler = source.statements.find((statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === 'handleCardAction')
    const statements = [...handler!.body!.statements]
    const index = statements.findIndex(s => ts.isIfStatement(s) && s.expression.getText(source) === "value.kind === 'p2p_token_stats'")
    expect(index).toBeGreaterThan(-1)
    expect(index).toBeLessThan(statements.findIndex(s => s.getText(source).includes('sessions.get(chatId)')))
    expect(statements[index].getText(source)).toContain('__cardActionPresented: true')
    expect(statements[index].getText(source)).toContain('__cardActionCompletion: deliverTokenStats(chatId, scanTokenHistory, feishu)')
  })

  // The refresh button has no Session behind it: it must be routed before the "会话不存在" guard,
  // refuse every chat but the 1:1 chat the panel was sent to, and only re-read the panel for whoever clicked.
  test('the refresh button is routed before the session guard and only re-reads the panel', () => {
    const handler = source.statements.find((statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === 'handleCardAction')
    const statements = [...handler!.body!.statements]
    const route = statements.findIndex(statement => ts.isIfStatement(statement)
      && statement.expression.getText(source) === "value.kind === 'p2p_panel_refresh'")
    const sessionGuard = statements.findIndex(statement => /\bsessions\.get\(chatId\)/.test(statement.getText(source)))
    expect(route).toBeGreaterThan(-1)
    expect(sessionGuard).toBeGreaterThan(route)
    const branch = ((statements[route] as ts.IfStatement).thenStatement as ts.Block).statements
      .map(statement => statement.getText(source).replace(/\s+/g, ' '))
    expect(branch).toHaveLength(4)
    // Fail closed: the check (bound 1:1 chat, or chat_mode for old panels) runs before anything is read or sent;
    // a refusal is an error toast in the answer, or the generic receipt once the answer already went out.
    expect(branch[0]).toBe('const refusal = await p2pRefreshRefusal(value, chatId, p2pPanelDeps)')
    expect(branch[1]).toBe('if (refusal) { const response = p2pRefreshResponse({ error: refusal }) '
      + 'return withBusinessOutcome(await answer(response) ? { __cardActionPresented: true } : response, false) }')
    // The panel goes into the click's answer while it is open (card + toast, or the failure toast).
    expect(branch[2]).toBe("const outcome = await refreshP2pPanel(chatId, String(data?.context?.open_message_id ?? ''), userId, p2pPanelDeps, "
      + 'reply => answer(p2pRefreshResponse(reply)))')
    // The panel module presents every outcome itself (answer, updated card, new card or text), so no generic receipt follows.
    expect(branch[3]).toBe("return withBusinessOutcome({ __cardActionPresented: true }, outcome !== 'failed')")
    expect(handler!.parameters.map(parameter => parameter.getText(source)))
      .toEqual(['data: any', 'answer: CardActionAnswer<object> = async () => false'])
    // The clicker is the callback's operator, never anything carried by the button.
    const userId = statements.find(statement => /^const userId = /.test(statement.getText(source)))
    expect(userId?.getText(source)).toBe("const userId = data?.operator?.open_id ?? ''")
  })

  // daemon.ts boots on import, so the admission wiring runs on its own here, with the real label table.
  const admissionMember = (name: string, ...path: string[]): ts.Expression => {
    const admission = source.statements
      .flatMap(statement => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
      .find(candidate => ts.isIdentifier(candidate.name) && candidate.name.text === 'cardActionAdmission')
    const member = (object: ts.Node, key: string): ts.Expression => (object as ts.ObjectLiteralExpression).properties
      .find((property): property is ts.PropertyAssignment => ts.isPropertyAssignment(property) && property.name.getText(source) === key)!
      .initializer
    return [...path, name].reduce<ts.Node>(member, (admission!.initializer as ts.CallExpression).arguments[0]!) as ts.Expression
  }
  const run = (expression: ts.Expression): (data: unknown) => unknown => {
    const label = source.statements.find((statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === 'cardActionLabel')!
    const js = ts.transpileModule(
      `function make() {\n${label.getText(source)}\nreturn (${expression.getText(source)})\n}`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText
    return (new Function('P2P_REFRESH_ANSWER_MS', 'P2P_REFRESH_SLOW_TOAST', `${js}\nreturn make`)(
      P2P_REFRESH_ANSWER_MS, P2P_REFRESH_SLOW_TOAST,
    ) as () => (data: unknown) => unknown)()
  }

  // Only the refresh waits for its handler's answer; when the wait runs out its ACK says the read is slow.
  // Every other action keeps its immediate ACK text.
  test('only the refresh click waits for its answer, and other actions keep their ACK', () => {
    const waits = run(admissionMember('answerWithinMs'))
    const click = (kind: string) => ({ action: { value: { kind } } })
    expect(waits(click('p2p_panel_refresh'))).toBe(P2P_REFRESH_ANSWER_MS)
    expect(P2P_REFRESH_ANSWER_MS).toBeLessThan(3_000)
    for (const kind of ['model_page', 'notify_callback', 'menu', 'permission']) expect(waits(click(kind))).toBeNull()
    expect(waits({})).toBeNull()
    expect(admissionMember('execute').getText(source)).toContain('return handleCardAction(data, answer)')

    const accepted = run(admissionMember('accepted', 'responses'))
    expect(accepted(click('p2p_panel_refresh'))).toEqual({ toast: { type: 'info', content: P2P_REFRESH_SLOW_TOAST } })
    expect(accepted(click('model_page'))).toEqual({ toast: { type: 'info', content: '⏳ 模型翻页已接收，后台处理中…' } })
    expect(accepted(click('notify_callback'))).toEqual({ toast: { type: 'info', content: '⏳ 通知反馈已接收，后台处理中…' } })
    expect(accepted({})).toEqual({ toast: { type: 'info', content: '⏳ unknown已接收，后台处理中…' } })
  })
})
