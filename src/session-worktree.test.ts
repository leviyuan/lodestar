import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  botLeftChats,
  chatIdsByName,
  disbandedChats,
  ensuredWorktreeChats,
  externalChatChecks,
  normalChatLookups,
  projectProfiles,
  resetFeishuMock,
  resolvedTempGroupOwners,
  sentRawTexts,
  sentTexts,
  setExternalChat,
  setExternalChatError,
} from './feishu-test-mock'
import type { RequesterTenant } from './requester-tenant'
import { setGoneChatHandler, type ChatGoneKind } from './chat-disband'
import { ActorWaitTimeoutError } from './card-action-runtime'

// feishu-test-mock 必须先注册，session-worktree 才会拿到共享的 Feishu 替身。
const { onWorktreeDisband, runWorktreeCommand, showWorktrees } = await import('./session-worktree')
const feishuApi = await import('./feishu')
const worktree = await import('./worktree')
const EXTERNAL: RequesterTenant = { external: true, appTenantKey: 'tenant_app' }

let roots: string[] = []
/** daemon 登记的“群已没了”处理函数收到的通知（释放该群的 Session）。 */
let goneChats: Array<[string, ChatGoneKind]> = []

beforeEach(() => {
  resetFeishuMock()
  goneChats = []
  setGoneChatHandler(async (chatId, kind) => { goneChats.push([chatId, kind]) })
})

afterEach(() => {
  setGoneChatHandler(null)
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots = []
})

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

function initRepo(): { root: string; repo: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lodestar-wt-disband-')))
  roots.push(root)
  const repo = join(root, 'feishu')
  mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  git(repo, ['config', 'user.name', 'Test User'])
  writeFileSync(join(repo, 'README.md'), '# probe\n')
  git(repo, ['add', 'README.md'])
  git(repo, ['commit', '-m', 'init'])
  git(repo, ['branch', '-M', 'main'])
  return { root, repo }
}

interface Harness {
  session: any
  tempCalls: Array<[string, string]>
  running: Set<string>
}

function harness(repo: string, options: { failTemp?: string; leftTemp?: string } = {}): Harness {
  // session-worktree 通过 feishu.resolveProjectDir 找项目目录，替身这里指向真实仓库。
  projectProfiles.set('feishu', { cwd: repo })
  const tempCalls: Array<[string, string]> = []
  const running = new Set<string>()
  const session: any = {
    sessionName: 'feishu',
    chatId: 'oc_main',
    workDir: repo,
    backendLabel: () => 'Codex',
    hasRunningPeerSession: (name: string) => running.has(name),
    opts: {
      onDisbandTempSession: async (chatName: string, chatId: string) => {
        if (options.failTemp === chatName) return { ok: false, error: 'lease 校验失败' }
        tempCalls.push([chatName, chatId])
        chatIdsByName.delete(chatName)
        // 外部临时群：机器人只能退群，群本身留给群主。
        return options.leftTemp === chatName ? { ok: true, left: true } : { ok: true }
      },
    },
  }
  return { session, tempCalls, running }
}

describe('worktree disband cascades to its temp groups', () => {
  test('disbands every temp group of that worktree before removing the directory', async () => {
    const { repo } = initRepo()
    const chatName = worktree.worktreeChatName('feishu', 'feature')
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    chatIdsByName.set(chatName, ['oc_wt'])
    chatIdsByName.set(`${chatName}*修复登录`, ['oc_temp_a'])
    chatIdsByName.set(`${chatName}*0821-1337`, ['oc_temp_b'])
    chatIdsByName.set('feishu*修复登录', ['oc_main_temp'])
    const h = harness(repo)

    const result = await onWorktreeDisband(h.session, 'feature')

    expect(result.ok).toBe(true)
    expect(h.tempCalls).toEqual([
      [`${chatName}*0821-1337`, 'oc_temp_b'],
      [`${chatName}*修复登录`, 'oc_temp_a'],
    ])
    expect(disbandedChats).toEqual([chatName])
    expect(result.message).toContain('临时群 2 个已解散')
    expect(result.message).toContain('dir removed')
    // 主项目下的临时群不受影响，也不会被解散。
    expect(h.tempCalls.some(([name]) => name === 'feishu*修复登录')).toBe(false)
  })

  test('an external temp group the bot could only leave is reported separately, not as disbanded', async () => {
    const { repo } = initRepo()
    const chatName = worktree.worktreeChatName('feishu', 'feature')
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    chatIdsByName.set(chatName, ['oc_wt'])
    chatIdsByName.set(`${chatName}*修复登录`, ['oc_temp_a'])
    chatIdsByName.set(`${chatName}*0821-1337`, ['oc_temp_b'])
    const h = harness(repo, { leftTemp: `${chatName}*修复登录` })

    const result = await onWorktreeDisband(h.session, 'feature')

    expect(result.ok).toBe(true)
    expect(h.tempCalls).toHaveLength(2)
    expect(result.message).toContain('临时群 1 个已解散')
    expect(result.message).toContain('外部临时群 1 个机器人已退出，请群主手动解散')
    expect(result.message).not.toContain('无临时群')
  })

  test('refuses while a temp group session is still running and keeps everything', async () => {
    const { repo } = initRepo()
    const chatName = worktree.worktreeChatName('feishu', 'feature')
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    chatIdsByName.set(chatName, ['oc_wt'])
    chatIdsByName.set(`${chatName}*修复登录`, ['oc_temp_a'])
    const h = harness(repo)
    h.running.add(`${chatName}*修复登录`)

    const result = await onWorktreeDisband(h.session, 'feature')

    expect(result.ok).toBe(false)
    expect(result.message).toContain('临时群还在运行')
    expect(h.tempCalls).toEqual([])
    expect(disbandedChats).toEqual([])
  })

  test('stops at the first temp group that cannot be disbanded and reports it', async () => {
    const { repo } = initRepo()
    const chatName = worktree.worktreeChatName('feishu', 'feature')
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    chatIdsByName.set(chatName, ['oc_wt'])
    chatIdsByName.set(`${chatName}*0821-1337`, ['oc_temp_a'])
    chatIdsByName.set(`${chatName}*修复登录`, ['oc_temp_b'])
    const h = harness(repo, { failTemp: `${chatName}*0821-1337` })

    const result = await onWorktreeDisband(h.session, 'feature')

    expect(result.ok).toBe(false)
    expect(result.message).toContain('临时群')
    expect(result.message).toContain('lease 校验失败')
    // 没有删除 worktree 群，也没有删除目录。
    expect(disbandedChats).toEqual([])
    expect(worktree.listProjectWorktrees(repo, 'feishu').some(entry => entry.slug === 'feature' && entry.mounted)).toBe(true)
  })

  test('failure texts shown in the group drop member ids that Feishu echoed', async () => {
    const member = `ou_${'4e5f6a7b'.repeat(4)}`
    const { repo } = initRepo()
    const chatName = worktree.worktreeChatName('feishu', 'feature')
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    chatIdsByName.set(chatName, ['oc_wt'])
    chatIdsByName.set(`${chatName}*0821-1337`, ['oc_temp_a'])
    const h = harness(repo)
    h.session.opts.onDisbandTempSession = async () => ({ ok: false, error: `disband rejected: user ids: [${member}]；临时群/session 仍保留` })
    const tempFailure = await onWorktreeDisband(h.session, 'feature')
    expect(tempFailure.ok).toBe(false)
    expect(tempFailure.message).toContain('disband rejected')
    expect(tempFailure.message).not.toContain(member)

    // An unexpected failure surfaces through the outer handler with the same redaction.
    h.session.hasRunningPeerSession = () => { throw new Error(`lookup failed for ${member}`) }
    const unexpected = await onWorktreeDisband(h.session, 'feature')
    expect(unexpected.ok).toBe(false)
    expect(unexpected.message).toContain('lookup failed for …')
    expect(JSON.stringify(unexpected.card)).not.toContain(member)
  })

  test('wt list and wt card failures shown in the group drop member ids that Feishu echoed', async () => {
    const member = `ou_${'4e5f6a7b'.repeat(4)}`
    const { repo } = initRepo()
    const h = harness(repo)
    const rejected = { code: 230002, msg: `bot is invisible to user ids: [${member}]`, log_id: 'wt-log' }
    const sendCard = spyOn(feishuApi, 'sendCard').mockImplementation(async (_chatId: string, _card: object, onFailure?: (error: unknown) => void) => {
      onFailure?.(rejected)
      return null
    })
    try {
      await showWorktrees(h.session)
      await runWorktreeCommand(h.session, 'feature', 'ou_member')
    } finally { sendCard.mockRestore() }
    const diagnostic = 'code=230002 message=bot is invisible to user ids: […] log_id=wt-log'
    expect(sentRawTexts).toEqual([`❌ wt 列表失败\n${diagnostic}`, `❌ wt 卡片失败: feature\n${diagnostic}`, `❌ wt 卡片失败: feature\n${diagnostic}`])
    const listing = spyOn(feishuApi, 'listNormalChatIdsByName').mockImplementation(async () => {
      throw new Error(`chat list denied: user ids: [${member}]`)
    })
    try {
      await showWorktrees(h.session)
      expect(sentTexts.at(-1)).toBe('❌ wt 列表失败: chat list denied: user ids: […]')
      // An action panel that cannot refresh its list shows the failure in the toast and the card.
      const refused = await onWorktreeDisband(h.session, '..')
      expect(refused.message).toContain('列表刷新失败: chat list denied: user ids: […]')
      expect(JSON.stringify(refused.card)).toContain('user ids: […]')
      expect(JSON.stringify(refused.card)).not.toContain(member)
    } finally { listing.mockRestore() }
  })

  test('refuses ambiguous duplicate temp group names instead of guessing', async () => {
    const { repo } = initRepo()
    const chatName = worktree.worktreeChatName('feishu', 'feature')
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    chatIdsByName.set(chatName, ['oc_wt'])
    chatIdsByName.set(`${chatName}*修复登录`, ['oc_temp_a', 'oc_temp_b'])
    const h = harness(repo)

    const result = await onWorktreeDisband(h.session, 'feature')

    expect(result.ok).toBe(false)
    expect(result.message).toContain('临时群重名')
    expect(h.tempCalls).toEqual([])
    expect(disbandedChats).toEqual([])
  })

  test('removes a worktree without temp groups exactly as before', async () => {
    const { repo } = initRepo()
    const chatName = worktree.worktreeChatName('feishu', 'feature')
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    chatIdsByName.set(chatName, ['oc_wt'])
    const h = harness(repo)

    const result = await onWorktreeDisband(h.session, 'feature')

    expect(result.ok).toBe(true)
    expect(h.tempCalls).toEqual([])
    expect(result.message).toContain('无临时群')
    expect(disbandedChats).toEqual([chatName])
    // 不依赖解散事件（应用可能没订阅）：被删 WT 群的 Session 交给 daemon 释放。
    expect(goneChats).toEqual([['oc_wt', 'disbanded']])
  })

  test('a WT group that no longer exists releases nothing', async () => {
    const { repo } = initRepo()
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    const h = harness(repo)

    const result = await onWorktreeDisband(h.session, 'feature')

    expect(result.ok).toBe(true)
    expect(result.message).toContain('group missing')
    expect(result.message).not.toContain('group removed')
    expect(disbandedChats).toEqual([])
    expect(goneChats).toEqual([])
  })

  test('an external WT group is left by the bot for its owner; the directory is still removed', async () => {
    const { repo } = initRepo()
    const chatName = worktree.worktreeChatName('feishu', 'feature')
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    chatIdsByName.set(chatName, ['oc_wt'])
    setExternalChat('oc_wt')
    const h = harness(repo)

    const result = await onWorktreeDisband(h.session, 'feature')

    expect(result.ok).toBe(true)
    expect(disbandedChats).toEqual([])
    expect(botLeftChats).toEqual(['oc_wt'])
    expect(result.message).toContain('机器人已退出 WT 群，请群主手动解散')
    expect(result.message).toContain('dir removed')
    expect(worktree.listProjectWorktrees(repo, 'feishu').some(entry => entry.slug === 'feature' && entry.mounted)).toBe(false)
    // 退群后收不到解散事件：daemon 里该群的 Session 由这次删除释放。
    expect(goneChats).toEqual([['oc_wt', 'left']])
  })
  test('from another group the deletion runs in the WT group\'s actor: temp groups lock their own, the WT session is released in place before the directory goes', async () => {
    const { repo } = initRepo()
    const chatName = worktree.worktreeChatName('feishu', 'feature')
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    const worktreeDir = worktree.listProjectWorktrees(repo, 'feishu').find(entry => entry.slug === 'feature')!.worktreePath!
    chatIdsByName.set(chatName, ['oc_wt'])
    chatIdsByName.set(`${chatName}*修复登录`, ['oc_temp_a'])
    const h = harness(repo)
    const order: string[] = []
    const tempOptions: unknown[] = []
    const seen: { dirAtRelease?: boolean } = {}
    h.session.opts.runInChat = async (chatId: string, task: () => Promise<unknown>) => {
      order.push(`enter:${chatId}`)
      try { return await task() } finally { order.push(`leave:${chatId}`) }
    }
    const disbandTemp = h.session.opts.onDisbandTempSession
    h.session.opts.onDisbandTempSession = async (name: string, chatId: string, opts?: { lockTarget?: boolean }) => {
      order.push(`temp:${chatId}`)
      tempOptions.push(opts)
      return await disbandTemp(name, chatId)
    }
    setGoneChatHandler(async (chatId, kind, opts) => {
      order.push(`release:${chatId}:${kind}:${opts?.locked === true ? 'in place' : 'queued'}`)
      seen.dirAtRelease = existsSync(worktreeDir)
    })

    const result = await onWorktreeDisband(h.session, 'feature')

    expect(result.ok).toBe(true)
    expect(order).toEqual(['enter:oc_wt', 'temp:oc_temp_a', 'release:oc_wt:disbanded:in place', 'leave:oc_wt'])
    expect(tempOptions).toEqual([{ lockTarget: true }])
    // The WT session was released while its directory still existed; the directory went afterwards.
    expect(seen.dirAtRelease).toBe(true)
    expect(existsSync(worktreeDir)).toBe(false)
  })

  test('a WT group that started a session after the first check is refused in its actor, and nothing is removed', async () => {
    const { repo } = initRepo()
    const chatName = worktree.worktreeChatName('feishu', 'feature')
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    chatIdsByName.set(chatName, ['oc_wt'])
    chatIdsByName.set(`${chatName}*修复登录`, ['oc_temp_a'])
    const h = harness(repo)
    // A message in the WT group cold-starts it before this deletion gets its turn there.
    h.session.opts.runInChat = async (_chatId: string, task: () => Promise<unknown>) => { h.running.add(chatName); return await task() }

    const result = await onWorktreeDisband(h.session, 'feature')

    expect(result.ok).toBe(false)
    expect(result.message).toContain(`Codex 正在运行，请先在 ${chatName} 群里 stop 或 kill`)
    expect(h.tempCalls).toEqual([])
    expect(disbandedChats).toEqual([])
    expect(goneChats).toEqual([])
    expect(worktree.listProjectWorktrees(repo, 'feishu').some(entry => entry.slug === 'feature' && entry.mounted)).toBe(true)
  })

  test('a WT group that stays busy fails the deletion before anything is removed', async () => {
    const { repo } = initRepo()
    const chatName = worktree.worktreeChatName('feishu', 'feature')
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    chatIdsByName.set(chatName, ['oc_wt'])
    chatIdsByName.set(`${chatName}*修复登录`, ['oc_temp_a'])
    const h = harness(repo)
    h.session.opts.runInChat = async () => { throw new ActorWaitTimeoutError(30_000) }

    const result = await onWorktreeDisband(h.session, 'feature')

    expect(result.ok).toBe(false)
    expect(result.message).toContain('目标群还有正在处理的消息或操作，30 秒内没有轮到；请稍后重试')
    expect(h.tempCalls).toEqual([])
    expect(disbandedChats).toEqual([])
    expect(worktree.listProjectWorktrees(repo, 'feishu').some(entry => entry.slug === 'feature' && entry.mounted)).toBe(true)
  })

  test('started inside the WT group itself it never queues behind itself, and still releases that group in place', async () => {
    const { repo } = initRepo()
    const chatName = worktree.worktreeChatName('feishu', 'feature')
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    chatIdsByName.set(chatName, ['oc_wt'])
    chatIdsByName.set(`${chatName}*修复登录`, ['oc_temp_a'])
    const h = harness(repo)
    h.session.sessionName = chatName
    h.session.chatId = 'oc_wt'
    h.session.opts.runInChat = async () => { throw new Error('must not enter its own actor') }
    const tempOptions: unknown[] = []
    const disbandTemp = h.session.opts.onDisbandTempSession
    h.session.opts.onDisbandTempSession = async (name: string, chatId: string, opts?: { lockTarget?: boolean }) => {
      tempOptions.push(opts)
      return await disbandTemp(name, chatId)
    }
    const released: Array<[string, boolean]> = []
    setGoneChatHandler(async (chatId, _kind, opts) => { released.push([chatId, opts?.locked === true]) })

    const result = await onWorktreeDisband(h.session, 'feature')

    expect(result.ok).toBe(true)
    expect(tempOptions).toEqual([{ lockTarget: true }])
    expect(released).toEqual([['oc_wt', true]])
    expect(worktree.listProjectWorktrees(repo, 'feishu').some(entry => entry.slug === 'feature' && entry.mounted)).toBe(false)
  })
})

describe('wt groups follow the temp group rule for internal and external groups', () => {
  const mounted = (repo: string) => worktree.listProjectWorktrees(repo, 'feishu').some(entry => entry.slug === 'feature' && entry.mounted)

  test('in an internal group a member gets the bot-owned internal WT group as before', async () => {
    const { repo } = initRepo()
    const h = harness(repo)

    await runWorktreeCommand(h.session, 'feature', 'ou_member')

    expect(externalChatChecks).toEqual(['oc_main'])
    expect(ensuredWorktreeChats).toEqual([{ sessionName: worktree.worktreeChatName('feishu', 'feature'), userOpenId: 'ou_member' }])
    expect(mounted(repo)).toBe(true)
  })

  test('in an external group a member owns a new external WT group, so external members can join later', async () => {
    const { repo } = initRepo()
    setExternalChat('oc_main')
    const h = harness(repo)

    await runWorktreeCommand(h.session, 'feature', 'ou_member')

    expect(resolvedTempGroupOwners).toEqual([])
    expect(ensuredWorktreeChats).toEqual([
      { sessionName: worktree.worktreeChatName('feishu', 'feature'), userOpenId: 'ou_member', ownerOpenId: 'ou_member' },
    ])
    expect(mounted(repo)).toBe(true)
  })

  test('an external contact creates a WT group owned by the source group owner', async () => {
    const { repo } = initRepo()
    setExternalChat('oc_main')
    const h = harness(repo)

    await runWorktreeCommand(h.session, 'feature', 'ou_guest', EXTERNAL)

    const chatName = worktree.worktreeChatName('feishu', 'feature')
    expect(normalChatLookups).toEqual([chatName])
    expect(resolvedTempGroupOwners).toEqual([['oc_main', 'ou_guest', 'tenant_app']])
    expect(ensuredWorktreeChats).toEqual([
      { sessionName: chatName, userOpenId: 'ou_guest', ownerOpenId: 'ou_group_owner', externalRequester: true },
    ])
    expect(mounted(repo)).toBe(true)
  })

  test('an external contact joining an existing WT group needs no owner', async () => {
    const { repo } = initRepo()
    const chatName = worktree.worktreeChatName('feishu', 'feature')
    worktree.ensureProjectWorktree(repo, 'feishu', 'feature')
    chatIdsByName.set(chatName, ['oc_wt'])
    const h = harness(repo)

    await runWorktreeCommand(h.session, 'feature', 'ou_guest', EXTERNAL)

    expect(resolvedTempGroupOwners).toEqual([])
    expect(ensuredWorktreeChats).toEqual([{ sessionName: chatName, userOpenId: 'ou_guest', externalRequester: true }])
  })

  test('a WT group name over the session-name limit is refused before any branch, directory or group exists', async () => {
    const { repo } = initRepo()
    const h = harness(repo)
    // feishu[f×57] = 65 > 64：入站消息的群名会被截掉结尾的 `]`，WT 群再也对不上这个 worktree。
    const tooLong = 'f'.repeat(57)

    await runWorktreeCommand(h.session, tooLong, 'ou_member')

    expect(externalChatChecks).toEqual([])
    expect(ensuredWorktreeChats).toEqual([])
    expect(worktree.listProjectWorktrees(repo, 'feishu')).toEqual([])
    expect(git(repo, ['branch', '--list', `work/${tooLong}`]).trim()).toBe('')
    expect(sentTexts).toEqual(['❌ 群名太长（65 > 64），请换一个不超过 56 个字符的 wt 名称。'])

    // 恰好 64 个字符照常建。
    await runWorktreeCommand(h.session, 'f'.repeat(56), 'ou_member')
    expect(ensuredWorktreeChats).toEqual([{ sessionName: `feishu[${'f'.repeat(56)}]`, userOpenId: 'ou_member' }])
  })

  test('an unreadable group type fails before any worktree or branch is created', async () => {
    const { repo } = initRepo()
    setExternalChatError(new Error('feishu chat.get failed code=232010 message=no permission log_id=wt-type-log'))
    const h = harness(repo)

    await runWorktreeCommand(h.session, 'feature', 'ou_member')

    expect(ensuredWorktreeChats).toEqual([])
    expect(mounted(repo)).toBe(false)
    expect(sentTexts).toHaveLength(1)
    expect(sentTexts[0]).toContain('❌ wt 失败: 读取当前群类型失败')
    expect(sentTexts[0]).toContain('log_id=wt-type-log')
  })
})
