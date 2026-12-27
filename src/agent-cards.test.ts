import { describe, expect, test } from 'bun:test'
import { AgentCards, type AgentCardsDeps } from './agent-cards'
import { agentRunElementId } from './cards/agents'
import type { AgentRunSnapshot } from './agent-run-types'
import type { CardWriteResult } from './cardkit'
import { withChatMessageOrder } from './chat-message-order'
import type { BgTaskEntry } from './cards/background'

function run(id: string, chatId = 'chat'): AgentRunSnapshot {
  return {
    runId: id, chatId, sessionName: chatId, workDir: '/repo', description: `检查 ${id}`, prompt: '完整任务内容',
    depth: 0, status: 'running', createdAt: '2026-09-13T00:00:00Z', workers: [{
      identityId: 'same-agent', identityName: 'Agent A', tokenSourceId: 'glm', provider: 'claude',
      model: 'model', effort: 'max', status: 'running', output: '', steps: [],
    }],
  }
}

function terminal(value: AgentRunSnapshot): void {
  value.status = 'completed'
  value.workers[0]!.status = 'completed'
  value.workers[0]!.output = `结果 ${value.runId}`
}

function background(id: string, type: BgTaskEntry['type'] = 'shell'): BgTaskEntry {
  return { id, type, description: `检查 ${id}`, status: 'running', startedAt: Date.now(), steps: [] }
}

function failure(code: number, message = 'card over max size'): CardWriteResult {
  return { landed: false, failure: { cardId: 'card', operation: 'write', code, message } }
}

function harness() {
  const tails = new Map<string, string>()
  const sent: Array<{ messageId: string; chatId: string; card: any }> = []
  const elements = new Map<string, Map<string, any>>()
  const settings = new Map<string, any>()
  const disposed = new Set<string>()
  const deps: AgentCardsDeps = {
    async sendCard(chatId, card) {
      const messageId = `message-${sent.length + 1}`
      sent.push({ messageId, chatId, card: structuredClone(card) })
      tails.set(chatId, messageId)
      elements.set(messageId, new Map((card as any).body.elements.map((e: any) => [e.element_id, structuredClone(e)])))
      return messageId
    },
    getChatTailMessageId: async chatId => tails.get(chatId) ?? null,
    convertMessageToCard: async id => id,
    recordCardCreated: () => {},
    getElementCount: id => elements.get(id)!.size,
    async addElementResult(id, element) {
      expect(disposed.has(id)).toBe(false)
      const key = (element as any).element_id
      expect(elements.get(id)!.has(key)).toBe(false)
      elements.get(id)!.set(key, structuredClone(element))
      return { landed: true }
    },
    async replaceElementResult(id, key, element) {
      expect(disposed.has(id)).toBe(false)
      expect(elements.get(id)!.has(key)).toBe(true)
      elements.get(id)!.set(key, structuredClone(element))
      return { landed: true }
    },
    async deleteElementChecked(id, key) { return elements.get(id)!.delete(key) },
    cancelSummary: () => {},
    async patchSettingsChecked(id, value) {
      expect(disposed.has(id)).toBe(false)
      settings.set(id, structuredClone(value))
      return true
    },
    async dispose(id) { disposed.add(id) },
  }
  const cards = new AgentCards(deps)
  return { cards, deps, tails, sent, elements, settings, disposed }
}

describe('shared delegation card lifecycle', () => {
  test('settings rejections keep their code and request id in the presentation error', async () => {
    const h = harness()
    const a = run('settings-details')
    await h.cards.add(a)
    h.deps.patchSettingsChecked = async (cardId, _settings, onFailure) => {
      onFailure?.({ cardId, operation: 'patchSettings', code: 300317, logId: 'settings-request-id', message: 'sequence number compare failed' })
      return false
    }
    terminal(a)
    await expect(h.cards.update(a, true)).rejects.toThrow('code=300317 message=sequence number compare failed log_id=settings-request-id')
    expect(h.disposed.size).toBe(0)
  })

  test('delegated runs, native children and background jobs share one collapsed card', async () => {
    const h = harness()
    const delegated = run('delegated')
    const child = background('native-child', 'subagent')
    const shell = background('build')
    await Promise.all([
      h.cards.add(delegated),
      h.cards.syncBackground('chat', 'session', [child, shell]),
    ])
    expect(h.sent).toHaveLength(1)
    const rows = [...h.elements.get('message-1')!.values()]
    expect(rows).toHaveLength(3)
    expect(rows.every(row => row.tag === 'collapsible_panel' && row.expanded === false)).toBe(true)
    expect(h.settings.get('message-1').config.summary.content).toBe('3项进行中')
    const completedChild = { ...child, status: 'completed' as const, summary: '子任务已完成', endTime: Date.now() }
    await h.cards.syncBackground('chat', 'session', [completedChild, shell])
    terminal(delegated)
    await h.cards.update(delegated, true)
    expect(h.settings.get('message-1').config.streaming_mode).toBe(true)
    expect(h.settings.get('message-1').config.summary.content).toBe('⏳1')
    const failedShell = { ...shell, status: 'failed' as const, error: '构建失败', endTime: Date.now() }
    await h.cards.syncBackground('chat', 'session', [completedChild, failedShell])
    expect(h.settings.get('message-1').config.streaming_mode).toBe(false)
    expect(h.settings.get('message-1').config.summary.content).toBe('❌ 1失败·2完成')
    expect(JSON.stringify([...h.elements.get('message-1')!.values()])).toContain('构建失败')
  })

  test('late SDK task ids keep one row; native follow-ups retain the previous result', async () => {
    const h = harness()
    const child = { ...background('tool-id', 'subagent'), toolUseId: 'tool-id' }
    await h.cards.syncBackground('chat', 'session', [child])
    const bound = { ...child, id: 'sdk-task-id' }
    await h.cards.syncBackground('chat', 'session', [bound])
    expect(h.elements.get('message-1')!.size).toBe(1)
    const completed = { ...bound, status: 'completed' as const, summary: '上一轮结果' }
    await h.cards.syncBackground('chat', 'session', [completed])
    await h.cards.syncBackground('chat', 'session', [{ ...bound, startedAt: Date.now() + 1000 }])
    expect(h.sent).toHaveLength(1)
    expect(h.elements.get('message-1')!.size).toBe(2)
    expect(JSON.stringify([...h.elements.get('message-1')!.values()])).toContain('上一轮结果')
    expect(h.settings.get('message-1').config.streaming_mode).toBe(true)
  })

  test('process owners and delegated run ids cannot collide with native task ids', async () => {
    const h = harness()
    await h.cards.add(run('same-id'))
    await h.cards.syncBackground('chat', 'process-a', [background('same-id')])
    await h.cards.syncBackground('chat', 'process-b', [background('same-id')])
    expect(h.sent).toHaveLength(1)
    expect(h.elements.get('message-1')!.size).toBe(3)
    expect([...h.elements.get('message-1')!.keys()].every(id => /^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(id))).toBe(true)
  })

  test('unchanged snapshots do not write; new messages clear unfinished rows into a tail card', async () => {
    const h = harness()
    const child = background('child', 'subagent')
    const shell = background('shell')
    await h.cards.syncBackground('chat', 'session', [child, shell])
    const replace = h.deps.replaceElementResult
    h.deps.replaceElementResult = async () => { throw new Error('unexpected unchanged write') }
    await h.cards.syncBackground('chat', 'session', [child, shell])
    h.deps.replaceElementResult = replace
    h.tails.set('chat', 'new-user-message')
    await h.cards.add(run('later-delegation'))
    // 旧卡只剩一句迁移说明，两个运行中的任务随新委派一起落到新卡。
    expect(h.sent).toHaveLength(2)
    expect(h.elements.get('message-1')!.size).toBe(1)
    expect(JSON.stringify([...h.elements.get('message-1')!.values()])).toContain('迁至')
    expect(h.elements.get('message-2')!.size).toBe(3)
    const completed = [child, shell].map(task => ({ ...task, status: 'completed' as const }))
    await h.cards.syncBackground('chat', 'session', completed)
    expect(h.disposed.has('message-1')).toBe(true)
    expect(h.disposed.has('message-2')).toBe(false)
    expect(h.elements.get('message-2')!.size).toBe(3)
    await h.cards.syncBackground('chat', 'session', completed)
    expect(h.sent).toHaveLength(2)
  })

  test('a rejected settings update retries its existing native row without duplication', async () => {
    const h = harness()
    await h.cards.add(run('delegated'))
    const child = background('child', 'subagent')
    const patch = h.deps.patchSettingsChecked
    h.deps.patchSettingsChecked = async () => false
    await expect(h.cards.syncBackground('chat', 'session', [child])).rejects.toThrow('settings update MISS')
    h.deps.patchSettingsChecked = patch
    await h.cards.syncBackground('chat', 'session', [child])
    expect(h.sent).toHaveLength(1)
    expect(h.elements.get('message-1')!.size).toBe(2)
  })

  test('background progress failures leave the last confirmed snapshot and remain retryable', async () => {
    const h = harness()
    const child = background('child', 'subagent')
    await h.cards.syncBackground('chat', 'session', [child])
    const progress = {
      ...child, lastToolName: 'Read', usage: { total_tokens: 100, tool_uses: 1, duration_ms: 1000 },
      steps: [{ toolUseId: 'read', tool: 'Read', brief: '读取任务文件' }],
    }
    const replace = h.deps.replaceElementResult
    let attempts = 0
    h.deps.replaceElementResult = async (...args) => ++attempts === 1
      ? failure(300317, 'progress sequence rejected') : replace(...args)
    await h.cards.syncBackground('chat', 'session', [progress])
    expect(attempts).toBe(1)
    expect(JSON.stringify([...h.elements.get('message-1')!.values()])).not.toContain('读取任务文件')
    await h.cards.syncBackground('chat', 'session', [progress])
    expect(attempts).toBe(2)
    expect(JSON.stringify([...h.elements.get('message-1')!.values()])).toContain('读取任务文件')
    await h.cards.syncBackground('chat', 'session', [progress])
    expect(attempts).toBe(2)
    await h.cards.syncBackground('chat', 'session', [{ ...progress, status: 'completed', summary: '任务结果' }])
    expect(h.settings.get('message-1').config.streaming_mode).toBe(false)
    expect(JSON.stringify([...h.elements.get('message-1')!.values()])).toContain('任务结果')
  })

  test('a mixed background batch still reports terminal failures', async () => {
    const h = harness()
    const progress = background('progress'), terminal = background('terminal')
    await h.cards.syncBackground('chat', 'session', [progress, terminal])
    let attempts = 0
    h.deps.replaceElementResult = async () => failure(300317, ++attempts === 1 ? 'progress rejected' : 'terminal rejected')
    const error = await h.cards.syncBackground('chat', 'session', [
      { ...progress, lastToolName: 'Read' }, { ...terminal, status: 'completed', summary: '任务结果' },
    ]).catch(error => error)
    expect(error).toBeInstanceOf(AggregateError)
    expect(error.errors).toHaveLength(1)
    expect(String(error)).toContain('terminal rejected')
    expect(String(error)).not.toContain('progress rejected')
  })

  test('background progress never suppresses settings failures or their pending retries', async () => {
    const h = harness()
    const child = background('child', 'subagent')
    await h.cards.syncBackground('chat', 'session', [child])
    const patch = h.deps.patchSettingsChecked
    h.deps.patchSettingsChecked = async (cardId, _settings, onFailure) => {
      onFailure?.({ cardId, operation: 'patchSettings', code: 300317, logId: 'progress-settings', message: 'settings rejected' })
      return false
    }
    const progress = { ...child, lastToolName: 'Read' }
    await expect(h.cards.syncBackground('chat', 'session', [progress]))
      .rejects.toThrow('settings update MISS: code=300317 message=settings rejected log_id=progress-settings')
    const replace = h.deps.replaceElementResult
    h.deps.replaceElementResult = async () => failure(300317, 'pending settings row rejected')
    await expect(h.cards.syncBackground('chat', 'session', [progress])).rejects.toThrow('pending settings row rejected')
    h.deps.replaceElementResult = replace
    h.deps.patchSettingsChecked = patch
    await h.cards.syncBackground('chat', 'session', [progress])
    expect(h.settings.get('message-1').config.streaming_mode).toBe(true)
  })

  test('first background rows and meaningful changes retain write failures', async () => {
    const h = harness()
    await h.cards.add(run('delegated'))
    h.deps.addElementResult = async () => failure(300317, 'first row rejected')
    await expect(h.cards.syncBackground('chat', 'session', [background('first')])).rejects.toThrow('first row rejected')

    const changes: Partial<BgTaskEntry>[] = [
      { status: 'paused' }, { status: 'pending' }, { status: 'completed' },
      { id: 'sdk-id' }, { type: 'subagent' }, { description: '新任务说明' }, { prompt: '任务正文' },
      { startedAt: 1 }, { error: '后台错误' }, { summary: '任务结果' },
    ]
    for (const change of changes) {
      const next = harness()
      const child = { ...background('child'), displayId: 'stable' }
      await next.cards.syncBackground('chat', 'session', [child])
      next.deps.replaceElementResult = async () => failure(300317, 'meaningful update rejected')
      await expect(next.cards.syncBackground('chat', 'session', [{ ...child, ...change }]))
        .rejects.toThrow('meaningful update rejected')
    }
  })

  test('delegated tasks needing input still report row write failures', async () => {
    const h = harness()
    const delegated = run('question')
    await h.cards.add(delegated)
    delegated.status = 'needs_input'
    h.deps.replaceElementResult = async () => failure(300317, 'question row rejected')
    await expect(h.cards.update(delegated, false, true)).rejects.toThrow('question row rejected')
  })

  test('delegated progress is quiet only for unchanged confirmed task state', async () => {
    const h = harness()
    const delegated = run('progress')
    await h.cards.add(delegated)
    delegated.workers[0]!.steps.push({ at: '2026-09-13T00:00:01Z', phase: 'started', tool: 'Read', detail: '读取任务文件' })
    const replace = h.deps.replaceElementResult
    h.deps.replaceElementResult = async () => failure(300317, 'progress rejected')
    await h.cards.update(delegated, false, true)
    expect(JSON.stringify([...h.elements.get('message-1')!.values()])).not.toContain('读取任务文件')
    h.deps.replaceElementResult = replace
    await h.cards.update(delegated, false, true)
    expect(JSON.stringify([...h.elements.get('message-1')!.values()])).toContain('读取任务文件')
    terminal(delegated)
    await h.cards.update(delegated, true)
    expect(h.settings.get('message-1').config.streaming_mode).toBe(false)
  })

  test('delegated progress cannot hide another worker input, output or status change', async () => {
    for (const change of [{ pendingInput: { requestId: 'question', questions: [] } }, { output: '新结果' }, { status: 'needs_input' as const }]) {
      const h = harness()
      const delegated = run('multi-worker')
      delegated.workers.push({ ...delegated.workers[0]!, identityId: 'second-agent', identityName: 'Agent B', steps: [] })
      await h.cards.add(delegated)
      Object.assign(delegated.workers[1]!, change)
      // The aggregate status can still be running when another worker changes.
      expect(delegated.status).toBe('running')
      h.deps.replaceElementResult = async () => failure(300317, 'worker change rejected')
      await expect(h.cards.update(delegated, false, true)).rejects.toThrow('worker change rejected')
    }
  })

  test('delegated progress retains settings errors and cannot conceal failed settings retries', async () => {
    const h = harness()
    const delegated = run('settings')
    await h.cards.add(delegated)
    h.deps.patchSettingsChecked = async () => false
    await expect(h.cards.update(delegated, false, true)).rejects.toThrow('settings update MISS')
    h.deps.replaceElementResult = async () => failure(300317, 'pending settings row rejected')
    await expect(h.cards.update(delegated, false, true)).rejects.toThrow('pending settings row rejected')
  })

  test('background progress keeps capacity and migration cleanup failures visible', async () => {
    const h = harness()
    const child = background('child')
    await h.cards.syncBackground('chat', 'session', [child])
    h.deps.replaceElementResult = async () => failure(200860)
    const progress = { ...child, lastToolName: 'Read' }
    await expect(h.cards.syncBackground('chat', 'session', [progress])).rejects.toThrow('card over max size')
    await h.cards.add(run('delegated'))
    h.deps.deleteElementChecked = async () => false
    await expect(h.cards.syncBackground('chat', 'session', [progress])).rejects.toThrow('moved task row deletion MISS')
    expect(h.sent).toHaveLength(2)
  })

  test('native follow-up preserves a result whose terminal settings failed', async () => {
    const h = harness()
    const child = background('child', 'subagent')
    await h.cards.syncBackground('chat', 'session', [child])
    const patch = h.deps.patchSettingsChecked
    h.deps.patchSettingsChecked = async () => false
    await expect(h.cards.syncBackground('chat', 'session', [{ ...child, status: 'completed', summary: '已完成的结果' }]))
      .rejects.toThrow('settings update MISS')
    h.deps.patchSettingsChecked = patch
    await h.cards.syncBackground('chat', 'session', [{ ...child, description: '继续检查', startedAt: child.startedAt + 1000 }])
    expect(h.elements.get('message-1')!.size).toBe(2)
    expect(h.settings.get('message-1').config.streaming_mode).toBe(true)
    expect(JSON.stringify([...h.elements.get('message-1')!.values()])).toContain('已完成的结果')
  })

  test('native terminal corrections and byte-capacity rotation preserve other delegated work', async () => {
    const h = harness()
    const delegated = run('delegated')
    const child = background('child', 'subagent')
    await h.cards.add(delegated)
    await h.cards.syncBackground('chat', 'session', [child])
    const complete = { ...child, status: 'completed' as const, summary: '结果' }
    await h.cards.syncBackground('chat', 'session', [complete])
    const replace = h.deps.replaceElementResult
    h.deps.replaceElementResult = async (id, key, element) => id === 'message-1' && key.startsWith('bg_')
      ? failure(200860) : replace(id, key, element)
    await h.cards.syncBackground('chat', 'session', [{ ...complete, status: 'failed', error: '原生终态纠正' }])
    expect(h.sent).toHaveLength(2)
    expect(h.elements.get('message-1')!.size).toBe(1)
    expect(h.settings.get('message-1').config.streaming_mode).toBe(true)
    expect(JSON.stringify([...h.elements.get('message-2')!.values()])).toContain('原生终态纠正')
    terminal(delegated)
    await h.cards.update(delegated, true)
    expect(h.disposed.has('message-1')).toBe(true)
  })

  test('late tool ownership preserves the stable task row', async () => {
    const h = harness()
    const child = { ...background('sdk-id', 'subagent'), displayId: 'sdk-id' }
    await h.cards.syncBackground('chat', 'session', [child])
    await h.cards.syncBackground('chat', 'session', [{ ...child, toolUseId: 'late-tool' }])
    expect(h.sent).toHaveLength(1)
    expect(h.elements.get('message-1')!.size).toBe(1)
  })

  test('capacity rotation can correct an entirely completed shared card before disposing it', async () => {
    const h = harness()
    const first = { ...background('first'), status: 'completed' as const }
    const second = { ...background('second'), status: 'completed' as const }
    await h.cards.syncBackground('chat', 'session', [first, second])
    const replace = h.deps.replaceElementResult
    h.deps.replaceElementResult = async (id, key, element) => id === 'message-1'
      ? failure(200860) : replace(id, key, element)
    const remove = h.deps.deleteElementChecked
    h.deps.deleteElementChecked = async (id, key) => {
      expect(h.disposed.has(id)).toBe(false)
      return remove(id, key)
    }
    await h.cards.syncBackground('chat', 'session', [{ ...first, status: 'failed', error: '原生失败结果' }, second])
    expect(h.sent).toHaveLength(2)
    expect(h.disposed.has('message-1')).toBe(true)
    expect(h.settings.get('message-2').config.streaming_mode).toBe(false)
  })

  test('concurrent calls append unique rows and only the last task closes streaming', async () => {
    const h = harness()
    const a = run('a'), b = run('b')
    await Promise.all([h.cards.add(a), h.cards.add(b)])
    expect(h.sent).toHaveLength(1)
    expect(a.cardMessageId).toBe(b.cardMessageId)
    expect(h.elements.get('message-1')!.size).toBe(2)
    terminal(a)
    await h.cards.update(a, true)
    expect(h.settings.get('message-1').config.streaming_mode).toBe(true)
    expect(h.disposed.size).toBe(0)
    terminal(b)
    await h.cards.update(b, true)
    expect(h.settings.get('message-1').config.streaming_mode).toBe(false)
    expect(h.disposed.size).toBe(0)
    const replace = h.deps.replaceElementResult
    h.deps.replaceElementResult = async () => { throw new Error('late write after completion') }
    await h.cards.update(a)
    await h.cards.update(b, true)
    h.deps.replaceElementResult = replace
    const c = run('follow-up')
    await h.cards.add(c)
    expect(h.sent).toHaveLength(1)
    expect(h.settings.get('message-1').config.streaming_mode).toBe(true)
    expect(h.elements.get('message-1')!.size).toBe(3)
  })

  test('new main cards and user messages move unfinished work to the tail', async () => {
    const h = harness()
    const a = run('a'), b = run('b'), c = run('c')
    await h.cards.add(a)
    h.tails.set('chat', 'main-conversation-card')
    await h.cards.add(b)
    expect(h.sent).toHaveLength(2)
    // a 从旧卡清走，和 b 一起落在末尾新卡；旧卡只留迁移说明。
    expect(h.elements.get('message-1')!.size).toBe(1)
    expect(h.elements.get('message-2')!.has(agentRunElementId('a'))).toBe(true)
    expect(h.elements.get('message-2')!.has(agentRunElementId('b'))).toBe(true)
    terminal(a)
    await h.cards.update(a, true)
    expect(h.elements.get('message-2')!.get(agentRunElementId('a')).header.title.content).toContain('完成')
    expect(h.disposed.has('message-1')).toBe(true)
    expect(h.disposed.has('message-2')).toBe(false)
    h.tails.set('chat', 'user-message')
    await h.cards.add(c)
    expect(h.sent).toHaveLength(3)
    expect(c.cardMessageId).toBe('message-3')
    // b 仍在运行，跟着 c 搬到最新卡；a 已完成，留在上一张卡作为历史。
    expect(h.elements.get('message-3')!.has(agentRunElementId('b'))).toBe(true)
    expect(h.elements.get('message-3')!.has(agentRunElementId('c'))).toBe(true)
    expect(h.elements.get('message-2')!.has(agentRunElementId('a'))).toBe(true)
    expect(h.elements.get('message-2')!.has(agentRunElementId('b'))).toBe(false)
  })

  test('prepareNewCard keeps completed history and rebuildTailCard restores unfinished rows at the tail', async () => {
    const h = harness()
    const done = background('done', 'subagent')
    const running = background('running', 'subagent')
    await h.cards.syncBackground('chat', 'session', [done, running])
    await h.cards.syncBackground('chat', 'session', [
      { ...done, status: 'completed' as const, summary: '子任务完成' }, running,
    ])
    await h.cards.prepareNewCard('chat')
    expect(h.elements.get('message-1')!.size).toBe(1)
    expect(JSON.stringify([...h.elements.get('message-1')!.values()])).toContain('子任务完成')
    expect(JSON.stringify([...h.elements.get('message-1')!.values()])).not.toContain('检查 running')
    expect(h.settings.get('message-1').config.streaming_mode).toBe(false)
    h.tails.set('chat', 'main-card')
    await h.cards.rebuildTailCard('chat')
    expect(h.sent).toHaveLength(2)
    expect(h.sent[1]!.card.body.elements).toHaveLength(1)
    expect(JSON.stringify(h.sent[1]!.card)).toContain('检查 running')
  })

  test('a detached row keeps its newest progress until the tail card is rebuilt', async () => {
    const h = harness()
    await h.cards.add(run('moving'))
    await h.cards.prepareNewCard('chat')
    const latest = run('moving')
    latest.workers[0]!.steps.push({ at: '2026-09-13T00:00:01Z', phase: 'started', tool: 'Read', detail: '读取新文件' })
    await h.cards.update(latest)
    h.tails.set('chat', 'main-card')
    await h.cards.rebuildTailCard('chat')
    expect(h.sent).toHaveLength(2)
    expect(JSON.stringify(h.sent[1]!.card)).toContain('读取新文件')
  })

  test('a failed rebuild keeps unfinished rows pending for the next sync', async () => {
    const h = harness()
    await h.cards.add(run('pending'))
    await h.cards.prepareNewCard('chat')
    const send = h.deps.sendCard
    h.deps.sendCard = async () => null
    h.tails.set('chat', 'main-card')
    await expect(h.cards.rebuildTailCard('chat')).rejects.toThrow('agent card creation failed')
    expect(h.sent).toHaveLength(1)
    h.deps.sendCard = send
    await h.cards.syncBackground('chat', 'session', [background('new')])
    expect(h.sent).toHaveLength(2)
    expect(h.sent[1]!.card.body.elements).toHaveLength(1)
    const rebuilt = JSON.stringify([...h.elements.get('message-2')!.values()])
    expect(rebuilt).toContain('检查 pending')
    expect(rebuilt).toContain('检查 new')
  })

  test('serializes main sends with the tail-read and append transaction', async () => {
    const h = harness()
    const a = run('a'), b = run('b'), c = run('c')
    await h.cards.add(a)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const getTail = h.deps.getChatTailMessageId
    h.deps.getChatTailMessageId = async chat => { await gate; return getTail(chat) }
    const append = h.cards.add(b)
    let mainSent = false
    const main = withChatMessageOrder('chat', async () => {
      mainSent = true
      h.tails.set('chat', 'main-card')
    })
    await Promise.resolve()
    expect(mainSent).toBe(false)
    release()
    await Promise.all([append, main])
    expect(b.cardMessageId).toBe('message-1')
    await h.cards.add(c)
    expect(c.cardMessageId).toBe('message-2')
  })

  test('groups from different chats remain independent', async () => {
    const h = harness()
    const a = run('a', 'chat-a'), b = run('b', 'chat-b')
    await Promise.all([h.cards.add(a), h.cards.add(b)])
    expect(h.sent).toHaveLength(2)
    expect(a.cardMessageId).not.toBe(b.cardMessageId)
  })

  test('rotates at the row limit and on a confirmed byte-capacity failure', async () => {
    const h = harness()
    for (let i = 0; i < 51; i++) await h.cards.add(run(String(i)))
    expect(h.sent).toHaveLength(2)
    expect(h.elements.get('message-1')!.size).toBe(50)
    h.deps.addElementResult = async () => failure(200860)
    await h.cards.add(run('bytes'))
    expect(h.sent).toHaveLength(3)
  })

  test('moves a growing result when its shared card fills, without losing other workers', async () => {
    const h = harness()
    const a = run('a'), b = run('b')
    await h.cards.add(a)
    await h.cards.add(b)
    const replace = h.deps.replaceElementResult
    h.deps.replaceElementResult = async (id, key, element) => id === 'message-1' && key === agentRunElementId('a')
      ? failure(200860) : replace(id, key, element)
    terminal(a)
    await h.cards.update(a, true)
    expect(a.cardMessageId).toBe('message-2')
    expect(h.elements.get('message-1')!.has(agentRunElementId('a'))).toBe(false)
    expect(h.elements.get('message-2')!.get(agentRunElementId('a')).expanded).toBe(false)
    expect(h.settings.get('message-1').config.streaming_mode).toBe(true)
    terminal(b)
    await h.cards.update(b, true)
    expect(h.disposed.has('message-1')).toBe(true)
  })

  test('settings capacity after an append splits the landed row without duplication', async () => {
    const h = harness()
    const a = run('a'), b = run('b')
    await h.cards.add(a)
    const patch = h.deps.patchSettingsChecked
    h.deps.patchSettingsChecked = async (cardId, settings, onFailure) => {
      if (cardId === 'message-1' && h.elements.get(cardId)!.size > 1) {
        onFailure?.({ cardId, operation: 'patchSettings', code: 200860, logId: 'append-settings', message: 'card over max size' })
        return false
      }
      return patch(cardId, settings, onFailure)
    }
    await h.cards.add(b)
    expect(h.sent).toHaveLength(2)
    expect(b.cardMessageId).toBe('message-2')
    expect(h.elements.get('message-1')!.has(agentRunElementId('b'))).toBe(false)
    expect(h.elements.get('message-2')!.size).toBe(1)
    expect(h.settings.get('message-1').config.streaming_mode).toBe(true)
    terminal(a)
    await h.cards.update(a, true)
    expect(h.disposed.has('message-1')).toBe(true)
    expect(h.settings.get('message-2').config.streaming_mode).toBe(true)
  })

  test('splitting an append to a completed card reconfirms its cached closed settings', async () => {
    const h = harness()
    const first = { ...background('first'), status: 'completed' as const }
    const second = { ...background('second'), status: 'completed' as const }
    await h.cards.syncBackground('chat', 'session', [first, second])
    const originalSettings = structuredClone(h.settings.get('message-1'))
    const append = h.deps.addElementResult
    h.deps.addElementResult = async (cardId, element) => {
      const result = await append(cardId, element)
      // Card Kit can reopen streaming when a body mutation lands.
      h.settings.get(cardId).config.streaming_mode = true
      return result
    }
    const patch = h.deps.patchSettingsChecked
    const oldCardPatches: any[] = []
    h.deps.patchSettingsChecked = async (cardId, settings, onFailure) => {
      if (cardId === 'message-1') {
        oldCardPatches.push(structuredClone(settings))
        if (h.elements.get(cardId)!.size > 2) {
          onFailure?.({ cardId, operation: 'patchSettings', code: 200860, message: 'card over max size' })
          return false
        }
      }
      return patch(cardId, settings, onFailure)
    }
    await h.cards.add(run('next'))
    expect(h.sent).toHaveLength(2)
    expect(oldCardPatches).toHaveLength(2)
    expect(oldCardPatches[0].config.streaming_mode).toBe(true)
    expect(oldCardPatches[1]).toEqual(originalSettings)
    expect(h.settings.get('message-1').config.streaming_mode).toBe(false)
    expect(h.disposed.has('message-1')).toBe(true)
    expect(h.settings.get('message-2').config.streaming_mode).toBe(true)
  })

  test('settings capacity after a background result splits once and confirms the new snapshot', async () => {
    const h = harness()
    const child = background('child', 'subagent'), other = background('other')
    await h.cards.syncBackground('chat', 'session', [child, other])
    const patch = h.deps.patchSettingsChecked
    let capacityFailures = 0
    h.deps.patchSettingsChecked = async (cardId, settings, onFailure) => {
      if (cardId === 'message-1' && h.elements.get(cardId)!.size > 1) {
        capacityFailures++
        onFailure?.({ cardId, operation: 'patchSettings', code: 200860, logId: 'result-settings', message: 'card over max size' })
        return false
      }
      return patch(cardId, settings, onFailure)
    }
    const completed = { ...child, status: 'completed' as const, summary: '完整子任务结果' }
    await h.cards.syncBackground('chat', 'session', [completed, other])
    expect(h.sent).toHaveLength(2)
    expect(capacityFailures).toBe(1)
    expect(h.elements.get('message-1')!.size).toBe(1)
    expect(JSON.stringify([...h.elements.get('message-2')!.values()])).toContain('完整子任务结果')
    expect(h.settings.get('message-1').config.streaming_mode).toBe(true)
    expect(h.settings.get('message-2').config.streaming_mode).toBe(false)
    h.deps.replaceElementResult = async () => { throw new Error('unchanged snapshot must not retry') }
    await h.cards.syncBackground('chat', 'session', [completed, other])
    expect(h.sent).toHaveLength(2)
  })

  test('row capacity migration frees space before settling the full old card', async () => {
    const h = harness()
    const first = { ...background('first'), status: 'completed' as const }
    const second = { ...background('second'), status: 'completed' as const }
    await h.cards.syncBackground('chat', 'session', [first, second])
    const replace = h.deps.replaceElementResult
    h.deps.replaceElementResult = async (cardId, key, element) => cardId === 'message-1'
      ? failure(200860) : replace(cardId, key, element)
    const patch = h.deps.patchSettingsChecked
    h.deps.patchSettingsChecked = async (cardId, settings, onFailure) => {
      if (cardId === 'message-1') expect(h.elements.get(cardId)!.size).toBe(1)
      return patch(cardId, settings, onFailure)
    }
    // A correction to a completed card invalidates its old streaming settings.
    await h.cards.syncBackground('chat', 'session', [{ ...first, status: 'failed', error: '原生终态纠正' }, second])
    expect(h.sent).toHaveLength(2)
    expect(h.disposed.has('message-1')).toBe(true)
    expect(h.settings.get('message-2').config.streaming_mode).toBe(false)
  })

  test('single-row settings capacity reports its original error without creating more cards', async () => {
    const h = harness()
    const a = run('a'), b = run('b')
    await h.cards.add(a)
    await h.cards.add(b)
    h.deps.patchSettingsChecked = async (cardId, _settings, onFailure) => {
      onFailure?.({ cardId, operation: 'patchSettings', code: 200860, logId: `capacity-${cardId}`, message: 'card over max size' })
      return false
    }
    terminal(a)
    const error = await h.cards.update(a, true).catch(error => error)
    expect(error).toBeInstanceOf(AggregateError)
    expect(error.errors).toHaveLength(2)
    expect(error.errors.every((item: unknown) => item instanceof Error)).toBe(true)
    expect(error.errors[0].message).toContain('code=200860 message=card over max size log_id=capacity-message-1')
    expect(error.errors[1].message).toContain('code=200860 message=card over max size log_id=capacity-message-2')
    expect(h.sent).toHaveLength(2)
    expect(a.cardMessageId).toBe('message-2')
    await expect(h.cards.update(a, true)).rejects.toThrow('code=200860 message=card over max size log_id=capacity-message-2')
    expect(h.sent).toHaveLength(2)
    expect(h.disposed.size).toBe(0)
  })

  test('failed creation during settings capacity recovery preserves the old row for retry', async () => {
    const h = harness()
    const a = run('a'), b = run('b')
    await h.cards.add(a)
    await h.cards.add(b)
    const patch = h.deps.patchSettingsChecked
    h.deps.patchSettingsChecked = async (cardId, settings, onFailure) => {
      if (h.elements.get(cardId)!.size > 1) {
        onFailure?.({ cardId, operation: 'patchSettings', code: 200860, message: 'card over max size' })
        return false
      }
      return patch(cardId, settings, onFailure)
    }
    const send = h.deps.sendCard
    h.deps.sendCard = async (_chatId, _card, onFailure) => {
      onFailure?.(new Error('new card unavailable'))
      return null
    }
    terminal(a)
    await expect(h.cards.update(a, true)).rejects.toThrow('new card unavailable')
    expect(a.cardMessageId).toBe('message-1')
    expect(h.elements.get('message-1')!.size).toBe(2)
    h.deps.sendCard = send
    await h.cards.update(a, true)
    expect(a.cardMessageId).toBe('message-2')
    expect(h.elements.get('message-1')!.size).toBe(1)
    expect(h.settings.get('message-2').config.streaming_mode).toBe(false)
  })

  test('background sync retries failed old-card settings without rewriting unchanged old rows', async () => {
    const h = harness()
    const first = { ...background('first'), status: 'completed' as const }
    const second = background('second')
    await h.cards.syncBackground('chat', 'session', [first, second])
    const patch = h.deps.patchSettingsChecked
    let oldSettingsAttempts = 0, oldRowWrites = 0, rejectOldSettings = true
    const replace = h.deps.replaceElementResult
    h.deps.replaceElementResult = async (cardId, key, element) => {
      if (cardId === 'message-1') oldRowWrites++
      return replace(cardId, key, element)
    }
    h.deps.patchSettingsChecked = async (cardId, settings, onFailure) => {
      if (cardId === 'message-1') {
        oldSettingsAttempts++
        if (h.elements.get(cardId)!.size > 1 || rejectOldSettings) {
          const full = h.elements.get(cardId)!.size > 1
          onFailure?.({ cardId, operation: 'patchSettings', code: full ? 200860 : 300317, message: full ? 'card over max size' : 'old card settings rejected' })
          return false
        }
      }
      return patch(cardId, settings, onFailure)
    }
    const completed = { ...second, status: 'completed' as const }
    await expect(h.cards.syncBackground('chat', 'session', [first, completed])).rejects.toThrow('old card settings rejected')
    expect(oldSettingsAttempts).toBe(2)
    expect(oldRowWrites).toBe(1)
    expect(h.disposed.has('message-1')).toBe(false)
    await expect(h.cards.syncBackground('chat', 'session', [first, completed])).rejects.toThrow('old card settings rejected')
    expect(oldSettingsAttempts).toBe(3)
    expect(oldRowWrites).toBe(1)
    rejectOldSettings = false
    await h.cards.syncBackground('chat', 'session', [first, completed])
    expect(oldSettingsAttempts).toBe(4)
    expect(oldRowWrites).toBe(1)
    expect(h.disposed.has('message-1')).toBe(true)
    expect(h.settings.get('message-1').config.streaming_mode).toBe(false)
    await h.cards.syncBackground('chat', 'session', [first, completed])
    expect(oldSettingsAttempts).toBe(4)
  })

  test('closeChat drains failed sealed groups after their background owners are released', async () => {
    const h = harness()
    const first = { ...background('first'), status: 'completed' as const }
    const second = background('second')
    await h.cards.syncBackground('chat', 'first-owner', [first])
    await h.cards.syncBackground('chat', 'second-owner', [second])
    const patch = h.deps.patchSettingsChecked
    h.deps.patchSettingsChecked = async (cardId, settings, onFailure) => {
      if (cardId === 'message-1') {
        const full = h.elements.get(cardId)!.size > 1
        onFailure?.({ cardId, operation: 'patchSettings', code: full ? 200860 : 300317, message: full ? 'card over max size' : 'old card settings rejected' })
        return false
      }
      return patch(cardId, settings, onFailure)
    }
    await expect(h.cards.syncBackground('chat', 'second-owner', [{ ...second, status: 'completed' }]))
      .rejects.toThrow('old card settings rejected')
    h.cards.releaseBackground('first-owner')
    h.cards.releaseBackground('second-owner')
    h.deps.patchSettingsChecked = patch
    await h.cards.closeChat('chat')
    expect([...h.disposed].sort()).toEqual(['message-1', 'message-2'])
    expect(h.settings.get('message-1').config.streaming_mode).toBe(false)
  })

  test('does not create substitute cards after unknown tail or non-capacity write failures', async () => {
    const h = harness()
    await h.cards.add(run('a'))
    const getTail = h.deps.getChatTailMessageId
    h.deps.getChatTailMessageId = async () => { throw new Error('history permission denied') }
    await expect(h.cards.add(run('b'))).rejects.toThrow('history permission denied')
    h.deps.getChatTailMessageId = getTail
    h.deps.addElementResult = async () => failure(300315, 'invalid layout')
    await expect(h.cards.add(run('c'))).rejects.toThrow('invalid layout')
    expect(h.sent).toHaveLength(1)
  })

  test('a failed deletion after migration is reported while both cards can still settle', async () => {
    const h = harness()
    const a = run('a'), b = run('b')
    await h.cards.add(a)
    await h.cards.add(b)
    const replace = h.deps.replaceElementResult
    h.deps.replaceElementResult = async (id, key, element) => key === agentRunElementId('a')
      ? failure(200860) : replace(id, key, element)
    h.deps.deleteElementChecked = async (cardId, elementId, onFailure) => {
      onFailure?.({ cardId, elementId, operation: 'deleteElement', code: 99992402, logId: 'delete-request-id', message: 'field validation failed' })
      return false
    }
    terminal(a)
    await expect(h.cards.update(a, true)).rejects.toThrow('deletion MISS: code=99992402 message=field validation failed log_id=delete-request-id; the previous card may still show its earlier state')
    expect(h.settings.get('message-2').config.streaming_mode).toBe(false)
    terminal(b)
    await h.cards.update(b, true)
    expect(h.disposed.has('message-1')).toBe(true)
  })

  test('keeps errors visible if even a single task exceeds card capacity', async () => {
    const h = harness()
    const a = run('a')
    await h.cards.add(a)
    h.deps.replaceElementResult = async () => failure(200860)
    terminal(a)
    await expect(h.cards.update(a, true)).rejects.toThrow('card over max size')
    expect(h.sent).toHaveLength(1)
    expect(h.disposed.size).toBe(0)
  })

  test('disposes a sealed completed card, but preserves state after terminal settings fail', async () => {
    const h = harness()
    const a = run('a')
    await h.cards.add(a)
    terminal(a)
    const settings = h.deps.patchSettingsChecked
    h.deps.patchSettingsChecked = async () => false
    await expect(h.cards.update(a, true)).rejects.toThrow('settings update MISS')
    expect(h.disposed.size).toBe(0)
    h.deps.patchSettingsChecked = settings
    await h.cards.closeChat('chat')
    expect(h.disposed.has('message-1')).toBe(true)
    await h.cards.add(run('next'))
    expect(h.sent).toHaveLength(2)
  })
})

test('each project invocation owns a card in both directions while session work retains normal grouping', async () => {
  const h = harness()
  const project = (id: string) => ({ ...run(id), owner: { kind: 'project' as const, name: 'repo', chatId: 'chat', workDir: '/repo' } })
  const first = run('session-first')
  const a = project('project-a')
  const b = project('project-b')
  const second = run('session-second')
  await h.cards.add(first)
  await h.cards.add(a)
  await h.cards.add(b)
  await h.cards.add(second)
  await h.cards.add(run('session-third'))
  expect(h.sent).toHaveLength(4)
  expect(h.elements.get(a.cardMessageId!)!.size).toBe(1)
  expect(h.elements.get(b.cardMessageId!)!.size).toBe(1)
  expect(h.elements.get(second.cardMessageId!)!.size).toBe(3)
  terminal(a)
  await h.cards.update(a, true)
  expect(h.disposed.has(a.cardMessageId!)).toBe(true)
  expect(h.disposed.has(b.cardMessageId!)).toBe(false)
  terminal(first)
  await h.cards.update(first, true)
  expect(h.disposed.has(b.cardMessageId!)).toBe(false)
})

test('rebuilding large detached rows commits one page at a time and retries only the unsent suffix', async () => {
  const h = harness()
  const rows = [run('one'), run('two'), run('three')]
  for (const row of rows) await h.cards.add(row)
  await h.cards.prepareNewCard('chat')
  for (const row of rows) {
    row.workers[0]!.output = '进度🌕'.repeat(3500)
    await h.cards.update(row)
  }
  const send = h.deps.sendCard
  let attempts = 0
  h.deps.sendCard = async (...args) => ++attempts === 2 ? null : send(...args)
  await expect(h.cards.rebuildTailCard('chat')).rejects.toThrow('agent card creation failed')
  expect(h.sent).toHaveLength(2)
  await h.cards.rebuildTailCard('chat')
  const pages = h.sent.slice(1)
  expect(pages).toHaveLength(3)
  expect(pages.every(page => Buffer.byteLength(JSON.stringify(page.card)) < 28000)).toBe(true)
  expect(pages.flatMap(page => page.card.body.elements.map((el: any) => el.element_id)))
    .toEqual(rows.map(row => agentRunElementId(row.runId)))
  for (const row of rows) {
    terminal(row)
    await h.cards.update(row, true)
    expect(h.settings.get(row.cardMessageId!).config.streaming_mode).toBe(false)
  }
  expect(h.disposed.has('message-2')).toBe(true)
  expect(h.disposed.has('message-3')).toBe(true)
})

test('only an explicit IM size rejection allows subdividing an attempted rebuild', async () => {
  for (const code of [230025, 230099, 230027]) {
    const h = harness()
    await h.cards.add(run('one'))
    await h.cards.add(run('two'))
    await h.cards.prepareNewCard('chat')
    const send = h.deps.sendCard
    let attempts = 0
    h.deps.sendCard = async (...args) => {
      if (++attempts !== 1) return send(...args)
      args[2]?.({ code, msg: 'ErrCode: 200860' })
      return null
    }
    if (code === 230027) {
      await expect(h.cards.rebuildTailCard('chat')).rejects.toThrow('230027')
      expect(attempts).toBe(1)
    } else {
      await h.cards.rebuildTailCard('chat')
      expect(attempts).toBe(3)
      expect(h.sent.slice(1).map(page => page.card.body.elements.length)).toEqual([1, 1])
    }
  }
})

test('an unconvertible streaming task shell is retired without claiming ownership or resending', async () => {
  const h = harness()
  const closed: string[] = []
  h.deps.closeUninitializedCard = async id => { closed.push(id) }
  h.deps.convertMessageToCard = async () => { throw new Error('conversion failed') }
  const work = run('one')
  await expect(h.cards.add(work)).rejects.toThrow('conversion failed')
  expect(work.cardMessageId).toBeUndefined()
  expect(closed).toEqual(['message-1'])
  expect(h.sent).toHaveLength(1)
})

test('an input request or final result restores its detached row after a failed tail rebuild', async () => {
  for (const done of [true, false]) {
    const h = harness()
    const work = run('last')
    await h.cards.add(work)
    await h.cards.prepareNewCard('chat')
    const send = h.deps.sendCard
    h.deps.sendCard = async () => null
    await expect(h.cards.rebuildTailCard('chat')).rejects.toThrow('agent card creation failed')
    h.deps.sendCard = send
    if (done) terminal(work)
    else {
      work.status = 'needs_input'
      work.workers[0]!.status = 'needs_input'
      work.workers[0]!.pendingInput = { requestId: 'ask', questions: [{ id: 'question', question: '请确认', options: [] }] }
    }
    await h.cards.update(work, done)
    expect(work.cardMessageId).toBe('message-2')
    expect(h.sent[1]!.card.config.streaming_mode).toBe(!done)
    expect(JSON.stringify(h.sent[1]!.card)).toContain(done ? '结果 last' : '请确认')
    await h.cards.rebuildTailCard('chat')
    expect(h.sent).toHaveLength(2)
  }
})

test('a rejected new run does not reappear alongside the already-running rows being moved', async () => {
  const h = harness()
  const old = run('existing')
  await h.cards.add(old)
  h.tails.set('chat', 'external-message')
  const rejected = run('not-started')
  const send = h.deps.sendCard
  h.deps.sendCard = async () => null
  await expect(h.cards.add(rejected)).rejects.toThrow('agent card creation failed')
  h.deps.sendCard = send
  terminal(rejected)
  await h.cards.update(rejected, true)
  expect(h.sent).toHaveLength(1)
  terminal(old)
  await h.cards.update(old, true)
  expect(h.sent).toHaveLength(2)
  expect(h.sent[1]!.card.body.elements.map((el: any) => el.element_id)).toEqual([agentRunElementId('existing')])
  expect(rejected.cardMessageId).toBeUndefined()
})

test('multi-row rebuild splits across cards on sendCard 230099/11310 and 200860 capacity failures without duplicating landed chunks', async () => {
  const h = harness()
  const rows = [run('r1'), run('r2'), run('r3'), run('r4')]
  for (const row of rows) await h.cards.add(row)
  await h.cards.prepareNewCard('chat')
  const send = h.deps.sendCard
  let failOnceAfterHead = true
  h.deps.sendCard = async (chatId, card, onFailure) => {
    const count = (card as any).body.elements.length
    if (count > 2) {
      onFailure?.({
        code: 230099,
        msg: 'Failed to create card content, ext=ErrCode: 11310; ErrMsg: card table number over limit; ErrorValue: table;',
      })
      return null
    }
    if (failOnceAfterHead && h.sent.length >= 2) {
      failOnceAfterHead = false
      onFailure?.({ code: 230001, msg: 'transient send failure' })
      return null
    }
    return send(chatId, card, onFailure)
  }
  h.tails.set('chat', 'main-card')
  await expect(h.cards.rebuildTailCard('chat')).rejects.toThrow('transient send failure')
  // First half [r1, r2] landed on message-2 and was sealed; [r3, r4] stay detached.
  expect(h.sent).toHaveLength(2)
  expect(h.elements.get('message-2')!.size).toBe(2)
  // Retry sends only [r3, r4], hitting 200860 once to verify recursive split.
  let splitTailOnce = true
  h.deps.sendCard = async (chatId, card, onFailure) => {
    if (splitTailOnce && (card as any).body.elements.length > 1) {
      splitTailOnce = false
      onFailure?.({
        code: 230099,
        msg: 'Failed to create card content, ext=ErrCode: 200860; ErrMsg: card over max size;',
      })
      return null
    }
    return send(chatId, card, onFailure)
  }
  await h.cards.rebuildTailCard('chat')
  expect(h.sent).toHaveLength(4)
  expect([...h.elements.get('message-2')!.keys()].sort()).toEqual([agentRunElementId('r1'), agentRunElementId('r2')])
  expect([...h.elements.get('message-3')!.keys()]).toEqual([agentRunElementId('r3')])
  expect([...h.elements.get('message-4')!.keys()]).toEqual([agentRunElementId('r4')])
  expect(h.sent[1]!.card.config.streaming_mode).toBe(true)
  expect(h.sent[2]!.card.config.streaming_mode).toBe(true)
  expect(h.sent[3]!.card.config.streaming_mode).toBe(true)
  // Intermediate pages keep the confirmed IM body's streaming state without a redundant PATCH.
  expect(h.settings.get('message-2')).toBeUndefined()
  expect(h.settings.get('message-3')).toBeUndefined()
  expect(h.settings.get('message-4')).toBeUndefined()
})

test('rotates on 300315/300121 wrapping ErrCode 11310 table limit', async () => {
  const h = harness()
  const a = run('a'), b = run('b')
  await h.cards.add(a)
  h.deps.addElementResult = async () => failure(300315, 'Failed to add element: ErrCode: 11310; ErrMsg: card table number over limit;')
  await h.cards.add(b)
  expect(h.sent).toHaveLength(2)
  expect(b.cardMessageId).toBe('message-2')
  const replace = h.deps.replaceElementResult
  h.deps.replaceElementResult = async (id, key, element) => id === 'message-2' && key === agentRunElementId('b')
    ? failure(300121, 'Failed to replace element: ErrCode: 11310; ErrMsg: card table number over limit;')
    : replace(id, key, element)
  const c = run('c')
  h.deps.addElementResult = async (id, element) => {
    h.elements.get(id)!.set((element as any).element_id, structuredClone(element))
    return { landed: true }
  }
  await h.cards.add(c)
  terminal(b)
  await h.cards.update(b, true)
  expect(b.cardMessageId).toBe('message-3')
})
