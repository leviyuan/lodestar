import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { addedReactions, resetFeishuMock, sentCards, sentRawTexts, sentTexts } from './feishu-test-mock'

const { Session } = await import('./session')
const { ClaudeAgentProcess } = await import('./claude-agent-process')
const { FeishuRecoveryWindow } = await import('./feishu-retry')
const { consumePendingTextInput } = await import('./inbound-message')
const cardkit = await import('./cardkit')
const feishu = await import('./feishu')

const ASK = { questions: [
  { question: '选哪个方案？', header: '方案', multiSelect: false, options: [{ label: '甲', description: '' }, { label: '乙', description: '' }] },
] }

class FakeAgentProc extends EventEmitter {
  lastAssistantUuid = null
  lastModel = null
  lastEffort = null
  lastUsage = null
  lastTotalUsage = null
  lastResult: any = { cost_usd: null, cost_delta_usd: null, duration_ms: null, num_turns: null, usage: null, subtype: null, is_error: false }
  lastContextWindow = null
  sentTexts: string[] = []
  responses: any[] = []
  interrupts = 0
  alive = true
  onInterrupt: () => void = () => {}

  constructor(readonly provider: 'codex' | 'claude' | 'dsh' | 'agy', public sessionId: string | null = 'native', readonly tokenSourceId: string | null = null) { super() }
  sendInitialize(): void {}
  initializationPromise(): Promise<void> { return Promise.resolve() }
  isConversationResumable(): boolean { return true }
  sendUserText(text: string): void { this.sentTexts.push(text) }
  sendInterrupt(): void { this.interrupts++; this.onInterrupt() }
  sendPermissionResponse(...args: any[]): void { this.responses.push(args) }
  sendHookResponse(): void {}
  isAlive(): boolean { return this.alive }
  async kill(): Promise<void> { this.alive = false; this.emit('exit', { code: 0, signal: null, expected: true }) }
  async listModels(): Promise<any[]> { return [] }
  async setModelSettings(): Promise<void> {}
  async compactThread(): Promise<void> {}
  finish(subtype = 'success', is_error = false): void {
    this.lastResult = { ...this.lastResult, subtype, is_error }
    this.emit('result', { subtype, is_error, ...(is_error ? { error: subtype } : {}) })
  }
}

const originalFetch = globalThis.fetch
let writes: string[] = []
let recovery: { mockRestore(): void }
let rate: { mockRestore(): void }
let existing: typeof Session.all

beforeEach(() => {
  existing = new Set(Session.all)
  recovery = spyOn(FeishuRecoveryWindow.prototype, 'waitUntilDeadline').mockResolvedValue(undefined)
  rate = spyOn(cardkit.CardKitRateLimit.prototype, 'waitForSlot').mockResolvedValue(undefined)
  writes = []
  resetFeishuMock()
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    writes.push(`${path} ${init?.body ?? ''}`)
    const data = path.endsWith('/id_convert') ? { card_id: `card_${writes.length}` } : {}
    return new Response(JSON.stringify({ code: 0, data }), { headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
})

afterEach(() => {
  for (const session of Session.all) if (!existing.has(session)) session.dispose()
  globalThis.fetch = originalFetch
  recovery.mockRestore()
  rate.mockRestore()
})

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('condition timed out')
    await sleep(1)
  }
}

function wired(provider: 'codex' | 'claude' | 'dsh' | 'agy', opts: any = {}) {
  const session = new Session(`stop-${provider}`, `chat_stop_${provider}`, opts) as any
  const proc = new FakeAgentProc(provider)
  session.proc = proc
  session.selectedProvider = provider
  session.selectedTokenSourceId = null
  session.wireProc(proc)
  session.initCount = 1
  session.status = 'idle'
  return { session, proc }
}

/** The real Claude process driven by native messages; only its SDK query is replaced. */
function wiredClaude() {
  const session = new Session('stop-claude-native', 'chat_stop_claude_native') as any
  const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
  proc.started = true
  session.proc = proc
  session.selectedProvider = 'claude'
  session.selectedTokenSourceId = null
  session.wireProc(proc)
  session.initCount = 1
  session.status = 'idle'
  const native = (message: object) => proc.handleMessage({ session_id: 's-native', ...message })
  let running = false
  let abortTools: () => void = () => {}
  // The SDK answers an interrupt with a result only while a turn is running; an idle one just returns the receipt.
  proc.query = { interrupt: async () => {
    abortTools()
    if (running) { running = false; native({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: {} }) }
    return { still_queued: [] }
  } }
  return {
    session, proc, native,
    onAbort: (abort: () => void) => { abortTools = abort },
    begin: () => { running = true; native({ type: 'system', subtype: 'init' }) },
    say: (text: string) => native({ type: 'assistant', uuid: crypto.randomUUID(), message: { content: [{ type: 'text', text }] } }),
    end: (extra: object = {}) => {
      running = false
      native({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 }, ...extra })
    },
  }
}

/** Hold the next message_id → card_id conversion, as a slow Feishu reply would. */
function holdNextCard() {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const convert = cardkit.convertMessageToCard
  const spy = spyOn(cardkit, 'convertMessageToCard').mockImplementationOnce(async (id: string) => { await gate; return convert(id) })
  return { release, held: () => spy.mock.calls.length > 0, restore: () => spy.mockRestore() }
}

/** The daemon offers a chat text to an open question before treating it as a new message. */
async function sendGroupText(session: any, text: string, msgId: string): Promise<void> {
  const consumed = await consumePendingTextInput({
    reply: async () => false,
    hasQuestion: () => session.hasPendingAsk(),
    answerQuestion: () => session.onAskMessageAnswer(text, 'ou_user', msgId),
  })
  if (!consumed) await session.onUserMessage(text, [], 'ou_user', msgId)
}

describe('stop with an unanswered question', () => {
  test('a Claude question goes away with its turn, and the next message reaches the Agent', async () => {
    const { session, proc, native, begin, onAbort } = wiredClaude()
    await session.onUserMessage('先做第一件事', [], 'ou_user', 'om_1')
    await proc.input.next()
    begin()
    const abort = new AbortController()
    onAbort(() => abort.abort())
    native({ type: 'assistant', uuid: 'u1', message: { content: [{ type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: ASK }] } })
    const decision = proc.canUseTool('AskUserQuestion', ASK, { signal: abort.signal, toolUseID: 'toolu_ask' })
    expect(session.hasPendingAsk()).toBe(true)

    expect(await session.runCommand('stop', 'ou_user', 'om_stop')).toBe(true)
    expect((await decision).behavior).toBe('deny')
    await until(() => session.status === 'idle')
    expect(session.hasPendingAsk()).toBe(false)
    expect(writes.some(write => write.includes('本轮已结束'))).toBe(true)

    await sendGroupText(session, '改用新的需求', 'om_2')
    expect(proc.input.size).toBe(1)
    expect((await proc.input.next()).value.message.content[0].text).toContain('改用新的需求')
    expect(addedReactions.filter(([id]) => id === 'om_2')).toEqual([])
  })

  for (const provider of ['codex', 'dsh', 'agy'] as const) {
    test(`${provider}: the old buttons are refused and the next message starts a turn that closes`, async () => {
      const { session, proc } = wired(provider)
      const cancelled = () => proc.emit('tool_result', { tool_use_id: 'q1', content: 'Question cancelled', is_error: true, parentToolUseId: null })
      proc.onInterrupt = () => {
        // Antigravity withdraws the question at once, DSH from its child process, Codex not at all.
        if (provider === 'agy') cancelled()
        setTimeout(() => { if (provider === 'dsh') cancelled(); proc.finish('interrupted') }, 2)
      }
      await session.onUserMessage('先做第一件事', [], 'ou_user', 'om_1')
      proc.emit('tool_use', { id: 'q1', name: 'AskUserQuestion', input: ASK, parentToolUseId: null })
      proc.emit('can_use_tool', { request_id: 'q1', tool_use_id: 'q1', tool_name: 'AskUserQuestion', input: ASK })
      expect(session.hasPendingAsk()).toBe(true)

      await session.runCommand('stop', 'ou_user', 'om_stop')
      expect(session.hasPendingAsk()).toBe(false)
      expect(session.pendingPermissions.size).toBe(0)
      await until(() => session.status === 'idle')
      expect(await session.onAskAnswer('q1', 0, 0, 'ou_user')).toBe(false)
      expect(proc.responses).toEqual([])

      await sendGroupText(session, '改用新的需求', 'om_2')
      expect(proc.sentTexts.at(-1)).toContain('改用新的需求')
      proc.emit('assistant_text', { text: '已改。', parentToolUseId: null })
      proc.finish()
      await until(() => session.currentTurn === null)
      expect(session.status).toBe('idle')
    })
  }

  test('withdrawing several questions never shows or announces the queued one', async () => {
    const { session, proc } = wired('codex')
    await session.onUserMessage('做事', [], 'ou_user', 'om_1')
    for (const id of ['q1', 'q2']) {
      proc.emit('tool_use', { id, name: 'AskUserQuestion', input: ASK, parentToolUseId: null })
      proc.emit('can_use_tool', { request_id: id, tool_use_id: id, tool_name: 'AskUserQuestion', input: ASK })
    }
    const queued = session.pendingAsks.get('q2')
    expect(queued.announced).toBeFalsy()
    await session.runCommand('stop', 'ou_user', 'om_stop')
    expect(queued.announced).toBeFalsy()
    expect(session.pendingAsks.size).toBe(0)
  })

  test('a turn that fails while its question is open does not leave the question behind', async () => {
    const { session, proc } = wired('codex')
    await session.onUserMessage('做事', [], 'ou_user', 'om_1')
    proc.emit('tool_use', { id: 'q1', name: 'AskUserQuestion', input: ASK, parentToolUseId: null })
    proc.emit('can_use_tool', { request_id: 'q1', tool_use_id: 'q1', tool_name: 'AskUserQuestion', input: ASK })
    proc.finish('stream disconnected', true)
    expect(session.hasPendingAsk()).toBe(false)
    expect(session.status).toBe('idle')
    await sendGroupText(session, '接着做', 'om_2')
    expect(proc.sentTexts.at(-1)).toContain('接着做')
  })
})

describe('stop when the turn has already ended', () => {
  test('a result held back by a steering card switch does not make stop swallow the next result', async () => {
    const { session, proc, native, begin, say, end } = wiredClaude()
    await session.onUserMessage('先做第一件事', [], 'ou_user', 'om_1')
    begin()
    say('正在做')
    await session.onUserMessage('顺便改下标题', [], 'ou_user', 'om_2')
    await session.steeringSend
    await proc.input.next()
    const { value } = await proc.input.next()
    const card = holdNextCard()
    try {
      native({ type: 'command_lifecycle', command_uuid: value.uuid, state: 'started' })
      say('标题已改')
      await until(card.held)
      end({ user_message_uuids: [value.uuid] })
      const stopping = session.runCommand('stop', 'ou_user', 'om_stop')
      card.release()
      await stopping
    } finally { card.restore() }
    expect(session.userInterrupted).toBe(false)
    expect(session.status).toBe('idle')

    await session.onUserMessage('新的需求', [], 'ou_user', 'om_3')
    begin()
    say('新的需求已完成。')
    end()
    await until(() => session.currentTurn === null)
    expect(session.status).toBe('idle')
  })

  test('a finished background turn whose card is still opening closes normally; only the queued message is dropped', async () => {
    const { session, proc, native, begin, say, end } = wiredClaude()
    const card = holdNextCard()
    try {
      native({ type: 'system', subtype: 'task_notification', task_id: 'bg1', status: 'completed' })
      begin()
      say('后台任务完成')
      await until(card.held)
      end()
      await session.onUserMessage('接着做下一个', [], 'ou_user', 'om_queued')
      await session.runCommand('stop', 'ou_user', 'om_stop')
      card.release()
      await until(() => !session.openingTurn && session.currentTurn === null)
    } finally { card.restore() }
    expect(session.userInterrupted).toBe(false)
    expect(session.status).toBe('idle')
    expect(proc.input.size).toBe(0)
    expect(addedReactions).toContainEqual(['om_queued', 'CrossMark'])
    await session.waitForTurnCloses()
    expect(writes.some(write => write.includes('后台任务完成'))).toBe(true)
    expect(writes.some(write => write.includes('🛑 打断'))).toBe(false)
  })

  test('the interrupted result may arrive after the next message has started its own turn', async () => {
    const { session, proc } = wired('codex')
    await session.onUserMessage('第一件事', [], 'ou_user', 'om_1')
    await session.runCommand('stop', 'ou_user', 'om_stop')
    await session.onUserMessage('第二件事', [], 'ou_user', 'om_2')
    proc.finish('interrupted')
    expect(session.currentTurn).not.toBeNull()
    expect(session.status).toBe('working')

    await session.runCommand('stop', 'ou_user', 'om_stop_2')
    expect(session.userInterrupted).toBe(true)
    proc.finish('interrupted')
    expect(session.userInterrupted).toBe(false)
    expect(sentRawTexts.join('\n')).not.toContain('interrupted')
  })
})

describe('stop with a file still uploading', () => {
  test('a timed wake-up that delivered a file before its card landed: the file goes on, the chat is free at once', async () => {
    const { session, proc, native, begin, say } = wiredClaude()
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-stop-file-'))
    const file = join(dir, 'report.pdf')
    writeFileSync(file, 'report')
    let signal: AbortSignal | undefined
    let finish: (sent: boolean) => void = () => {}
    const upload = spyOn(feishu, 'uploadAndSend').mockImplementation((_chatId: string, _path: string, abort?: AbortSignal) => {
      signal = abort
      return new Promise<boolean>(resolve => { finish = resolve })
    })
    const card = holdNextCard()
    try {
      native({ type: 'command_lifecycle', command_uuid: 'wake-1', state: 'started', wakeup_source: 'schedule_wakeup' })
      begin()
      say(`报告好了。\n[[send: ${file}]]`)
      await until(card.held)
      // This backend takes a moment to answer the interrupt, so the text still reaches the card.
      proc.query.interrupt = async () => ({ still_queued: [] })
      await session.runCommand('stop', 'ou_user', 'om_stop')
      card.release()
      await until(() => signal !== undefined)
      // The upload may take half an hour: neither the stopped card nor the next message waits for it.
      await until(() => !session.openingTurn && session.currentTurn === null)
      await until(() => writes.some(write => write.includes('🛑 打断')))
      native({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: {} })
      await session.onUserMessage('改用新的需求', [], 'ou_user', 'om_2')
      expect(proc.input.size).toBe(1)
      expect(signal!.aborted).toBe(false)
      expect(session.fileDeliveries.size).toBe(1)
      finish(true)
      await until(() => session.fileDeliveries.size === 0)
      expect(sentTexts.filter(text => text.includes('已取消'))).toEqual([])
    } finally {
      finish(true)
      upload.mockRestore()
      card.restore()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('stop with delegated Agents', () => {
  test('interrupts the main task before the delegated Agents have exited', async () => {
    let exited!: () => void
    const { session, proc } = wired('claude', { onCancelAgentRuns: () => new Promise<void>(resolve => { exited = resolve }) })
    await session.onUserMessage('做事', [], 'ou_user', 'om_1')
    let settled = false
    const stopping = session.runCommand('stop', 'ou_user', 'om_stop').then(() => { settled = true })
    expect(proc.interrupts).toBe(1)
    expect(session.currentTurn).toBeNull()
    await sleep(20)
    // The command still reports back only once every delegated Agent is gone.
    expect(settled).toBe(false)
    exited()
    await stopping
  })

  test('a delegated Agent that cannot be confirmed stopped is reported, and the main task is still interrupted', async () => {
    const { session, proc } = wired('claude', { onCancelAgentRuns: async () => { throw new Error('codex app-server did not exit') } })
    await session.onUserMessage('做事', [], 'ou_user', 'om_1')
    expect(await session.runCommand('stop', 'ou_user', 'om_stop')).toBe(true)
    expect(proc.interrupts).toBe(1)
    expect(session.currentTurn).toBeNull()
    expect(sentRawTexts.join('\n')).toContain('有委派任务未能确认停止：codex app-server did not exit')
    expect(JSON.stringify([sentCards, sentTexts])).not.toContain('当前没有正在执行的 turn')
  })
})

describe('conversation lines that Claude could not save', () => {
  test('ending the session waits until the group has been told', async () => {
    const { session, proc } = wired('claude')
    proc.kill = async () => {
      // Native reports this as its very last line, while the session is already stopping.
      proc.emit('session_writes_lost', { errorCode: 'ENOSPC' })
      proc.alive = false
      proc.emit('exit', { code: 0, signal: null, expected: true })
    }
    let delivered!: () => void
    const texts: string[] = []
    const send = spyOn(feishu, 'sendTextRaw').mockImplementation((_chatId: string, text: string) => {
      texts.push(text)
      return new Promise<string>(resolve => { delivered = () => resolve('om_notice') })
    })
    try {
      let stopped = false
      const stopping = session.stop('测试', { announce: false }).then(() => { stopped = true })
      await until(() => texts.length === 1)
      await sleep(5)
      expect(texts).toEqual(['⚠️ 磁盘已满，Claude Code 有一部分对话记录没存下来，续接后它可能不记得这段内容。请先清理磁盘空间。'])
      expect(stopped).toBe(false)
      delivered()
      await stopping
      expect(session.isRunning()).toBe(false)
    } finally { send.mockRestore() }
  })
})
