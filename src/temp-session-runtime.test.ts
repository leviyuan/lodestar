import { describe, expect, test } from 'bun:test'
import type { ConversationLaunch, ConversationRouting } from './conversation'
import { ActorWaitTimeoutError } from './card-action-runtime'
import {
  createTempSessionRuntime,
  type CreateTempSessionOptions,
  type TempSessionHandle,
} from './temp-session-runtime'

const routing: ConversationRouting = {
  provider: 'codex',
  tokenSourceId: 'codex-sub',
  model: 'gpt-5.6-sol',
  effort: 'high',
}

function createOptions(launch: ConversationLaunch = { kind: 'fresh' }): CreateTempSessionOptions {
  return {
    chatName: 'project*0821-1200',
    userOpenId: 'user-1',
    workDir: '/repo',
    routing,
    launch,
    branchBase: launch.kind === 'resume' ? null : launch,
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

class FakeSession implements TempSessionHandle {
  readonly sessionName = 'project*0821-1200'
  workDir = '/repo'
  running = false
  startResult = true
  forkResult = true
  startError: unknown = null
  stopError: unknown = null
  appliedRouting: ConversationRouting | null = null
  forkLaunch: Extract<ConversationLaunch, { kind: 'fork' }> | null = null

  constructor(private readonly events: string[]) {}

  isRunning(): boolean { return this.running }

  applyConversationRouting(next: ConversationRouting): void {
    this.events.push(`routing:${next.provider}`)
    this.appliedRouting = next
  }

  async start(): Promise<boolean> {
    this.events.push('start:fresh')
    if (this.startError) throw this.startError
    return this.startResult
  }

  async onUserMessage(text: string, files: string[], userOpenId: string): Promise<void> {
    this.events.push(`message:${text}:${files.join(',')}:${userOpenId}`)
  }

  async startForked(
    launch: Extract<ConversationLaunch, { kind: 'fork' }>,
  ): Promise<boolean> {
    this.events.push('start:fork')
    this.forkLaunch = launch
    return this.forkResult
  }

  backendLabel(): string { return 'Codex' }

  async stop(): Promise<void> {
    this.events.push('stop')
    if (this.stopError) throw this.stopError
  }

  dispose(): void { this.events.push('dispose') }
}

interface HarnessOverrides {
  ensured?: { chatId: string; created: boolean; joined: boolean }
  chatId?: string | null
  disband?: (sessionName: string, chatId: string) => Promise<{ chatId: string | null; disbanded: boolean; left?: boolean }>
  leased?: boolean
  clearState?: (sessionName: string) => void
  runInChat?: (chatId: string, task: () => Promise<any>, events: string[]) => Promise<any>
  postError?: Error
}

function harness(overrides: HarnessOverrides = {}) {
  const events: string[] = []
  const logs: string[] = []
  const stateClears: string[] = []
  const modes: string[] = []
  const owners: Array<string | undefined> = []
  const externals: Array<boolean | undefined> = []
  const leases: Array<[string, string]> = []
  const sessions = new Map<string, FakeSession>()
  const session = new FakeSession(events)
  const ensured = overrides.ensured ?? { chatId: 'chat-1', created: true, joined: true }
  const registry = {
    get(chatId: string) { return sessions.get(chatId) },
    set(chatId: string, value: FakeSession) {
      events.push(`registry:set:${chatId}`)
      sessions.set(chatId, value)
    },
    delete(chatId: string) {
      events.push(`registry:delete:${chatId}`)
      return sessions.delete(chatId)
    },
  }
  const runtime = createTempSessionRuntime({
    registry,
    createSession: (_sessionName, chatId) => {
      events.push(`factory:${chatId}`)
      return session
    },
    ensureChatForSession: async (_sessionName, _userOpenId, mode, ownerOpenId, externalRequester) => {
      events.push('ensure')
      modes.push(mode)
      owners.push(ownerOpenId)
      externals.push(externalRequester)
      return ensured
    },
    disbandChatForSessionExact: overrides.disband ?? (async () => {
      events.push('delete')
      return { chatId: ensured.chatId, disbanded: true }
    }),
    chatIdForSession: () => overrides.chatId === undefined ? ensured.chatId : overrides.chatId,
    clearSessionConversationState: sessionName => {
      events.push('state:clear')
      overrides.clearState?.(sessionName)
      stateClears.push(sessionName)
    },
    registerTempSessionLease: (sessionName, chatId) => {
      leases.push([sessionName, chatId])
    },
    hasTempSessionLease: () => overrides.leased ?? true,
    replaceTurnAnchors: (_sessionName, _anchors, base) => { events.push(`anchors:${base?.kind ?? 'unknown'}`) },
    postRequirement: async (chatId, first) => {
      events.push(`post:${chatId}:${first.messageIds.join(',')}:${first.text}`)
      if (overrides.postError) throw overrides.postError
    },
    runExclusive: async (_chatId, task) => await task(),
    ...(overrides.runInChat ? { runInChat: (chatId: string, task: () => Promise<any>) => overrides.runInChat!(chatId, task, events) } : {}),
    log: message => logs.push(message),
  })
  return { runtime, session, sessions, events, logs, stateClears, modes, owners, externals, leases }
}

describe('temporary session creation transaction', () => {
  test('starts a fresh conversation with inherited routing', async () => {
    const h = harness()

    await expect(h.runtime.createTempSession(createOptions())).resolves.toEqual({
      ok: true,
      chatId: 'chat-1',
    })
    expect(h.session.appliedRouting).toEqual(routing)
    expect(h.leases).toEqual([['project*0821-1200', 'chat-1']])
    expect(h.events).toEqual([
      'ensure',
      'factory:chat-1',
      'registry:set:chat-1',
      'routing:codex',
      'start:fresh',
      'anchors:fresh',
    ])
  })

  test('a first message is shown in the new group before it starts the conversation', async () => {
    const h = harness()
    const firstMessage = { text: '登录验证码要点两次', files: ['/tmp/a.png'], messageIds: ['om_1', 'om_2'] }

    expect(await h.runtime.createTempSession({ ...createOptions(), firstMessage })).toEqual({ ok: true, chatId: 'chat-1' })
    expect(h.events).toEqual([
      'ensure',
      'factory:chat-1',
      'registry:set:chat-1',
      'routing:codex',
      'post:chat-1:om_1,om_2:登录验证码要点两次',
      'anchors:fresh',
      'message:登录验证码要点两次:/tmp/a.png:user-1',
    ])

    const attachmentOnly = harness()
    await attachmentOnly.runtime.createTempSession({ ...createOptions(),
      firstMessage: { text: '', files: ['/tmp/a.png'], messageIds: ['om_1'] } })
    expect(attachmentOnly.events.at(-1)).toBe('message:(empty):/tmp/a.png:user-1')
  })

  test('a first message that cannot be shown removes the new group instead of working out of sight', async () => {
    const h = harness({ postError: new Error('需求原文没有发到新群：no permission') })

    const result = await h.runtime.createTempSession({ ...createOptions(),
      firstMessage: { text: '需求', files: [], messageIds: ['om_1'] } })

    expect(result).toEqual({ ok: false, error: '需求原文没有发到新群：no permission；本次新建的临时群已确认解散' })
    expect(h.events.filter(event => event.startsWith('message:') || event.startsWith('start:'))).toEqual([])
    expect(h.sessions.size).toBe(0)
  })

  test('starts a backend-native fork instead of a fresh conversation', async () => {
    const h = harness()
    const launch: Extract<ConversationLaunch, { kind: 'fork' }> = {
      kind: 'fork',
      source: { provider: 'codex', sessionId: 'thread-source', cwd: '/repo' },
      through: {
        provider: 'codex',
        kind: 'turn',
        id: 'turn-7',
        source: { provider: 'codex', sessionId: 'thread-source', cwd: '/repo' },
      },
    }

    await expect(h.runtime.createTempSession(createOptions(launch))).resolves.toEqual({
      ok: true,
      chatId: 'chat-1',
    })
    expect(h.session.forkLaunch).toEqual(launch)
    expect(h.events.slice(-2)).toEqual(['start:fork', 'anchors:fork'])
    expect(h.events).not.toContain('start:fresh')
  })

  test('rejects a cwd mismatch and preserves ownership when cleanup delete fails', async () => {
    const h = harness({ disband: async () => { throw new Error('delete unavailable') } })
    h.session.workDir = '/other-repo'

    const result = await h.runtime.createTempSession(createOptions())

    expect(result.ok).toBe(false)
    expect(result.error).toContain('cwd 不匹配')
    expect(result.error).toContain('仍保留')
    expect(h.sessions.get('chat-1')).toBe(h.session)
    expect(h.events).not.toContain('delete')
    expect(h.stateClears).toEqual([])
  })

  test('rejects a provider mismatch before creating or looking up a group', async () => {
    const h = harness()
    const result = await h.runtime.createTempSession(createOptions({
      kind: 'fork',
      source: { provider: 'claude', sessionId: 'claude-source', cwd: '/repo' },
    }))

    expect(result.ok).toBe(false)
    expect(result.error).toContain('provider mismatch')
    expect(h.events).toEqual([])
    expect(h.sessions.size).toBe(0)
  })

  test('never joins, starts, or deletes an existing group in create mode', async () => {
    const h = harness({ ensured: { chatId: 'chat-1', created: false, joined: true } })
    h.session.startResult = false

    const result = await h.runtime.createTempSession(createOptions())

    expect(result.ok).toBe(false)
    expect(result.error).toContain('既有群保留')
    expect(h.sessions.size).toBe(0)
    expect(h.events).toEqual(['ensure'])
    expect(h.events).not.toContain('delete')
    expect(h.events).not.toContain('registry:delete:chat-1')
    expect(h.events).not.toContain('dispose')
    expect(h.stateClears).toEqual([])
  })

  test('reuse mode only adds the sender to an existing group and touches no session state', async () => {
    const h = harness({ ensured: { chatId: 'chat-1', created: false, joined: true } })

    const result = await h.runtime.createTempSession({ ...createOptions(), groupMode: 'reuse' })

    expect(result).toEqual({ ok: true, chatId: 'chat-1', join: 'added' })
    expect(h.modes).toEqual(['reuse'])
    expect(h.sessions.size).toBe(0)
    expect(h.events).toEqual(['ensure'])
    expect(h.events).not.toContain('start:fresh')
    expect(h.events).not.toContain('routing:codex')
    expect(h.events).not.toContain('delete')
    expect(h.stateClears).toEqual([])
  })

  test('reuse mode reports an already-present member without claiming a new join', async () => {
    const h = harness({ ensured: { chatId: 'chat-1', created: false, joined: false } })

    const result = await h.runtime.createTempSession({ ...createOptions(), groupMode: 'reuse' })

    expect(result).toEqual({ ok: true, chatId: 'chat-1', join: 'present' })
    expect(h.sessions.size).toBe(0)
    expect(h.events).toEqual(['ensure'])
  })

  test('reuse mode still creates and starts a group when the name is free', async () => {
    const h = harness()

    const result = await h.runtime.createTempSession({ ...createOptions(), groupMode: 'reuse' })

    expect(result).toEqual({ ok: true, chatId: 'chat-1' })
    expect(h.modes).toEqual(['reuse'])
    expect(h.events).toContain('start:fresh')
  })

  test('clears registry and state only after a newly-created group is confirmed deleted', async () => {
    const deleteStarted = deferred<void>()
    const allowDelete = deferred<void>()
    let events!: string[]
    const h = harness({
      disband: async () => {
        events.push('delete:start')
        deleteStarted.resolve()
        await allowDelete.promise
        events.push('delete:confirmed')
        return { chatId: 'chat-1', disbanded: true }
      },
    })
    events = h.events
    h.session.startResult = false

    const pending = h.runtime.createTempSession(createOptions())
    await deleteStarted.promise
    expect(h.sessions.get('chat-1')).toBe(h.session)
    expect(h.events).not.toContain('registry:delete:chat-1')
    expect(h.stateClears).toEqual([])

    allowDelete.resolve()
    const result = await pending
    expect(result.error).toContain('已确认解散')
    expect(h.sessions.has('chat-1')).toBe(false)
    expect(h.stateClears).toEqual(['project*0821-1200'])
    expect(h.events.slice(-4)).toEqual([
      'delete:confirmed',
      'registry:delete:chat-1',
      'dispose',
      'state:clear',
    ])
  })

  test('passes an external requester group owner to the group lookup; internal requests pass none', async () => {
    const external = harness()
    await expect(external.runtime.createTempSession({
      ...createOptions(), ownerOpenId: 'ou_owner', externalRequester: true,
    })).resolves.toEqual({ ok: true, chatId: 'chat-1' })
    expect(external.owners).toEqual(['ou_owner'])
    expect(external.externals).toEqual([true])

    // 外部联系人加入已存在的同名群：没有群主，仍标明外部联系人。
    const joining = harness({ ensured: { chatId: 'chat-1', created: false, joined: true } })
    await expect(joining.runtime.createTempSession({ ...createOptions(), groupMode: 'reuse', externalRequester: true }))
      .resolves.toEqual({ ok: true, chatId: 'chat-1', join: 'added' })
    expect(joining.owners).toEqual([undefined])
    expect(joining.externals).toEqual([true])

    const internal = harness()
    await internal.runtime.createTempSession({ ...createOptions(), groupMode: 'reuse' })
    expect(internal.owners).toEqual([undefined])
    expect(internal.externals).toEqual([undefined])
    expect(internal.modes).toEqual(['reuse'])
  })

  test('an external group the bot could only leave reports that the owner must disband it', async () => {
    let events!: string[]
    const h = harness({
      disband: async (_sessionName, chatId) => {
        events.push('leave')
        return { chatId, disbanded: false, left: true }
      },
    })
    events = h.events
    h.session.startResult = false

    const result = await h.runtime.createTempSession({ ...createOptions(), ownerOpenId: 'ou_owner' })

    expect(result.ok).toBe(false)
    expect(result.error).toContain('Codex 启动失败')
    expect(result.error).toContain('机器人已退出本次新建的外部临时群，请群主手动解散')
    expect(result.error).not.toContain('已确认解散')
    expect(h.sessions.has('chat-1')).toBe(false)
    expect(h.stateClears).toEqual(['project*0821-1200'])
    expect(h.events.slice(-5)).toEqual(['stop', 'leave', 'registry:delete:chat-1', 'dispose', 'state:clear'])
  })

  test('keeps the new group, Session, and state when compensating delete fails', async () => {
    let events!: string[]
    const h = harness({
      disband: async () => {
        events.push('delete')
        throw new Error('chat.delete unavailable')
      },
    })
    events = h.events
    h.session.startResult = false

    const result = await h.runtime.createTempSession(createOptions())

    expect(result.ok).toBe(false)
    expect(result.chatId).toBe('chat-1')
    expect(result.error).toContain('仍保留')
    expect(result.error).toContain('chat.delete unavailable')
    expect(h.sessions.get('chat-1')).toBe(h.session)
    expect(h.events).not.toContain('registry:delete:chat-1')
    expect(h.events).not.toContain('dispose')
    expect(h.stateClears).toEqual([])
  })
})

describe('temporary session disband transaction', () => {
  test('a disband started from another group checks, stops and deletes inside the target group\'s actor', async () => {
    const h = harness({ runInChat: async (chatId, task, events) => {
      events.push(`enter:${chatId}`)
      const result = await task()
      events.push(`leave:${chatId}`)
      return result
    } })
    h.sessions.set('chat-1', h.session)

    expect(await h.runtime.disbandTempSession('project*0821-1200', 'chat-1', { lockTarget: true })).toEqual({ ok: true })
    expect(h.events).toEqual(['enter:chat-1', 'stop', 'delete', 'registry:delete:chat-1', 'dispose', 'state:clear', 'leave:chat-1'])
  })

  test('a session started in the target group before the locked check is refused; bye there still stops and disbands it', async () => {
    const h = harness({ runInChat: async (chatId, task, events) => { events.push(`enter:${chatId}`); return await task() } })
    h.sessions.set('chat-1', h.session)
    // A message cold-started the group between the wt deletion's first check and its turn in this group's actor.
    h.session.running = true

    const result = await h.runtime.disbandTempSession('project*0821-1200', 'chat-1', { lockTarget: true })
    expect(result.ok).toBe(false)
    expect(result.error).toBe('临时群 project*0821-1200 的会话正在运行，请先在群里 stop 或 kill；未执行停止或删群')
    expect(h.events).toEqual(['enter:chat-1'])
    expect(h.sessions.get('chat-1')).toBe(h.session)
    // bye runs in that group's own actor already: no entry, and a running session is stopped as before.
    expect(await h.runtime.disbandTempSession('project*0821-1200', 'chat-1')).toEqual({ ok: true })
    expect(h.events).toEqual(['enter:chat-1', 'stop', 'delete', 'registry:delete:chat-1', 'dispose', 'state:clear'])
  })

  test('a target group that stays busy past the bound fails the disband with nothing stopped or deleted', async () => {
    const h = harness({ runInChat: async () => { throw new ActorWaitTimeoutError(30_000) } })
    h.sessions.set('chat-1', h.session)

    const result = await h.runtime.disbandTempSession('project*0821-1200', 'chat-1', { lockTarget: true })
    expect(result).toEqual({ ok: false, error: '目标群还有正在处理的消息或操作，30 秒内没有轮到；请稍后重试；未执行停止或删群' })
    expect(h.events).toEqual([])
    expect(h.sessions.get('chat-1')).toBe(h.session)
  })

  test('commits in stop → delete → registry/state order', async () => {
    const h = harness()
    h.sessions.set('chat-1', h.session)

    await expect(h.runtime.disbandTempSession('project*0821-1200', 'chat-1')).resolves.toEqual({ ok: true })
    expect(h.events).toEqual([
      'stop',
      'delete',
      'registry:delete:chat-1',
      'dispose',
      'state:clear',
    ])
    expect(h.sessions.has('chat-1')).toBe(false)
  })

  test('does not attempt delete when stopping the Session fails', async () => {
    const h = harness()
    h.sessions.set('chat-1', h.session)
    h.session.stopError = new Error('process still alive')

    const result = await h.runtime.disbandTempSession('project*0821-1200', 'chat-1')

    expect(result.ok).toBe(false)
    expect(result.error).toContain('未执行删群')
    expect(h.events).toEqual(['stop'])
    expect(h.sessions.get('chat-1')).toBe(h.session)
    expect(h.stateClears).toEqual([])
  })

  test('refuses bye for a suffix-looking group without a persisted lease', async () => {
    const h = harness({ leased: false })
    h.sessions.set('chat-1', h.session)

    const result = await h.runtime.disbandTempSession('project*0821-1200', 'chat-1')

    expect(result.ok).toBe(false)
    expect(result.error).toContain('没有 Lodestar 临时会话 lease')
    expect(h.events).toEqual([])
    expect(h.sessions.get('chat-1')).toBe(h.session)
  })

  test('refuses bye when the caller chat id differs from the bound lease target', async () => {
    const h = harness()
    h.sessions.set('chat-1', h.session)

    const result = await h.runtime.disbandTempSession('project*0821-1200', 'chat-other')

    expect(result.ok).toBe(false)
    expect(result.error).toContain('chat_id 已变化')
    expect(h.events).toEqual([])
  })

  test('does not drop registry or state before a successful delete', async () => {
    let events!: string[]
    const h = harness({
      disband: async () => {
        events.push('delete')
        throw new Error('chat.delete denied')
      },
    })
    events = h.events
    h.sessions.set('chat-1', h.session)

    const result = await h.runtime.disbandTempSession('project*0821-1200', 'chat-1')

    expect(result.ok).toBe(false)
    expect(result.error).toContain('仍保留')
    expect(h.events).toEqual(['stop', 'delete'])
    expect(h.sessions.get('chat-1')).toBe(h.session)
    expect(h.events).not.toContain('dispose')
    expect(h.stateClears).toEqual([])
  })

  test('an external group counts as removed once the bot has left it', async () => {
    let events!: string[]
    const h = harness({
      disband: async (_sessionName, chatId) => {
        events.push('leave')
        return { chatId, disbanded: false, left: true }
      },
    })
    events = h.events
    h.sessions.set('chat-1', h.session)

    await expect(h.runtime.disbandTempSession('project*0821-1200', 'chat-1')).resolves.toEqual({ ok: true, left: true })
    expect(h.events).toEqual(['stop', 'leave', 'registry:delete:chat-1', 'dispose', 'state:clear'])
    expect(h.sessions.has('chat-1')).toBe(false)
    expect(h.stateClears).toEqual(['project*0821-1200'])
  })

  test('a local cleanup failure after the bot left still reports left, so the caller reports elsewhere', async () => {
    const h = harness({
      disband: async (_sessionName, chatId) => ({ chatId, disbanded: false, left: true }),
      clearState: () => { throw new Error('state file locked') },
    })
    h.sessions.set('chat-1', h.session)

    const result = await h.runtime.disbandTempSession('project*0821-1200', 'chat-1')

    expect(result).toEqual({
      ok: false,
      left: true,
      error: '机器人已退出外部临时群，但本地状态清理失败: state file locked',
    })
    expect(h.logs.some(line => line.startsWith('temp-session: local cleanup after disband failed'))).toBe(true)
  })

  test('a local cleanup failure after a real disband does not claim the bot left', async () => {
    const h = harness({ clearState: () => { throw new Error('state file locked') } })
    h.sessions.set('chat-1', h.session)

    const result = await h.runtime.disbandTempSession('project*0821-1200', 'chat-1')

    expect(result).toEqual({ ok: false, error: '临时群已确认解散，但本地状态清理失败: state file locked' })
  })

  test('a leave result for a different chat is still rejected and keeps local ownership', async () => {
    let events!: string[]
    const h = harness({
      disband: async () => {
        events.push('leave:other')
        return { chatId: 'chat-other', disbanded: false, left: true }
      },
    })
    events = h.events
    h.sessions.set('chat-1', h.session)

    const result = await h.runtime.disbandTempSession('project*0821-1200', 'chat-1')

    expect(result.ok).toBe(false)
    expect(result.left).toBeUndefined()
    expect(result.error).toContain('chat_id 不匹配')
    expect(result.error).toContain('仍保留')
    expect(h.events).toEqual(['stop', 'leave:other'])
    expect(h.sessions.get('chat-1')).toBe(h.session)
    expect(h.stateClears).toEqual([])
  })

  test('neither disbanded nor left is not a removal', async () => {
    const h = harness({ disband: async (_sessionName, chatId) => ({ chatId, disbanded: false, left: false }) })
    h.sessions.set('chat-1', h.session)

    const result = await h.runtime.disbandTempSession('project*0821-1200', 'chat-1')

    expect(result.ok).toBe(false)
    expect(result.error).toContain('未确认删除')
    expect(h.sessions.get('chat-1')).toBe(h.session)
    expect(h.stateClears).toEqual([])
  })

  test('treats an unconfirmed delete result as failure and preserves local ownership', async () => {
    let events!: string[]
    const h = harness({
      disband: async () => {
        events.push('delete:unconfirmed')
        return { chatId: null, disbanded: false }
      },
    })
    events = h.events
    h.sessions.set('chat-1', h.session)

    const result = await h.runtime.disbandTempSession('project*0821-1200', 'chat-1')

    expect(result.ok).toBe(false)
    expect(result.error).toContain('未确认删除')
    expect(h.events).toEqual(['stop', 'delete:unconfirmed'])
    expect(h.sessions.get('chat-1')).toBe(h.session)
    expect(h.stateClears).toEqual([])
  })
})

describe('sessionFor after a group rename', () => {
  function renameHarness() {
    const events: string[] = []
    class NamedSession implements TempSessionHandle {
      running = false
      readonly workDir: string
      constructor(readonly sessionName: string) { this.workDir = `/projects/${sessionName}` }
      isRunning(): boolean { return this.running }
      applyConversationRouting(): void {}
      async start(): Promise<boolean> { return true }
      async onUserMessage(): Promise<void> {}
      async startForked(): Promise<boolean> { return true }
      backendLabel(): string { return 'Codex' }
      async stop(): Promise<void> {}
      dispose(): void { events.push(`dispose:${this.sessionName}`) }
    }
    const sessions = new Map<string, NamedSession>()
    const bindings = new Map<string, string>([['foo', 'chat-1']])
    const runtime = createTempSessionRuntime({
      registry: sessions,
      createSession: (sessionName, chatId) => {
        events.push(`create:${sessionName}@${chatId}`)
        return new NamedSession(sessionName)
      },
      ensureChatForSession: async () => ({ chatId: 'chat-1', created: true, joined: true }),
      disbandChatForSessionExact: async () => ({ chatId: 'chat-1', disbanded: true }),
      chatIdForSession: name => bindings.get(name) ?? null,
      unbindSessionChat: name => { events.push(`unbind:${name}`); bindings.delete(name) },
      clearSessionConversationState: () => {},
      registerTempSessionLease: () => {},
      hasTempSessionLease: () => true,
      replaceTurnAnchors: () => {},
      postRequirement: async () => {},
      log: () => {},
    })
    return { runtime, sessions, bindings, events }
  }

  test('a stopped session is retired so the new name maps to its own project', () => {
    const { runtime, sessions, bindings, events } = renameHarness()
    const original = runtime.sessionFor('chat-1', 'foo')
    expect(runtime.sessionFor('chat-1', 'foo')).toBe(original)

    const renamed = runtime.sessionFor('chat-1', 'bar')
    expect(renamed).not.toBe(original)
    expect(renamed.sessionName).toBe('bar')
    expect(sessions.get('chat-1')).toBe(renamed)
    // The old name no longer points notifications at the renamed group.
    expect(bindings.has('foo')).toBe(false)
    expect(events).toEqual(['create:foo@chat-1', 'dispose:foo', 'unbind:foo', 'create:bar@chat-1'])
  })

  test('running work keeps its project and the conflict is reported instead of stopping it', () => {
    const { runtime, sessions, bindings, events } = renameHarness()
    const original = runtime.sessionFor('chat-1', 'foo')
    sessions.get('chat-1')!.running = true

    expect(() => runtime.sessionFor('chat-1', 'bar')).toThrow('原群名「foo」的会话仍在运行')
    expect(sessions.get('chat-1')).toBe(original)
    expect(bindings.get('foo')).toBe('chat-1')
    expect(events).toEqual(['create:foo@chat-1'])
    // Renaming back reaches the same session again, so it can be stopped normally.
    expect(runtime.sessionFor('chat-1', 'foo')).toBe(original)
  })

  test('a binding that already moved to another chat is left alone', () => {
    const { runtime, bindings, events } = renameHarness()
    runtime.sessionFor('chat-1', 'foo')
    bindings.set('foo', 'chat-2')
    runtime.sessionFor('chat-1', 'bar')
    expect(bindings.get('foo')).toBe('chat-2')
    expect(events).not.toContain('unbind:foo')
  })
})
