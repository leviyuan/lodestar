import { describe, expect, test } from 'bun:test'
import { PerKeyActor, createPerChatAdmission } from './card-action-runtime'
import {
  DaemonSessionRecovery, RestartContinuationQuotaWaitError, restartContinuationFailureText, type RecoverableSession,
} from './daemon-session-recovery'
import { drainDynamicWork } from './inflight-work'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function harness(initialNames: string[]) {
  let marker = [...initialNames]
  const writes: string[][] = []
  const logs: string[] = []
  const actor = new PerKeyActor()
  const sessions = new Map<string, RecoverableSession>()
  let shuttingDown = false
  const deps = {
    readMarker: () => [...marker],
    writeMarker: (names: string[]) => { marker = [...names]; writes.push([...names]) },
    sessions: () => sessions.values(),
    chatIdForSession: (name: string): string | null => `chat-${name}`,
    skipRestore: undefined as ConstructorParameters<typeof DaemonSessionRecovery>[0]['skipRestore'],
    sessionFor: (chatId: string, _name: string): RecoverableSession => {
      const session = sessions.get(chatId)
      if (!session) throw new Error(`missing test session ${chatId}`)
      return session
    },
    actor,
    isShuttingDown: () => shuttingDown,
    log: (message: string) => { logs.push(message) },
    logError: (event: string, _error: unknown) => { logs.push(event) },
    restartContinuation: undefined as ConstructorParameters<typeof DaemonSessionRecovery>[0]['restartContinuation'],
  }
  const recovery = new DaemonSessionRecovery(deps)
  return { deps, actor, sessions, recovery, writes, logs, marker: () => marker,
    shutdown: () => { shuttingDown = true; actor.close() } }
}

describe('daemon session recovery', () => {
  test('an empty temporary group is removed from the revival list before any Session or continuation is created', async () => {
    const h = harness(['proj*temp', 'proj'])
    const events: string[] = []
    h.deps.skipRestore = async (id, name) => {
      expect(id).toBe(`chat-${name}`)
      return name === 'proj*temp'
    }
    h.deps.sessionFor = (_chatId, name) => {
      events.push(name)
      const session = { sessionName: name, shouldRevive: () => true, restoreAfterDaemonRestart: async () => true }
      h.sessions.set(`chat-${name}`, session)
      return session
    }
    h.deps.restartContinuation = { chatId: 'chat-proj*temp', send: async () => { events.push('continue') } }
    h.recovery.load()
    await h.recovery.enqueue()
    h.recovery.freezeForShutdown()
    expect(events).toEqual(['proj'])
    expect(h.marker()).toEqual(['proj'])
    expect(h.logs).not.toContain('session.recovery.failed')
  })

  test('shutdown during a membership check neither starts a backend nor erases pending recovery', async () => {
    const h = harness(['temp'])
    const entered = deferred()
    const gate = deferred()
    h.deps.skipRestore = async () => { entered.resolve(); await gate.promise; return false }
    h.recovery.load()
    const revival = h.recovery.enqueue()
    await entered.promise
    h.shutdown()
    gate.resolve()
    await revival
    expect(h.marker()).toEqual(['temp'])
    expect(h.logs).not.toContain('session.recovery.failed')
  })

  test('a rebind during a group lookup preserves the intent and never starts in the old chat', async () => {
    const h = harness(['proj*temp'])
    h.deps.skipRestore = async () => {
      h.deps.chatIdForSession = () => 'replacement'
      return false
    }
    h.recovery.load()
    await h.recovery.enqueue()
    expect(h.marker()).toEqual(['proj*temp'])
    expect(h.logs).toContain('session.recovery.binding_changed')
    expect(h.logs).not.toContain('session.recovery.failed')
  })

  test('continues only the exact configured chat after restoration, before admitted messages, once per boot', async () => {
    const h = harness(['a', 'a-extra'])
    const restored = deferred()
    const restoreGate = deferred()
    const continuationEntered = deferred()
    const continuationGate = deferred()
    const events: string[] = []
    for (const name of ['a', 'a-extra']) {
      let alive = false
      h.sessions.set(`chat-${name}`, {
        sessionName: name,
        shouldRevive: () => alive,
        restoreAfterDaemonRestart: async () => {
          events.push(`restore-${name}`)
          if (name === 'a') {
            restored.resolve()
            await restoreGate.promise
          }
          alive = true
          events.push(`ready-${name}`)
          return true
        },
      })
    }
    h.deps.restartContinuation = {
      chatId: 'chat-a',
      send: async session => {
        expect(session).toBe(h.sessions.get('chat-a')!)
        events.push(`continue-${session.sessionName}`)
        continuationEntered.resolve()
        await continuationGate.promise
        events.push(`submitted-${session.sessionName}`)
      },
    }
    h.recovery.load()
    const revival = h.recovery.enqueue()
    expect(h.recovery.enqueue()).toBe(revival)
    const message = h.actor.enqueue('chat-a', async () => { events.push('message-a') })
    const other = h.actor.enqueue('chat-a-extra', async () => { events.push('message-a-extra') })
    await Promise.all([restored.promise, other])
    expect(events).toEqual(['restore-a', 'restore-a-extra', 'ready-a-extra', 'message-a-extra'])
    restoreGate.resolve()
    await continuationEntered.promise
    expect(events.slice(-2)).toEqual(['ready-a', 'continue-a'])
    expect(events).not.toContain('message-a')
    continuationGate.resolve()
    await Promise.all([revival, message])
    expect(events.slice(-4)).toEqual(['ready-a', 'continue-a', 'submitted-a', 'message-a'])
    await h.recovery.enqueue()
    expect(events.filter(event => event === 'continue-a')).toHaveLength(1)
    expect(h.marker().sort()).toEqual(['a', 'a-extra'])
    expect(h.logs.join('\n')).toContain('session.recovery.continuation_submitted')
  })

  test.each(['false', 'throw'] as const)('does not continue when restoration returns %s', async outcome => {
    const h = harness(['a'])
    let sends = 0
    h.sessions.set('chat-a', {
      sessionName: 'a', shouldRevive: () => true,
      restoreAfterDaemonRestart: async () => {
        if (outcome === 'throw') throw new Error('restore failed')
        return false
      },
    })
    h.deps.restartContinuation = { chatId: 'chat-a', send: async () => { sends++ } }
    h.recovery.load()
    await h.recovery.enqueue()
    expect(sends).toBe(0)
    expect(h.marker()).toEqual(['a'])
    expect(h.logs.join('\n')).not.toContain('session.recovery.continuation')
  })

  test('does not continue when shutdown begins during restoration', async () => {
    const h = harness(['a'])
    const entered = deferred()
    const gate = deferred()
    let sends = 0
    h.sessions.set('chat-a', {
      sessionName: 'a', shouldRevive: () => true,
      restoreAfterDaemonRestart: async () => { entered.resolve(); await gate.promise; return true },
    })
    h.deps.restartContinuation = { chatId: 'chat-a', send: async () => { sends++ } }
    h.recovery.load()
    const revival = h.recovery.enqueue()
    await entered.promise
    h.shutdown()
    gate.resolve()
    await revival
    expect(sends).toBe(0)
    expect(h.marker()).toEqual(['a'])
  })

  test('continuation failure keeps successful restoration durable and never retries aliases or enqueue', async () => {
    const h = harness(['a', 'alias'])
    let sends = 0
    h.deps.chatIdForSession = () => 'chat-a'
    h.sessions.set('chat-a', {
      sessionName: 'a', shouldRevive: () => true,
      restoreAfterDaemonRestart: async () => true,
    })
    h.deps.restartContinuation = {
      chatId: 'chat-a', send: async () => { sends++; throw new Error('submission unknown') },
    }
    h.recovery.load()
    await h.recovery.enqueue()
    await h.recovery.enqueue()
    expect(sends).toBe(1)
    expect(h.marker()).toEqual(['a'])
    expect(h.logs.join('\n')).toContain('session.recovery.finished')
    expect(h.logs.join('\n')).toContain('session.recovery.continuation_failed')
    expect(h.logs.join('\n')).not.toContain('session.recovery.failed')
    expect(h.logs.join('\n')).not.toContain('alias')
  })

  test('the group notice says plainly that every Codex account waits for quota; other reasons stay verbatim', () => {
    expect(restartContinuationFailureText(new RestartContinuationQuotaWaitError()))
      .toBe('⚠️ 重启后未自动续接：所有 Codex 账号额度暂时用尽，额度恢复后在本群发一条消息即可在原会话继续。')
    expect(restartContinuationFailureText(new Error('原会话尚未恢复为空闲可用状态，未发送自动续接请求')))
      .toBe('⚠️ 重启自动续接失败：原会话尚未恢复为空闲可用状态，未发送自动续接请求')
    expect(restartContinuationFailureText('submission unknown')).toBe('⚠️ 重启自动续接失败：submission unknown')
  })

  test('an interrupted early boot and a second restart preserve every unreadied session', async () => {
    const h = harness(['a', 'b'])
    h.recovery.load()
    h.shutdown()
    // Agent updates/model loading have not constructed any Session yet.
    await h.recovery.enqueue()
    h.recovery.freezeForShutdown()
    h.recovery.persist()
    expect(h.marker()).toEqual(['a', 'b'])
    const second = new DaemonSessionRecovery(h.deps)
    second.load()
    second.persist()
    expect(h.marker()).toEqual(['a', 'b'])
  })

  test('reserves recovery before messages/actions, keeps receipt time, and allows other chats to progress', async () => {
    const h = harness(['a', 'b', 'a'])
    const gate = deferred()
    const events: string[] = []
    for (const name of ['a', 'b']) {
      let alive = false
      h.sessions.set(`chat-${name}`, {
        sessionName: name,
        shouldRevive: () => alive,
        restoreAfterDaemonRestart: async () => {
          events.push(`restore-${name}`)
          if (name === 'a') await gate.promise
          alive = true
          events.push(`ready-${name}`)
          return true
        },
      })
    }
    h.recovery.load()
    const revival = h.recovery.enqueue()
    expect(h.recovery.enqueue()).toBe(revival)
    let now = 1_000
    const admission = createPerChatAdmission<string>({
      actor: h.actor, key: name => `chat-${name}`, now: () => now,
      execute: async (name, receivedAt) => {
        expect(receivedAt).toBe(1_000)
        expect(h.sessions.get(`chat-${name}`)!.shouldRevive()).toBe(true)
        events.push(`message-${name}`)
      },
    })
    const a = admission.accept('a')
    if (!a.accepted) throw new Error(a.reason)
    const action = h.actor.enqueue('chat-a', async () => { events.push('action-a') })
    const b = admission.accept('b')
    if (!b.accepted) throw new Error(b.reason)
    await b.completion
    expect(events).toEqual(['restore-a', 'restore-b', 'ready-b', 'message-b'])
    expect([...h.actor.pending()]).not.toHaveLength(0)
    // More than the 30s stale-message threshold passes in the queue.
    now = 601_000
    gate.resolve()
    await Promise.all([revival, a.completion, action])
    expect(events).toEqual(['restore-a', 'restore-b', 'ready-b', 'message-b', 'ready-a', 'message-a', 'action-a'])
    expect(h.marker().sort()).toEqual(['a', 'b'])
  })

  test('shutdown drains an active recovery and skips unstarted recoveries without losing their intent', async () => {
    const h = harness(['a', 'b'])
    const gate = deferred()
    const entered = deferred()
    let restores = 0
    let alive = false
    h.sessions.set('chat-a', {
      sessionName: 'a', shouldRevive: () => alive,
      restoreAfterDaemonRestart: async () => {
        restores++
        entered.resolve()
        await gate.promise
        alive = true
        return true
      },
    })
    const blockB = deferred()
    const blocker = h.actor.enqueue('chat-b', () => blockB.promise)
    h.recovery.load()
    const revival = h.recovery.enqueue()
    await entered.promise
    h.shutdown()
    let drained = false
    const drain = drainDynamicWork(() => h.actor.pending()).then(() => { drained = true })
    await Promise.resolve()
    expect(drained).toBe(false)
    blockB.resolve()
    gate.resolve()
    await Promise.all([revival, blocker, drain])
    expect(restores).toBe(1)
    h.recovery.freezeForShutdown()
    alive = false
    h.recovery.persist()
    expect(h.marker().sort()).toEqual(['a', 'b'])
  })

  test('an admitted user kill takes effect before the snapshot; daemon teardown never overwrites it', async () => {
    const h = harness([])
    let a = true
    let b = true
    for (const name of ['a', 'b']) h.sessions.set(`chat-${name}`, {
      sessionName: name, shouldRevive: () => name === 'a' ? a : b,
      restoreAfterDaemonRestart: async () => { throw new Error('not a revival') },
    })
    h.recovery.load()
    const userKill = h.actor.enqueue('chat-a', async () => { a = false; h.recovery.persist() })
    h.shutdown()
    h.recovery.persist()
    await drainDynamicWork(() => h.actor.pending())
    await userKill
    h.recovery.freezeForShutdown()
    const beforeTeardown = h.writes.length
    b = false
    h.recovery.persist()
    h.recovery.persist()
    expect(h.writes.slice(beforeTeardown)).toEqual([['b'], ['b']])
  })

  test('failed recovery remains durable until the user explicitly stops or starts that session', async () => {
    const h = harness(['a'])
    let required = false
    h.sessions.set('chat-a', {
      sessionName: 'a', shouldRevive: () => required,
      restoreAfterDaemonRestart: async () => { required = true; throw new Error('resume unavailable') },
    })
    h.recovery.load()
    await h.recovery.enqueue()
    expect(h.marker()).toEqual(['a'])
    expect(h.logs.join('\n')).toContain('session.recovery.failed')
    required = false
    h.recovery.persist()
    expect(h.marker()).toEqual([])
  })

  test('missing chat bindings or a failing Session constructor do not erase unattempted recovery', async () => {
    const h = harness(['missing-chat', 'broken-session'])
    h.deps.chatIdForSession = name => name === 'missing-chat' ? null : 'chat-broken'
    h.deps.sessionFor = () => { throw new Error('invalid saved model') }
    h.recovery.load()
    await h.recovery.enqueue()
    expect(h.marker()).toEqual(['missing-chat', 'broken-session'])
    expect(h.logs.join('\n')).toContain('session.recovery.binding_missing')
    expect(h.logs.join('\n')).toContain('session.recovery.failed')
  })

  test('marker read/write errors surface and an unread marker is never replaced by cleanup', () => {
    const h = harness(['saved'])
    h.deps.readMarker = () => { throw new Error('marker EACCES') }
    expect(() => h.recovery.load()).toThrow('marker EACCES')
    h.recovery.freezeForShutdown()
    h.recovery.persist()
    expect(h.writes).toEqual([])
    expect(h.marker()).toEqual(['saved'])
    const writable = harness(['saved'])
    writable.recovery.load()
    writable.deps.writeMarker = () => { throw new Error('marker ENOSPC') }
    expect(() => writable.recovery.freezeForShutdown()).toThrow('marker ENOSPC')
  })

  test('a chat discovered after boot inherits its pending recovery and can explicitly cancel it', async () => {
    const h = harness(['late'])
    h.deps.chatIdForSession = () => null
    h.recovery.load()
    await h.recovery.enqueue()
    let required = false
    const session = {
      sessionName: 'late',
      requireDaemonRestore: () => { required = true },
      shouldRevive: () => required,
      restoreAfterDaemonRestart: async () => true,
    }
    h.recovery.transferPending(session)
    h.sessions.set('late-chat', session)
    expect(required).toBe(true)
    h.recovery.persist()
    expect(h.marker()).toEqual(['late'])
    required = false
    h.recovery.persist()
    expect(h.marker()).toEqual([])
    h.recovery.transferPending(session)
    expect(required).toBe(false)
  })
})
