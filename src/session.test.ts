import { EventEmitter } from 'node:events'
import { closeSync, ftruncateSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { USER_MESSAGE_TOOL } from './claude-user-message'
import { channelInstructions, STEERING_NOTE, withSteeringNote } from './instructions'
import { FileDeliveryBatch } from './file-delivery'
import type { FileDeliverySnapshot } from './file-delivery-types'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  boundResumes, branchBaseBySession, clearedResumes, deletedReactions, projectProfiles, resetFeishuMock,
  modelSelections, sentCards, sentRawTexts, sentTexts, updatedCards, urgentPushes,
  setResumeWriteError, setTurnAnchorWriteError, setUpdateCardHandler,
  turnAnchorsBySession, resumeRefs, pendingConversationLaunchBySession, preferredChatForSession,
  sentImages, uploadedImages, sentLocalFiles, setImageUploadHandler,
  setLastUserMessageSender, setLastUserMessageSenderError, lastUserMessageSenderCalls, addedReactions,
} from './feishu-test-mock'

const { Session } = await import('./session')
const { cancelCompactionOnArrival } = await import('./session-commands')
const sessionTools = await import('./session-tools')
const { CodexRpcResponseError } = await import('./codex-process')
const { ClaudeAgentProcess } = await import('./claude-agent-process')
const agentLaunch = await import('./agent-launch')
const cardkit = await import('./cardkit')
const { FeishuRecoveryWindow } = await import('./feishu-retry')
const feishu = await import('./feishu')
const mathRender = await import('./math-render')
const { config } = await import('./config')
const { getTokenSource, listTokenSources, registerTokenSource, refreshAllTokenSourceModels, resetTokenSourceRegistry, tokenSourceProcessRevision } = await import('./token-source')
const { buildTokenSourcesFromConfig } = await import('./token-source-builtins')
const { peekUsage, refreshUsageFromConnection, invalidateCodexUsage } = await import('./usage')
const logModule = await import('./log')
const claudeTaskLists = await import('./claude-task-lists')
const { CLAUDE_TASK_LISTS_FILE } = await import('./paths')

const DETERMINISTIC_FOOTER_HANDLE = 0xdeadbeef as unknown as ReturnType<typeof setTimeout>

interface FetchCall {
  method: string
  path: string
  body: any
}

const originalFetch = globalThis.fetch
let calls: FetchCall[] = []
let failureNotificationWait: { mockRestore(): void }
let cardRateWait: { mockRestore(): void }
let existingSessions: typeof Session.all

beforeEach(() => {
  existingSessions = new Set(Session.all)
  // These tests cover UI state and callbacks; the full recovery deadline is
  // exercised with a virtual clock in cardkit-retry.test.ts.
  failureNotificationWait = spyOn(FeishuRecoveryWindow.prototype, 'waitUntilDeadline').mockResolvedValue(undefined)
  // Session timing tests model immediate network replies. The per-card request budget is tested with a virtual clock.
  cardRateWait = spyOn(cardkit.CardKitRateLimit.prototype, 'waitForSlot').mockResolvedValue(undefined)
  calls = []
  resetFeishuMock()
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const path = url.pathname.replace('/open-apis/cardkit/v1', '')
    calls.push({
      method: String(init?.method ?? 'GET'),
      path,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    })
    const data = path === '/cards/id_convert'
      ? { card_id: `card_status_${calls.length}` }
      : {}
    return new Response(JSON.stringify({ code: 0, data }), {
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch
})

describe('Session delegated-agent capability', () => {
  test('API Codex starts without ChatGPT login and uses its own quota in the footer', async () => {
    const session = new Session('packy-api-start', 'chat_id') as any
    const source = {
      id: 'packy-api-test', kind: 'packy-api-test', agent: 'codex', display: 'Packy', enabled: true,
      models: [{ model: 'kimi-k3', display: 'Kimi', efforts: ['medium'], defaultEffort: 'medium' }],
      defaultModel: 'kimi-k3', modelCatalogState: { status: 'ready', updatedAt: 1 },
      codexApiProvider: { id: 'packy', name: 'Packy', baseUrl: 'https://cf.api.fan/v1', envKey: 'PACKY_KEY' },
      readUsage: async () => ({ state: 'ok', kind: 'quota', windows: [], quota: { remaining: 2, limit: 5, currency: 'USD' } }),
    }
    const proc = new FakeAgentProc('codex', 'packy-native-thread') as any
    proc.tokenSourceId = source.id
    proc.launchKind = 'fresh'
    proc.conversationResumable = false
    proc.initializationPromise = () => Promise.resolve()
    proc.sendInitialize = () => proc.emit('init', { session_id: proc.sessionId })
    proc.readRateLimits = () => { throw new Error('must not read subscription limits') }
    session.selectedProvider = 'codex'
    session.selectedTokenSourceId = source.id
    session.selectedModel = 'kimi-k3'
    session.selectedEffort = 'medium'
    session.currentTokenSource = () => source
    session.spawnAgent = () => proc
    Object.defineProperty(session, 'workDir', { value: process.cwd() })
    const auth = spyOn(feishu, 'isOpenAIChatGPTAuthenticated').mockImplementation(() => { throw new Error('must not check ChatGPT auth') })
    try {
      expect(await session.start({ announce: false })).toBe(true)
      expect(auth).not.toHaveBeenCalled()
      expect(session.peerSnapshot().codexAccountName).toBeUndefined()
      // The 1:1 panel shows the live model on the account row, same source as the footer.
      expect(session.peerSnapshot().model).toBe('kimi-k3')
      expect(session.peerSnapshot().effort).toBe('medium')
      expect(await session.footerUsageSuffix('codex', proc, source.id, source, null, 'kimi-k3')).toBe('  |  剩余 $2.00 / $5.00')
      expect(session.conversationRouting().codexAccountId).toBeUndefined()
      expect(session.conversationRouting().codexAccountAutomatic).toBeUndefined()
    } finally {
      auth.mockRestore()
      await session.stop('API source test complete', { announce: false })
    }
  })

  test('accepts only the live process capability and delegates cancellation', async () => {
    const cancellations: Array<[string, string]> = []
    const session = new Session('agent-capability', 'chat_id', {
      onCancelAgentRuns: async (name: string, _chatId: string, reason: string) => { cancellations.push([name, reason]) },
    }) as any
    session.proc = { isAlive: () => true }
    session.agentCapability = 'secret-capability'

    expect(session.acceptsAgentCapability('secret-capability')).toBe(true)
    expect(session.acceptsAgentCapability('wrong')).toBe(false)
    session.proc = { isAlive: () => false }
    expect(session.acceptsAgentCapability('secret-capability')).toBe(false)

    await session.cancelAgentRuns('stop')
    expect(cancellations).toEqual([['agent-capability', 'stop']])
  })

  test('routes the global agents command to the identity panel', async () => {
    const session = new Session('agents-command', 'chat_id') as any
    let owner = ''
    session.showAgentIdentityPanel = async (userOpenId: string) => { owner = userOpenId }
    expect(await session.runCommand('agents', 'ou_owner')).toBe(true)
    expect(owner).toBe('ou_owner')
  })

  test('keeps the legacy no-source Codex effort delegated to config.toml', () => {
    const session = new Session('legacy-codex-effort', 'chat_id') as any
    session.selectedProvider = 'codex'
    session.selectedTokenSourceId = null
    session.currentTokenSource = () => undefined
    expect(session.effortForSpawn()).toBeUndefined()
  })
})

class FakeAgentProc extends EventEmitter {
  lastAssistantUuid = null
  lastModel: string | null = null
  lastEffort: string | null = null
  lastUsage: any = null
  lastTotalUsage: any = null
  lastResult: any = {
    cost_usd: null,
    cost_delta_usd: null,
    duration_ms: null,
    num_turns: null,
    usage: null,
    subtype: null,
    is_error: false,
  }
  lastContextWindow = null
  sentTexts: string[] = []
  killCalls = 0
  setModelSettingsCalls: Array<[string, string]> = []
  alive = true
  launchKind: 'fresh' | 'resume' | 'fork' | undefined
  resumedSessionId: string | null = null
  conversationResumable = true
  initialization: Promise<void> = Promise.resolve()
  materializationBarrier: Promise<void> | null = null

  constructor(
    readonly provider: 'codex' | 'claude' | 'dsh' | 'agy',
    public sessionId: string | null = null,
    readonly tokenSourceId: string | null = null,
  ) {
    super()
  }

  sendInitialize(): void {}

  initializationPromise(): Promise<void> {
    return this.initialization
  }

  isConversationResumable(): boolean {
    return this.conversationResumable
  }

  conversationMaterializationBarrier(): Promise<void> | null {
    return this.materializationBarrier
  }

  sendUserText(text: string, _files?: string[], metadata?: { contextPrefix?: string }): void {
    this.sentTexts.push((metadata?.contextPrefix ?? '') + text)
  }

  sendInterrupt(): void {}
  sendPermissionResponse(): void {}
  sendHookResponse(): void {}

  isAlive(): boolean {
    return this.alive
  }

  async kill(): Promise<void> {
    this.killCalls++
    this.alive = false
    this.emit('exit', { code: 0, signal: null, expected: true })
  }

  async listModels(): Promise<any[]> {
    return []
  }

  async setModelSettings(model: string, effort: string): Promise<void> {
    this.setModelSettingsCalls.push([model, effort])
  }
  async compactThread(): Promise<void> {}
}

afterEach(() => {
  // 转交或收尾后仍可能在等补发。只释放本用例的会话，避免十秒后把旧卡写进别的用例的飞书 mock。
  for (const session of Session.all) if (!existingSessions.has(session)) session.dispose()
  globalThis.fetch = originalFetch
  failureNotificationWait.mockRestore()
  cardRateWait.mockRestore()
})

function turnState(cardId = 'card_session_turn'): any {
  return {
    cardId,
    provider: 'codex',
    model: 'gpt-5.6-sol',
    effort: 'xhigh',
    messageId: 'om_session_turn',
    userOpenId: 'ou_user',
    trigger: 'user_message',
    toolCount: 0,
    toolByUseId: new Map(),
    planSteps: [],
    planExplanation: null,
    planUpdateCount: 0,
    goalUpdateCount: 0,
    contextCompactCount: 0,
    contextCompactionPending: new Map(),
    contextCompactionCompleted: new Set(),
    contextCompactionCompleting: new Set(),
    contextCompactionEndOnly: new Map(),
    lastContextCompactionCompletedAt: 0,
    lastContextCompactionWasAnonymous: false,
    toolBatches: new Map(),
    openBatchI: null,
    taskCreateI: null,
    taskUpdateI: null,
    taskLiveInserted: false,
    planLiveInserted: false,
    assistantSegmentCount: 0,
    currentAssistantSegmentId: null,
    currentAssistantText: '',
    segmentTexts: new Map(),
    startedAt: Date.now(),
    footerStatusHandle: null,
    footerStatusStartedAt: 0,
    footerStatusLabel: null,
    rotating: null,
    rotateCount: 0,
    failureRotateCount: 0,
    cardCapacityFailures: new Map(),
    cardWriteFailureNotices: new Set(),
    cardRotationFailed: false,
    outboundSeenPaths: new Set(),
    outboundSentPaths: new Set(),
  }
}

/** Real Drive batches for this session's turns: each upload hangs until the test releases it, a cancelled one rejects. */
function holdDriveUploads(session: any) {
  const receipts: FileDeliverySnapshot[] = []
  const releases: Array<() => void> = []
  session.createFileDeliveryForTurn = () => new FileDeliveryBatch({
    chatId: 'chat_id', managerOpenId: 'ou_user', projectName: 'drive', createdAt: Date.now(),
  }, {
    resolveFolder: async () => ({ token: 'folder', url: 'https://example.feishu.cn/drive/folder/folder' }),
    uploadFile: async (path, _folder, onUploaded, signal) => {
      await new Promise<void>((resolve, reject) => {
        releases.push(resolve)
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      const file = { token: basename(path), name: basename(path), bytes: 1, url: 'https://example.feishu.cn/file/drive' }
      onUploaded(file)
      return file
    },
    sendCard: async snapshot => { receipts.push(structuredClone(snapshot)); return `om_receipt_${receipts.length}` },
    persist: () => {},
    reportError: async message => { throw new Error(message) },
  })
  return { releases, receipts, cards: () => receipts.map(receipt => receipt.files.map(file => `${file.name} ${file.status}`)) }
}

async function waitUntil(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('condition timed out')
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}

/** 执行中追加的消息送进任务时，末尾附一句提示。 */
const noted = (text: string): string => `${text}\n\n${STEERING_NOTE}`

describe('Session in-flight user guidance', () => {
  function running(provider: 'codex' | 'claude' | 'dsh' = 'codex') {
    const session = new Session('steering', 'chat_id') as any
    const proc = new FakeAgentProc(provider, 'steering-session') as any
    session.proc = proc
    session.selectedProvider = provider
    session.wireProc(proc)
    session.initCount = 1
    session.turnCounter = 1
    session.status = 'working'
    const turn = turnState('card_steering')
    turn.provider = provider
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 2)
    return { session, proc, turn }
  }

  test('a message added mid-task asks for the answer through send_to_user when the process has it', async () => {
    const { session, proc } = running('claude')
    const steered: string[] = []
    proc.userMessageTool = USER_MESSAGE_TOOL
    proc.steerUserText = async (text: string) => { steered.push(text); return true }
    try {
      await session.onUserMessage('端口是多少？', [], 'ou_user', 'om_guidance')
      await session.steeringSend
      expect(steered).toEqual([withSteeringNote('端口是多少？', USER_MESSAGE_TOOL)])
      expect(steered[0]).toContain(`用 ${USER_MESSAGE_TOOL} 工具回答`)
    } finally { session.dispose() }
  })

  for (const provider of ['codex', 'claude', 'dsh'] as const) {
    test(`${provider} waits for native consumption before changing the presentation card`, async () => {
      const { session, proc, turn } = running(provider)
      const steered: any[] = []
      proc.steerUserText = async (...args: any[]) => { steered.push(args); return true }
      try {
        await session.onUserMessage('请先检查这里', ['/tmp/context.txt'], 'ou_user', 'om_guidance')
        await session.steeringSend
        expect(steered).toEqual([[noted('[file: /tmp/context.txt]\n请先检查这里'), [], expect.any(String), 'user_message']])
        expect(proc.sentTexts).toEqual([])
        expect(session.currentTurn).toBe(turn)
        expect(session.pendingMidTurnMsgs).toEqual([])
        expect(session.pendingUserMessageCount).toBe(0)
        expect(session.pendingReactionIds.size).toBe(1)
        expect(sentCards).toEqual([])
        expect(turn.cardId).toBe('card_steering')
        proc.emit('assistant_text', { text: '提交之后仍未消费的旧任务输出', parentToolUseId: null })
        proc.emit('user_input_consumed', { inputId: steered[0][2] })
        proc.emit('input_batch_end', { itemId: 'next-reasoning' })
        await waitUntil(() => session.steeringBoundary === null)
        expect(session.pendingReactionIds.size).toBe(0)
        expect(sentCards).toHaveLength(1)
        const nextCard = sentCards[0] as any
        expect(nextCard.body.elements[0].header.title.content).toBe('📥 追加 (1) #1')
        expect(JSON.stringify(nextCard)).toContain('请先检查这里')
        expect(JSON.stringify(nextCard)).not.toContain('前卡写满')
        expect(JSON.stringify(nextCard)).not.toContain(STEERING_NOTE)
        expect(turn.cardId).not.toBe('card_steering')
        expect(cardkit.isDisposed('card_steering')).toBe(true)
        expect(session.turnCounter).toBe(1)
        expect(calls.some(call => call.path === '/cards/card_steering/elements/footer'
          && String(call.body.element).includes('已续至下一张'))).toBe(true)
        proc.emit('assistant_text', { text: '已根据补充调整', parentToolUseId: null })
        proc.emit('assistant_block_stop', { parentToolUseId: null })
        await cardkit.flush(turn.cardId)
        expect(calls.some(call => call.method === 'POST' && call.path === `/cards/${turn.cardId}/elements`
          && String(call.body.elements).includes('已根据补充调整'))).toBe(true)
        const oldWrites = JSON.stringify(calls.filter(call => call.path.startsWith('/cards/card_steering/elements')))
        const newWrites = JSON.stringify(calls.filter(call => call.path.startsWith(`/cards/${turn.cardId}/elements`)))
        expect(oldWrites).toContain('提交之后仍未消费的旧任务输出')
        expect(newWrites).not.toContain('提交之后仍未消费的旧任务输出')
      } finally { await session.closeTurnCard('测试收尾') }
    })
  }

  for (const trigger of ['bg_task_resume', 'scheduled_wakeup'] as const) {
    test(`headless Claude accepts guidance during ${trigger} without waiting for result`, async () => {
      const session = new Session('claude-steering', 'chat_id') as any
      const proc = new ClaudeAgentProcess({ workDir: session.workDir, effort: 'high' }) as any
      proc.started = true
      session.selectedProvider = 'claude'
      session.selectedTokenSourceId = null
      session.wireProc(proc)
      const native = (message: object) => proc.handleMessage({ session_id: 'claude-steering', ...message })
      if (trigger === 'bg_task_resume') {
        native({ type: 'system', subtype: 'task_notification', task_id: 'bg', status: 'completed' })
        native({ type: 'system', subtype: 'init' })
      } else {
        native({ type: 'user', isMeta: true, promptSource: 'sdk', message: { content: '定时检查' } })
      }
      await waitUntil(() => session.currentTurn?.trigger === trigger && !session.openingTurn)
      try {
        await session.onUserMessage('先看日志', [], 'ou_user', 'om_extra')
        await session.steeringSend
        expect(proc.input.size).toBe(1)
        const { value } = await proc.input.next()
        expect(value.priority).toBe('next')
        expect(value.message.content).toEqual([{ type: 'text', text: noted('先看日志') }])
        expect(sentCards).toHaveLength(1)
        expect(deletedReactions).toEqual([])
        native({ type: 'command_lifecycle', command_uuid: value.uuid, state: 'started' })
        native({ type: 'assistant', uuid: 'reply', message: { content: [{ type: 'text', text: '已检查日志' }] } })
        await waitUntil(() => !session.steeringBoundary)
        const replyCard = session.currentTurn.cardId
        native({ type: 'result', subtype: 'success', user_message_uuids: [value.uuid], usage: { input_tokens: 1, output_tokens: 2 } })
        await waitUntil(() => !session.currentTurn && !session.turnCloseInflight.size)
        expect(sentCards).toHaveLength(2)
        expect(JSON.stringify(sentCards[1])).toContain('📥 追加 (1) #1')
        expect(calls.some(call => call.path === `/cards/${replyCard}/elements`
          && String(call.body.elements).includes('已检查日志'))).toBe(true)
        expect(deletedReactions).toEqual([['om_extra', 'reaction_1']])
        expect(session.pendingMidTurnMsgs).toEqual([])
        expect(session.turnCounter).toBe(1)
        expect(sentRawTexts).toEqual([])
      } finally {
        if (session.currentTurn) await session.closeTurnCard('测试收尾')
      }
    })
  }

  test('consumption before RPC receipt fences trailing events and closes the replacement exactly once', async () => {
    const { session, proc, turn } = running()
    let acknowledge!: (accepted: boolean) => void
    let inputId = ''
    proc.steerUserText = (_text: string, _files: string[], id: string) => {
      inputId = id
      return new Promise<boolean>(resolve => { acknowledge = resolve })
    }
    await session.onUserMessage('arriving at completion')
    await waitUntil(() => !!acknowledge)
    proc.emit('user_input_consumed', { inputId })
    proc.emit('assistant_text', { text: 'reply after the boundary', parentToolUseId: null })
    proc.emit('assistant_block_stop', { parentToolUseId: null })
    proc.emit('result', { is_error: false })
    expect(session.currentTurn).toBe(turn)
    acknowledge(true)
    await waitUntil(() => session.currentTurn === null)
    await session.waitForTurnCloses()
    expect(sentCards).toHaveLength(1)
    expect(JSON.stringify(sentCards[0])).toContain('arriving at completion')
    expect(turn.cardId).not.toBe('card_steering')
    expect(cardkit.isDisposed('card_steering')).toBe(true)
    expect(cardkit.isDisposed(turn.cardId)).toBe(true)
    expect(turn.footerStatusHandle).toBeNull()
    expect(calls.some(call => call.method === 'POST' && call.path === `/cards/${turn.cardId}/elements`
      && String(call.body.elements).includes('reply after the boundary'))).toBe(true)
    expect(proc.sentTexts).toEqual([])
    expect(session.pendingMidTurnMsgs).toEqual([])
  })

  test('supplemental waiting reactions clear together when the new card is sent, including consumption before ACK', async () => {
    const { session, proc, turn } = running()
    const ids: string[] = []
    let acknowledge!: (accepted: boolean) => void
    proc.steerUserText = (_text: string, _files: string[], inputId: string) => {
      ids.push(inputId)
      return ids.length === 1 ? new Promise<boolean>(resolve => { acknowledge = resolve }) : Promise.resolve(true)
    }
    let releaseSend!: () => void
    const sendGate = new Promise<void>(resolve => { releaseSend = resolve })
    let releaseConvert!: () => void
    const convertGate = new Promise<void>(resolve => { releaseConvert = resolve })
    let sending = false
    let converting = false
    const originalSend = feishu.sendCard
    const originalConvert = cardkit.convertMessageToCard
    const send = spyOn(feishu, 'sendCard').mockImplementation(async (...args: Parameters<typeof feishu.sendCard>) => {
      sending = true
      await sendGate
      return originalSend(...args)
    })
    const convert = spyOn(cardkit, 'convertMessageToCard').mockImplementation(async (...args: Parameters<typeof cardkit.convertMessageToCard>) => {
      converting = true
      await convertGate
      return originalConvert(...args)
    })
    try {
      await session.onUserMessage('first', [], 'ou_user', 'om_first')
      proc.emit('user_input_consumed', { inputId: ids[0] })
      expect(deletedReactions).toEqual([])
      acknowledge(true)
      await session.steeringSend
      expect(deletedReactions).toEqual([])
      await session.onUserMessage('second', [], 'ou_user', 'om_second')
      await session.steeringSend
      proc.emit('user_input_consumed', { inputId: ids[1] })
      expect([...session.pendingReactionIds.keys()]).toEqual(['om_first', 'om_second'])
      proc.emit('input_batch_end', { itemId: 'next-reasoning' })
      await waitUntil(() => sending)
      expect(sentCards).toEqual([])
      expect(deletedReactions).toEqual([])
      await session.onUserMessage('later batch', [], 'ou_user', 'om_later')
      await session.steeringSend
      releaseSend()
      await waitUntil(() => converting)
      expect(sentCards).toHaveLength(1)
      expect(deletedReactions).toEqual([['om_first', 'reaction_1'], ['om_second', 'reaction_2']])
      expect([...session.pendingReactionIds.keys()]).toEqual(['om_later'])
      // Deletion does not wait for Card Kit setup or the old card's close.
      expect(turn.cardId).toBe('card_steering')
      releaseConvert()
      await waitUntil(() => session.steeringBoundary === null)
      expect(deletedReactions).toHaveLength(2)
    } finally {
      acknowledge?.(true)
      releaseSend(); releaseConvert()
      send.mockRestore(); convert.mockRestore()
      await session.closeTurnCard('测试收尾')
    }
  })

  test('late reaction creation stays waiting before card visibility and is removed if it arrives afterwards', async () => {
    const { session, proc } = running()
    const ids: string[] = []
    const created = new Map<string, (reactionId: string) => void>()
    proc.steerUserText = async (_text: string, _files: string[], inputId: string) => { ids.push(inputId); return true }
    const reaction = spyOn(feishu, 'addReaction').mockImplementation((msgId: string) => new Promise<string>(resolve => { created.set(msgId, resolve) }))
    let releaseSend!: () => void
    const gate = new Promise<void>(resolve => { releaseSend = resolve })
    const originalSend = feishu.sendCard
    const send = spyOn(feishu, 'sendCard').mockImplementation(async (...args: Parameters<typeof feishu.sendCard>) => { await gate; return originalSend(...args) })
    try {
      for (const msgId of ['om_early', 'om_late']) { await session.onUserMessage(msgId, [], 'ou_user', msgId); await session.steeringSend }
      for (const inputId of ids) proc.emit('user_input_consumed', { inputId })
      created.get('om_early')!('rid_early')
      await waitUntil(() => session.pendingReactionIds.get('om_early') === 'rid_early')
      expect(deletedReactions).toEqual([])
      proc.emit('input_batch_end', { itemId: 'next-reasoning' })
      releaseSend()
      await waitUntil(() => session.steeringBoundary === null)
      expect(deletedReactions).toEqual([['om_early', 'rid_early']])
      created.get('om_late')!('rid_late')
      await waitUntil(() => deletedReactions.length === 2)
      expect(deletedReactions).toEqual([['om_early', 'rid_early'], ['om_late', 'rid_late']])
      expect(session.pendingReactionIds.size).toBe(0)
    } finally { releaseSend(); send.mockRestore(); reaction.mockRestore(); await session.closeTurnCard('测试收尾') }
  })

  test('startup input stays pending until turn_started, then steers without waiting for result', async () => {
    const { session, proc } = running()
    const sent: string[] = []
    let nativeActive = false
    proc.steerUserText = async (text: string) => { if (!nativeActive) return false; sent.push(text); return true }
    try {
      await session.onUserMessage('during startup')
      await session.steeringSend
      expect(session.pendingMidTurnMsgs).toHaveLength(1)
      nativeActive = true
      proc.emit('turn_started', { turn_id: 'active' })
      await session.steeringSend
      expect(sent).toEqual([noted('during startup')])
      expect(session.pendingMidTurnMsgs).toEqual([])
      expect(proc.sentTexts).toEqual([])
    } finally { await session.closeTurnCard('测试收尾') }
  })

  test('a turn boundary that lands while a declined submission is in flight retries it once', async () => {
    const { session, proc } = running('dsh')
    const sent: string[] = []
    let attempts = 0
    let decline!: () => void
    let nativeActive = false
    proc.steerUserText = (text: string) => {
      attempts++
      if (nativeActive) { sent.push(text); return Promise.resolve(true) }
      // The native turn this request targeted ends before the backend dispatches it.
      return new Promise<boolean>(resolve => { decline = () => resolve(false) })
    }
    try {
      await session.onUserMessage('during the turn switch')
      await waitUntil(() => !!decline)
      nativeActive = true
      proc.emit('turn_started', { turn_id: 'next' })
      decline()
      await session.steeringSend
      await session.steeringSend
      expect(sent).toEqual([noted('during the turn switch')])
      expect(attempts).toBe(2)
      expect(session.pendingMidTurnMsgs).toEqual([])
      expect(proc.sentTexts).toEqual([])
      // Without a boundary during the request, a declined submission waits for the next one instead of spinning.
      nativeActive = false
      await session.onUserMessage('still between turns')
      decline()
      await session.steeringSend
      expect(attempts).toBe(3)
      expect(session.pendingMidTurnMsgs).toHaveLength(1)
    } finally { await session.closeTurnCard('测试收尾') }
  })

  test('uncertain steering failures are visible and are never replayed after result', async () => {
    const { session, proc } = running()
    proc.steerUserText = async () => { throw new Error('turn/steer response lost') }
    await session.onUserMessage('must execute once')
    await session.steeringSend
    expect(sentRawTexts.some(text => text.includes('turn/steer response lost') && text.includes('未自动重发'))).toBe(true)
    proc.emit('result', { is_error: false })
    await session.waitForTurnCloses()
    expect(session.pendingMidTurnMsgs).toEqual([])
    expect(proc.sentTexts).toEqual([])
    expect(session.currentTurn).toBeNull()
  })

  test('messages arriving during a steering request remain ordered and are coalesced once', async () => {
    const { session, proc } = running()
    const sent: string[] = []
    const ids: string[] = []
    let acknowledge!: (accepted: boolean) => void
    proc.steerUserText = (text: string, _files: string[], id: string) => {
      sent.push(text)
      ids.push(id)
      return sent.length === 1 ? new Promise<boolean>(resolve => { acknowledge = resolve }) : Promise.resolve(true)
    }
    try {
      await session.onUserMessage('first')
      await session.onUserMessage('second', ['/tmp/second.txt'])
      await session.onUserMessage('third')
      expect(sent).toEqual([noted('first')])
      acknowledge(true)
      await waitUntil(() => session.steeringSend === null && sent.length === 2)
      // 几条一起送时只附一次。
      expect(sent).toEqual([noted('first'), noted('[file: /tmp/second.txt]\nsecond\n\nthird')])
      expect(sentCards).toEqual([])
      proc.emit('user_input_consumed', { inputId: ids[0] })
      proc.emit('assistant_text', { text: 'between the inputs', parentToolUseId: null })
      proc.emit('assistant_block_stop', { parentToolUseId: null })
      proc.emit('user_input_consumed', { inputId: ids[1] })
      proc.emit('assistant_text', { text: 'after the second input', parentToolUseId: null })
      proc.emit('assistant_block_stop', { parentToolUseId: null })
      await waitUntil(() => session.steeringBoundary === null)
      expect(sentCards).toHaveLength(2)
      expect(JSON.stringify(sentCards[0])).toContain('first')
      expect(JSON.stringify(sentCards[1])).toContain('second')
      expect(JSON.stringify(sentCards[1])).toContain('third')
      expect(JSON.stringify(sentCards[1])).not.toContain('first')
    } finally { await session.closeTurnCard('测试收尾') }
  })

  test('a slash command sent mid-task goes exactly as typed', async () => {
    const { session, proc } = running('claude')
    const sent: string[] = []
    proc.steerUserText = async (text: string) => { sent.push(text); return true }
    try {
      await session.onUserMessage('/review src')
      await session.steeringSend
      expect(sent).toEqual(['/review src'])
    } finally { await session.closeTurnCard('测试收尾') }
  })

  for (const provider of ['codex', 'claude', 'dsh'] as const) {
    test(`${provider} combines the consecutive consumed 2–10 messages into one supplemental card`, async () => {
      const { session, proc, turn } = running(provider)
      const ids: string[] = []
      proc.steerUserText = async (_text: string, _files: string[], id: string) => { ids.push(id); return true }
      try {
        for (let n = 2; n <= 10; n++) {
          await session.onUserMessage(String(n))
          await session.steeringSend
        }
        expect(ids).toHaveLength(9)
        proc.emit('assistant_text', { text: '原消息 1 的回复', parentToolUseId: null })
        proc.emit('assistant_block_stop', { parentToolUseId: null })
        for (const inputId of ids) {
          proc.emit('user_input_consumed', { inputId })
          // Consumption frames may arrive separately with bookkeeping in
          // between; neither a timer nor usage traffic defines a new batch.
          proc.emit('token_usage', { usage: { total_tokens: 1 }, totalUsage: { total_tokens: 1 } })
          proc.emit('assistant_text', { text: '独立子任务输出', parentToolUseId: 'child-task' })
          await new Promise(resolve => setTimeout(resolve, 2))
          expect(sentCards).toEqual([])
        }
        if (provider !== 'claude') proc.emit('input_batch_end', { itemId: 'reasoning-for-all-inputs' })
        proc.emit('assistant_text', { text: '收到，测试消息 1–10 均已接收。', parentToolUseId: null })
        proc.emit('assistant_block_stop', { parentToolUseId: null })
        await waitUntil(() => session.steeringBoundary === null)
        await cardkit.flush(turn.cardId)
        expect(sentCards).toHaveLength(1)
        const input = (sentCards[0] as any).body.elements[0]
        expect(input.header.title.content).toBe('📥 追加 (9) #1')
        expect(input.elements.map((item: any) => item.content)).toEqual(['2', '3', '4', '5', '6', '7', '8', '9', '10'])
        expect(turn.rotateCount).toBe(1)
        const newWrites = JSON.stringify(calls.filter(call => call.path.startsWith(`/cards/${turn.cardId}/elements`)))
        expect(newWrites).toContain('测试消息 1–10 均已接收')
        expect(newWrites).not.toContain('原消息 1 的回复')
      } finally { await session.closeTurnCard('测试收尾') }
    })
  }

  test('a Codex reconnect updates the existing footer without splitting consecutive steering inputs', async () => {
    const { session, proc, turn } = running('codex')
    const ids: string[] = []
    proc.steerUserText = async (_text: string, _files: string[], id: string) => { ids.push(id); return true }
    try {
      for (const text of ['first', 'second']) { await session.onUserMessage(text); await session.steeringSend }
      proc.emit('user_input_consumed', { inputId: ids[0] })
      proc.codexRequestRetry = { reason: 'reconnect', progress: '3/5' }
      proc.emit('codex_request_retry', proc.codexRequestRetry)
      expect(turn.footerStatusLabel).toBe('⏳ Codex 正在重连 3/5')
      expect(session.steeringBoundary.collecting).toBe(true)
      proc.emit('user_input_consumed', { inputId: ids[1] })
      proc.codexRequestRetry = null
      proc.emit('codex_request_retry', null)
      proc.emit('input_batch_end', { itemId: 'next-reasoning' })
      await waitUntil(() => session.steeringBoundary === null)
      expect(sentCards).toHaveLength(1)
      expect((sentCards[0] as any).body.elements[0].header.title.content).toBe('📥 追加 (2) #1')
      expect(turn.footerStatusLabel).not.toContain('重连')
    } finally { await session.closeTurnCard('测试收尾') }
  })

  test('stop releases an input batch waiting for Agent activity without creating a card', async () => {
    const { session, proc } = running()
    proc.steerUserText = async () => true
    await session.onUserMessage('waiting input', [], 'ou_user', 'om_cancelled')
    await session.steeringSend
    proc.emit('user_input_consumed', { inputId: [...session.submittedSteering.keys()][0] })
    expect(session.steeringBoundary.collecting).toBe(true)
    expect(deletedReactions).toEqual([])
    await session.runCommand('stop')
    expect(session.steeringBoundary).toBeNull()
    expect(session.currentTurn).toBeNull()
    expect(sentCards).toEqual([])
    expect(deletedReactions).toEqual([['om_cancelled', 'reaction_1']])
  })

  test('consecutive input runs remain separate across native Agent work while a card is opening', async () => {
    const { session, proc } = running()
    const ids: string[] = []
    proc.steerUserText = async (_text: string, _files: string[], inputId: string) => { ids.push(inputId); return true }
    try {
      for (let n = 2; n <= 7; n++) { await session.onUserMessage(String(n)); await session.steeringSend }
      for (const inputId of ids.slice(0, 2)) proc.emit('user_input_consumed', { inputId })
      proc.emit('input_batch_end', { itemId: 'reasoning-between-input-runs' })
      for (const inputId of ids.slice(2)) proc.emit('user_input_consumed', { inputId })
      proc.emit('assistant_text', { text: 'final output', parentToolUseId: null })
      proc.emit('assistant_block_stop', { parentToolUseId: null })
      await waitUntil(() => session.steeringBoundary === null)
      expect(sentCards).toHaveLength(2)
      expect(sentCards.map((card: any) => card.body.elements[0].header.title.content)).toEqual(['📥 追加 (2) #1', '📥 追加 (4) #1'])
      expect(sentCards.map((card: any) => card.body.elements[0].elements.map((item: any) => item.content))).toEqual([['2', '3'], ['4', '5', '6', '7']])
    } finally { await session.closeTurnCard('测试收尾') }
  })

  test('stop remains callable during an outstanding receipt and never requeues its message', async () => {
    const { session, proc } = running()
    let acknowledge!: (accepted: boolean) => void
    let interrupted = false
    proc.steerUserText = () => new Promise<boolean>(resolve => { acknowledge = resolve })
    proc.sendInterrupt = () => { interrupted = true }
    await session.onUserMessage('do not restart after stop')
    const stop = session.runCommand('stop')
    await waitUntil(() => interrupted)
    acknowledge(false)
    await stop
    expect(session.pendingMidTurnMsgs).toEqual([])
    expect(proc.sentTexts).toEqual([])
    expect(session.currentTurn).toBeNull()
  })

  test('duplicate and unknown consumption events cannot create additional cards', async () => {
    const { session, proc } = running()
    proc.steerUserText = async () => true
    try {
      await session.onUserMessage('one boundary')
      await session.steeringSend
      const inputId = [...session.submittedSteering.keys()][0]
      proc.emit('user_input_consumed', { inputId: 'unknown' })
      expect(sentCards).toEqual([])
      proc.emit('user_input_consumed', { inputId })
      proc.emit('user_input_consumed', { inputId })
      proc.emit('input_batch_end', { itemId: 'next-reasoning' })
      await waitUntil(() => session.steeringBoundary === null)
      expect(sentCards).toHaveLength(1)
    } finally { await session.closeTurnCard('测试收尾') }
  })

  test('a stopped input cannot rotate on a late native consumption notification', async () => {
    const { session, proc } = running()
    proc.steerUserText = async () => true
    await session.onUserMessage('cancel me')
    await session.steeringSend
    const inputId = [...session.submittedSteering.keys()][0]
    await session.runCommand('stop')
    proc.emit('user_input_consumed', { inputId })
    expect(session.steeringBoundary).toBeNull()
    expect(session.submittedSteering.size).toBe(0)
    expect(sentCards).toEqual([])
  })

  test('a terminal result without a consumption boundary reports missing confirmation and does not guess a cut', async () => {
    const { session, proc } = running()
    proc.steerUserText = async () => true
    await session.onUserMessage('no receipt')
    await session.steeringSend
    proc.emit('result', { is_error: false })
    await session.waitForTurnCloses()
    expect(sentCards).toEqual([])
    expect(session.submittedSteering.size).toBe(0)
    expect(sentRawTexts.some(text => text.includes('缺少原生处理位置确认'))).toBe(true)
  })

  test('a result while a submission is still in flight leaves a declined batch for the next input, without an unconfirmed notice', async () => {
    const { session, proc } = running()
    let acknowledge: ((accepted: boolean) => void) | undefined
    // e.g. the backend is still reading an image the steer references when the turn ends
    proc.steerUserText = () => new Promise<boolean>(resolve => { acknowledge = resolve })
    try {
      await session.onUserMessage('slow attachment read')
      await waitUntil(() => acknowledge !== undefined)
      // The card close waits for in-flight submissions, so settle it before awaiting the close.
      proc.emit('result', { is_error: false })
      expect(sentRawTexts.some(text => text.includes('缺少原生处理位置确认'))).toBe(false)
      acknowledge!(false)
      await session.waitForTurnCloses()
      await waitUntil(() => proc.sentTexts.some((text: string) => text.includes('slow attachment read')))
      expect(session.submittedSteering.size).toBe(0)
      expect(sentRawTexts.some(text => text.includes('缺少原生处理位置确认'))).toBe(false)
    } finally { await session.closeTurnCard('测试收尾') }
  })

  test('a submission accepted after its turn ended is reported unconfirmed exactly once', async () => {
    const { session, proc } = running()
    let acknowledge: ((accepted: boolean) => void) | undefined
    proc.steerUserText = () => new Promise<boolean>(resolve => { acknowledge = resolve })
    await session.onUserMessage('late receipt')
    await waitUntil(() => acknowledge !== undefined)
    proc.emit('result', { is_error: false })
    expect(sentRawTexts.some(text => text.includes('缺少原生处理位置确认'))).toBe(false)
    acknowledge!(true)
    await session.waitForTurnCloses()
    await waitUntil(() => sentRawTexts.some(text => text.includes('缺少原生处理位置确认')))
    expect(session.submittedSteering.size).toBe(0)
    expect(sentRawTexts.filter(text => text.includes('缺少原生处理位置确认'))).toHaveLength(1)
    expect(proc.sentTexts).toEqual([])
  })

  test('a process without the steering capability retains the existing next-turn input batch', async () => {
    const { session, proc } = running()
    proc.steerUserText = undefined
    try {
      await session.onUserMessage('next task')
      expect(session.pendingMidTurnMsgs.map((msg: any) => msg.text)).toEqual(['next task'])
      expect(proc.sentTexts).toEqual([])
    } finally { session.pendingMidTurnMsgs = []; await session.closeTurnCard('测试收尾') }
  })

  test('native consumption seals all earlier text and preserves later output across a slow card handoff', async () => {
    const { session, proc, turn } = running()
    proc.steerUserText = async () => true
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const originalSend = feishu.sendCard
    const send = spyOn(feishu, 'sendCard').mockImplementation(async (...args: Parameters<typeof feishu.sendCard>) => {
      await gate
      return originalSend(...args)
    })
    try {
      session.appendAssistant('已经完成的前文')
      session.finalizeCurrentAssistantSegment()
      await cardkit.flush(turn.cardId)
      session.appendAssistant('仍在生成的正文')
      turn.toolByUseId.set('ongoing-read', { i: 0, name: 'Read', input: { file_path: '/tmp/steering.txt' } })
      turn.toolCount = 1
      await session.onUserMessage('补充要求')
      await session.steeringSend
      expect(sentCards).toEqual([])
      expect(turn.currentAssistantText).toBe('仍在生成的正文')
      const inputId = [...session.submittedSteering.keys()][0]
      proc.emit('user_input_consumed', { inputId })
      proc.emit('tool_result', { tool_use_id: 'ongoing-read', content: '文件读取结果', is_error: false, parentToolUseId: null })
      proc.emit('assistant_text', { text: '从补充位置继续', parentToolUseId: null })
      proc.emit('assistant_block_stop', { parentToolUseId: null })
      await Promise.resolve()
      expect(turn.cardId).toBe('card_steering')
      expect(turn.toolByUseId.get('ongoing-read').output).toBeUndefined()
      release()
      await waitUntil(() => session.steeringBoundary === null)
      await cardkit.flush(turn.cardId)
      const newWrites = JSON.stringify(calls.filter(call => call.path.startsWith(`/cards/${turn.cardId}/elements`)))
      expect(newWrites).toContain('从补充位置继续')
      expect(newWrites).not.toContain('仍在生成的正文')
      const oldWrites = JSON.stringify(calls.filter(call => call.path.startsWith('/cards/card_steering/elements')))
      expect(oldWrites).toContain('仍在生成的正文')
      expect(oldWrites).not.toContain('从补充位置继续')
      expect(turn.toolByUseId.get('ongoing-read').output).toBe('文件读取结果')
      expect(calls.some(call => call.method === 'PUT' && call.path === `/cards/${turn.cardId}/elements/tool_0`
        && String(call.body.element).includes('✅'))).toBe(true)
      expect(newWrites).not.toContain('已经完成的前文')
    } finally { release(); send.mockRestore(); await session.closeTurnCard('测试收尾') }
  })

  test('a supplemental card failure reports the accepted input without resending it or starting capacity recovery', async () => {
    const { session, proc, turn } = running()
    const steered: string[] = []
    proc.steerUserText = async (text: string) => { steered.push(text); return true }
    const sendCard = spyOn(feishu, 'sendCard').mockResolvedValue(null)
    try {
      await session.onUserMessage('送达一次即可', [], 'ou_user', 'om_card_failed')
      await session.steeringSend
      proc.emit('user_input_consumed', { inputId: [...session.submittedSteering.keys()][0] })
      proc.emit('input_batch_end', { itemId: 'next-reasoning' })
      await waitUntil(() => session.steeringBoundary === null)
      expect(steered).toEqual([noted('送达一次即可')])
      expect(turn.cardId).toBe('card_steering')
      expect(turn.cardRotationFailed).toBe(false)
      expect(session.pendingMidTurnMsgs).toEqual([])
      expect(deletedReactions).toEqual([])
      expect(session.pendingReactionIds.has('om_card_failed')).toBe(true)
      expect(sentRawTexts.some(text => text.includes('追加消息已交给 Agent，但新卡片发送失败'))).toBe(true)
    } finally { sendCard.mockRestore(); await session.closeTurnCard('测试收尾') }
    expect(deletedReactions).toEqual([['om_card_failed', 'reaction_1']])
  })
})

describe('Session automatic file delivery', () => {
  let fileDir: string
  beforeEach(() => { fileDir = mkdtempSync(join(tmpdir(), 'lodestar-delivery-test-')) })
  afterEach(() => { rmSync(fileDir, { recursive: true, force: true }) })
  const localFile = (name: string, bytes = feishu.MAX_UPLOAD_BYTES + 1): string => {
    const path = join(fileDir, name)
    const fd = openSync(path, 'w')
    try { ftruncateSync(fd, bytes) } finally { closeSync(fd) }
    return path
  }

  test('replying to a delivery card restores one file in the same folder without starting an agent or changing grants', async () => {
    const { FILE_DELIVERIES_DIR } = await import('./paths')
    const { mkdirSync, readFileSync, existsSync } = await import('node:fs')
    const { groupFileDelivery } = await import('./file-delivery-runtime')
    const { feishuDrive } = await import('./feishu-drive')
    const session = new Session('merge-project', 'merge-chat') as any
    const folder = { name: 'merge-project', token: 'folder', url: 'https://example.test/folder' }
    const parts = [1, 2].map(i => ({ token: 'vol' + i, bytes: 2, name: 'clip.mp4.00' + i, url: 'https://example.test/' + i }))
    const receipt = join(FILE_DELIVERIES_DIR, 'merge-old.json')
    mkdirSync(FILE_DELIVERIES_DIR, { recursive: true })
    writeFileSync(receipt, JSON.stringify({
      version: 1, chatId: 'merge-chat', messageId: 'original-card', folderAccessReady: true, folder,
      files: [{ name: 'clip.mp4', status: 'ready', splitKind: 'raw', bytes: 4, totalParts: 2, parts }],
    }))
    const get = spyOn(groupFileDelivery, 'get').mockReturnValue(folder)
    const grant = spyOn(groupFileDelivery, 'resolveFolder').mockRejectedValue(new Error('must not change access'))
    let merged = ''
    const download = spyOn(feishuDrive, 'downloadVolumes').mockImplementation(async (_folder, _parts, handle) => {
      await handle.writeFile('abcd')
    })
    const upload = spyOn(feishuDrive, 'uploadDeliverable').mockImplementation(async (path, _folder, progress) => {
      merged = path
      const outcome = { bytes: 4, file: { name: 'clip.mp4', token: 'complete', bytes: 4, url: 'https://example.test/' + readFileSync(path, 'utf8') } }
      progress(outcome)
      return outcome
    })
    try {
      expect(await session.runCommand('请帮忙合并分卷')).toBe(false)
      expect(await session.runCommand('合并分卷', 'user', 'reply', undefined, 'original-card')).toBe(true)
      await session.volumeMerge
      expect(download).toHaveBeenCalledTimes(1)
      expect(upload.mock.calls[0]?.[4]).toEqual(parts)
      expect(grant).not.toHaveBeenCalled()
      expect(JSON.stringify(sentCards)).toContain('[clip.mp4](https://example.test/abcd)')
      expect(existsSync(merged)).toBe(false)
      expect(session.fileDeliveries.size).toBe(0)
      expect(session.proc).toBeFalsy()
      // The merge is over: a later stop does not claim to have ended it.
      await session.runCommand('stop')
      expect(sentTexts.join('\n')).not.toContain('已停止合并分卷')
      expect(JSON.stringify(sentCards.at(-1))).toContain('当前没有正在执行的 turn')
    } finally {
      get.mockRestore(); grant.mockRestore(); download.mockRestore(); upload.mockRestore()
      rmSync(receipt, { force: true })
      session.dispose()
    }
  })

  test('a volume merge does not block the chat; stop ends it during download and leaves other files alone', async () => {
    const runtime = await import('./file-delivery-runtime')
    const session = new Session('merge-stop', 'merge-chat') as any
    const merge = spyOn(runtime, 'mergeDeliveryVolumes').mockImplementation(async (_context, _message, _index, signal) => {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    })
    try {
      await session.runCommand('合并分卷 2', 'user', 'reply', undefined, 'original-card')
      const work = session.volumeMerge
      await session.runCommand('合并分卷 2', 'user', 'duplicate', undefined, 'original-card')
      expect(merge).toHaveBeenCalledTimes(1)
      expect(merge.mock.calls[0]?.slice(1, 3)).toEqual(['original-card', 2])
      const image = session.registerFileOperation()
      await session.runCommand('stop')
      await work
      expect(merge.mock.calls[0]?.[3].aborted).toBe(true)
      expect(image.signal.aborted).toBe(false)
      expect(session.fileDeliveries.size).toBe(1)
      expect(sentTexts.filter(text => text.startsWith('🛑'))).toEqual(['🛑 已停止合并分卷，原分卷保留'])
      // Something was stopped, so the user is not told that nothing was running.
      expect(sentCards).toEqual([])
      image.release()
    } finally { merge.mockRestore(); session.dispose() }
  })

  test.each(['codex', 'claude', 'dsh'] as const)('%s routes files in main, BTW and WT sessions without changing user input', async provider => {
    const small = localFile('report.pdf', 1024)
    const large = localFile('video.mp4')
    for (const name of ['project', 'project*0917-1234', 'project[feature]']) {
      const session = new Session(name, name) as any
      const proc = new FakeAgentProc(provider)
      const cloudPaths: string[] = []
      session.proc = proc
      session.currentTurn = turnState()
      session.createFileDeliveryForTurn = () => ({ add: (path: string) => cloudPaths.push(path), finish: async () => cloudPaths, cancel: () => false })
      await session.sendClaimedUserText(proc, '生成报告和视频')
      session.sendOutboundPath(small, 'send marker')
      session.sendOutboundPath(large, 'send marker')
      expect(sentLocalFiles).toContainEqual([name, small])
      expect(cloudPaths).toEqual([large])
      expect(proc.sentTexts).toEqual(['生成报告和视频'])
      session.dispose()
    }
  })

  test('sends files up to exactly 30 MiB to chat and larger files to Drive within the same turn', async () => {
    const session = new Session('mixed-files', 'chat') as any
    const turn = turnState('card_mixed_files')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const cloudPaths: string[] = []
    session.createFileDeliveryForTurn = () => ({ add: (path: string) => cloudPaths.push(path), finish: async () => cloudPaths, cancel: () => false })
    const tiny = localFile('report.pdf', 1)
    const boundary = localFile('boundary.zip', 30 * 1024 * 1024)
    const oversized = localFile('oversized.zip', 30 * 1024 * 1024 + 1)
    const image = localFile('image.png', 1024)
    for (const path of [tiny, boundary, oversized, image, boundary, oversized]) session.sendOutboundPath(path, 'send marker')
    expect(sentLocalFiles).toEqual([['chat', tiny], ['chat', boundary], ['chat', image]])
    expect(cloudPaths).toEqual([oversized])
    // Both channels count at the turn close, once delivered.
    expect(turn.outboundSentPaths.size).toBe(0)
    await session.closeTurnCard()
    expect(turn.outboundSentPaths).toEqual(new Set([tiny, boundary, image, oversized]))
    expect(sentCards).toHaveLength(0)
    expect(session.fileDeliveries.size).toBe(0)
  })

  test('the turn close waits for chat attachments and 📎 counts only those that reached the chat', async () => {
    const session = new Session('attachment-count', 'chat') as any
    const turn = turnState('card_attachment_count')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const settled: Array<() => void> = []
    const results = new Map<string, boolean>()
    const upload = spyOn(feishu, 'uploadAndSend').mockImplementation((_chatId: string, path: string) =>
      new Promise<boolean>(resolve => { settled.push(() => resolve(results.get(path)!)) }))
    try {
      const delivered = localFile('delivered.pdf', 1024)
      const rejected = localFile('rejected.pdf', 1024)
      results.set(delivered, true).set(rejected, false)
      session.sendOutboundPath(delivered, 'send marker')
      session.sendOutboundPath(rejected, 'send marker')
      const closed = session.closeTurnCard()
      // Still uploading: the card stays open and nothing has reached the chat yet.
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(cardkit.isDisposed(turn.cardId)).toBe(false)
      expect(turn.outboundSentPaths.size).toBe(0)
      for (const settle of settled) settle()
      await closed
      // uploadAndSend posts its own failure notice; the footer must not count that file.
      expect(turn.outboundSentPaths).toEqual(new Set([delivered]))
      const footer = calls.find(call => call.method === 'PUT' && call.path === `/cards/${turn.cardId}/elements/footer`)
      expect(JSON.stringify(footer?.body)).toContain('📎 1')
      expect(cardkit.isDisposed(turn.cardId)).toBe(true)
      expect(session.fileDeliveries.size).toBe(0)
      expect(sentTexts).toEqual([])
    } finally { upload.mockRestore() }
  })

  test.each(['during the turn', 'after the turn was captured'] as const)('kill cancels chat attachments %s: kept uploads stay, the rest is reported once', async mode => {
    const session = new Session('attachment-kill', 'chat_id') as any
    session.proc = new FakeAgentProc('claude', 'attachment-kill-talk')
    session.wireProc(session.proc)
    const turn = turnState(`card_attachment_kill_${mode === 'during the turn' ? 'live' : 'captured'}`)
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const signals: AbortSignal[] = []
    const upload = spyOn(feishu, 'uploadAndSend').mockImplementation((_chatId: string, path: string, signal?: AbortSignal) => {
      signals.push(signal!)
      if (path.endsWith('sent.pdf')) return Promise.resolve(true)
      return new Promise<boolean>((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }))
    })
    try {
      const sent = localFile('sent.pdf', 1024)
      session.sendOutboundPath(sent, 'send marker')
      session.sendOutboundPath(localFile('slow.zip', 1024), 'send marker')
      if (mode === 'after the turn was captured') {
        void session.closeTurnCard()
        expect(session.currentTurn).toBeNull()
      }
      await session.runCommand('kill', 'ou_user')
      await session.waitForTurnCloses()
      expect(signals).toHaveLength(2)
      expect(signals.every(signal => signal.aborted)).toBe(true)
      expect(signals[1]!.reason.message).toBe('已终止')
      expect(turn.outboundSentPaths).toEqual(new Set([sent]))
      // One notice for the kill, naming what did not go out.
      expect(sentTexts.filter(text => text.startsWith('🛑'))).toEqual(['🛑 已取消未完成的文件上传，已上传文件保留（未发出：slow.zip）'])
      expect(cardkit.isDisposed(turn.cardId)).toBe(true)
      expect(session.fileDeliveries.size).toBe(0)
    } finally { upload.mockRestore() }
  })

  test('kill and daemon shutdown cancel chat attachments of a closing turn as well', async () => {
    const session = new Session('attachment-kill', 'chat_id') as any
    const turn = turnState('card_attachment_kill')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const signals: AbortSignal[] = []
    const upload = spyOn(feishu, 'uploadAndSend').mockImplementation((_chatId: string, _path: string, signal?: AbortSignal) => {
      signals.push(signal!)
      return new Promise<boolean>((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }))
    })
    try {
      session.sendOutboundPath(localFile('video.mov', 1024), 'send marker')
      const close = session.closeTurnCard()
      await session.stop('已终止', { announce: false })
      await close
      expect(signals[0]!.aborted).toBe(true)
      expect(signals[0]!.reason.message).toBe('已终止')
      expect(turn.outboundSentPaths.size).toBe(0)
      expect(sentTexts).toEqual(['🛑 已取消未完成的文件上传，已上传文件保留（未发出：video.mov）'])
      expect(session.fileDeliveries.size).toBe(0)
    } finally { upload.mockRestore() }
  })

  describe('the turn ends early, by a crash or a stop, while files are still uploading', () => {
    /** A Claude session with an open turn. Chat uploads hang until the test settles them; a cancelled one rejects like the real `uploadAndSend`. */
    function running(cardId: string) {
      const session = new Session('crash-upload', 'chat_id') as any
      const proc = new FakeAgentProc('claude', 'crash-upload-talk') as any
      session.selectedProvider = 'claude'
      session.selectedTokenSourceId = null
      Object.defineProperty(session, 'workDir', { value: process.cwd() })
      session.proc = proc
      session.wireProc(proc)
      proc.emit('init', { session_id: 'crash-upload-talk' })
      const started: any[] = []
      session.spawnAgent = () => {
        const next = new FakeAgentProc('claude', 'crash-upload-talk') as any
        started.push(next)
        return next
      }
      const turn = turnState(cardId)
      session.currentTurn = turn
      session.status = 'working'
      cardkit.recordCardCreated(cardId, 1)
      const uploads: Array<{ name: string; signal: AbortSignal; settle: (sent: boolean) => void }> = []
      const upload = spyOn(feishu, 'uploadAndSend').mockImplementation((_chatId: string, path: string, signal?: AbortSignal) =>
        new Promise<boolean>((resolve, reject) => {
          uploads.push({ name: basename(path), signal: signal!, settle: resolve })
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
        }))
      const crash = (from = session.proc) => {
        from.alive = false
        from.emit('exit', { code: 1, signal: null, expected: false })
      }
      /** End the turn early; the crash cleanup and the stop command are both done when it returns. */
      const end = async (how: 'crash' | 'stop') => {
        if (how === 'stop') return expect(await settlesSoon(session.runCommand('stop', 'ou_user'))).toBe(true)
        crash()
        await waitUntil(() => crashNotices().length === 1)
      }
      const release = async () => {
        for (const item of uploads) item.settle(true)
        await waitUntil(() => session.fileDeliveries.size === 0)
        upload.mockRestore()
      }
      return { session, turn, uploads, crash, end, release, started }
    }
    const endings: Array<'crash' | 'stop'> = ['crash', 'stop']
    const terminal = { crash: '异常退出', stop: '🛑 打断' }
    const crashNotices = () => sentTexts.filter(text => text.includes('异常退出'))
    const cancelNotices = () => sentTexts.filter(text => text.startsWith('🛑'))
    const footerOf = (cardId: string) => calls.filter(call => call.path === `/cards/${cardId}/elements/footer`).map(call => String(call.body?.element)).at(-1) ?? ''
    const settlesSoon = (work: Promise<unknown>) =>
      Promise.race([work.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1000))])

    test('the crash notice, the card and the next message do not wait; the file still goes out once', async () => {
      const { session, turn, uploads, crash, release, started } = running('card_crash_upload')
      try {
        session.sendOutboundPath(localFile('sent.pdf', 1024), 'send marker')
        session.sendOutboundPath(localFile('slow.zip', 1024), 'send marker')
        uploads[0]!.settle(true)
        await Promise.resolve()
        crash()
        await waitUntil(() => crashNotices().length === 1)
        // Only the file that had reached the chat is counted; the card and the phone push are final already.
        expect(footerOf(turn.cardId)).toContain('异常退出')
        expect(footerOf(turn.cardId)).toContain('📎 1')
        expect(cardkit.isDisposed(turn.cardId)).toBe(true)
        expect(urgentPushes).toEqual([['om_session_turn', ['ou_user']]])
        expect(crashNotices()[0]).toContain('还没传完的文件会继续传')

        expect(await settlesSoon(session.onUserMessage('继续', [], 'ou_user', 'om_next'))).toBe(true)
        expect(started[0].sentTexts).toEqual(['继续'])
        expect(uploads[1]!.signal.aborted).toBe(false)
        expect(session.fileDeliveries.size).toBe(1)

        uploads[1]!.settle(true)
        await waitUntil(() => session.fileDeliveries.size === 0)
        expect(uploads.map(item => item.name)).toEqual(['sent.pdf', 'slow.zip'])
        expect(cancelNotices()).toEqual([])
        expect(crashNotices()).toHaveLength(1)
      } finally { await release() }
    })

    test('stop closes the card at once and lets the file finish; the next message does not wait for it', async () => {
      const { session, turn, uploads, end, release } = running('card_stop_upload')
      try {
        session.sendOutboundPath(localFile('sent.pdf', 1024), 'send marker')
        session.sendOutboundPath(localFile('slow.zip', 1024), 'send marker')
        uploads[0]!.settle(true)
        await Promise.resolve()
        await end('stop')
        expect(footerOf(turn.cardId)).toContain('🛑 打断')
        expect(footerOf(turn.cardId)).toContain('📎 1')
        expect(cardkit.isDisposed(turn.cardId)).toBe(true)

        expect(await settlesSoon(session.onUserMessage('继续', [], 'ou_user', 'om_next'))).toBe(true)
        expect(session.proc.sentTexts).toEqual(['继续'])
        expect(uploads[1]!.signal.aborted).toBe(false)
        expect(session.fileDeliveries.size).toBe(1)
        uploads[1]!.settle(true)
        await waitUntil(() => session.fileDeliveries.size === 0)
        expect(uploads.map(item => item.name)).toEqual(['sent.pdf', 'slow.zip'])
        expect(cancelNotices()).toEqual([])
      } finally { await release() }
    })

    test('stop when only the files are left says they go on and how to cancel them', async () => {
      const { session, turn, uploads, end, release } = running('card_stop_closing')
      try {
        session.sendOutboundPath(localFile('slow.zip', 1024), 'send marker')
        const closed = session.closeTurnCard()
        session.status = 'idle'
        await end('stop')
        expect(JSON.stringify(sentCards)).toContain('当前没有正在执行的 turn，没传完的文件会继续传，发 kill 可取消')
        expect(uploads[0]!.signal.aborted).toBe(false)
        uploads[0]!.settle(true)
        await closed
        expect(footerOf(turn.cardId)).toContain('✅')
        expect(footerOf(turn.cardId)).toContain('📎 1')
      } finally { await release() }
    })

    test('stop that only drops a queued message does not wait for the files of the turn before it', async () => {
      const { session, uploads, end, release } = running('card_stop_queued')
      try {
        session.sendOutboundPath(localFile('slow.zip', 1024), 'send marker')
        void session.closeTurnCard()
        session.pendingMidTurnMsgs = [{ text: '排队的消息', wireText: '排队的消息', userOpenId: 'ou_user', msgId: 'om_queued' }]
        await end('stop')
        expect(addedReactions).toContainEqual(['om_queued', 'CrossMark'])
        expect(uploads[0]!.signal.aborted).toBe(false)
      } finally { await release() }
    })

    test('stop during a quota wait ends the process and waits for neither turn\'s files', async () => {
      const { session, turn, uploads, end, release } = running('card_stop_quota_old')
      try {
        session.sendOutboundPath(localFile('old.zip', 1024), 'send marker')
        void session.closeTurnCard()
        const waiting = turnState('card_stop_quota')
        session.currentTurn = waiting
        cardkit.recordCardCreated(waiting.cardId, 1)
        session.sendOutboundPath(localFile('new.zip', 1024), 'send marker')
        const proc = session.proc
        proc.turnRetry = { reason: 'quota', phase: 'waiting', attempt: 0, delayMs: 60_000, message: '暂无可用账号 · 自动等待恢复' }
        await end('stop')
        expect(proc.killCalls).toBe(1)
        expect(footerOf(waiting.cardId)).toContain('🛑 已取消额度恢复')
        expect(cardkit.isDisposed(turn.cardId)).toBe(false)
        expect(uploads.map(item => item.signal.aborted)).toEqual([false, false])
        for (const item of uploads) item.settle(true)
        await waitUntil(() => session.fileDeliveries.size === 0 && cardkit.isDisposed(turn.cardId))
        expect(footerOf(turn.cardId)).toContain('📎 1')
        expect(cancelNotices()).toEqual([])
      } finally { await release() }
    })

    test.each([
      ['crash', 'before'], ['crash', 'after'], ['stop', 'before'], ['stop', 'after'],
    ] as const)('kill after a %s, %s the next message, cancels the upload and names it once', async (how, when) => {
      const { session, uploads, end, release } = running(`card_kill_after_${how}_${when}`)
      try {
        session.sendOutboundPath(localFile('slow.zip', 1024), 'send marker')
        await end(how)
        if (when === 'after') expect(await settlesSoon(session.onUserMessage('继续', [], 'ou_user', 'om_next'))).toBe(true)
        expect(await settlesSoon(session.runCommand('kill', 'ou_user'))).toBe(true)
        expect(uploads[0]!.signal.aborted).toBe(true)
        expect(session.fileDeliveries.size).toBe(0)
        expect(cancelNotices()).toEqual(['🛑 已取消未完成的文件上传，已上传文件保留（未发出：slow.zip）'])
      } finally { await release() }
    })

    test.each(endings)('kill names the files of the turn before the %s and of the turn after it', async how => {
      const { session, uploads, end, release } = running(`card_kill_both_${how}`)
      try {
        session.sendOutboundPath(localFile('first.zip', 1024), 'send marker')
        await end(how)
        expect(await settlesSoon(session.onUserMessage('继续', [], 'ou_user', 'om_next'))).toBe(true)
        session.sendOutboundPath(localFile('second.zip', 1024), 'send marker')
        expect(await settlesSoon(session.runCommand('kill', 'ou_user'))).toBe(true)
        expect(session.fileDeliveries.size).toBe(0)
        expect(uploads.every(item => item.signal.aborted)).toBe(true)
        expect(cancelNotices().map(text => text.match(/未发出：(.*)）/)?.[1]).sort()).toEqual(['first.zip', 'second.zip'])
      } finally { await release() }
    })

    test.each(endings)('a daemon shutdown after the %s still says which file was cancelled before it returns', async how => {
      const { session, uploads, end, release } = running(`card_shutdown_after_${how}`)
      try {
        session.sendOutboundPath(localFile('slow.zip', 1024), 'send marker')
        await end(how)
        // The daemon exits as soon as this returns, so a notice still on its way would be lost.
        const told: string[] = []
        const send = spyOn(feishu, 'sendText').mockImplementation(async (_chatId: string, text: string) => {
          await new Promise(resolve => setTimeout(resolve, 20))
          told.push(text)
          return 'om_notice'
        })
        try { await session.stop('daemon SIGTERM', { announce: false }) } finally { send.mockRestore() }
        expect(uploads[0]!.signal.aborted).toBe(true)
        expect(told).toEqual(['🛑 已取消未完成的文件上传，已上传文件保留（未发出：slow.zip）'])
        expect(session.fileDeliveries.size).toBe(0)
      } finally { await release() }
    })

    test.each(endings)('%s: a Drive upload goes on and publishes its delivery card afterwards', async how => {
      const { session, turn, end, release } = running(`card_${how}_drive`)
      const large = localFile('video.mp4')
      let published!: (paths: string[]) => void
      let finishes = 0
      let cancelled = false
      session.createFileDeliveryForTurn = () => ({
        add: () => {}, cancel: () => { cancelled = true; return true },
        finish: () => { finishes++; return new Promise<string[]>(resolve => { published = resolve }) },
      })
      try {
        session.sendOutboundPath(large, 'send marker')
        await end(how)
        expect(cardkit.isDisposed(turn.cardId)).toBe(true)
        expect(session.fileDeliveries.size).toBe(1)
        expect([finishes, cancelled]).toEqual([1, false])
        published([large])
        await waitUntil(() => session.fileDeliveries.size === 0)
        expect(finishes).toBe(1)
      } finally { published?.([large]); await release() }
    })

    test.each(endings)('%s: Drive files whose card went out before count on the closing card', async how => {
      const { session, turn, end, release } = running(`card_${how}_drive_sent`)
      const { releases, receipts, cards } = holdDriveUploads(session)
      try {
        session.sendOutboundPath(localFile('sent.mp4'), 'send marker')
        await waitUntil(() => releases.length === 1)
        releases[0]!()
        await waitUntil(() => receipts.length === 1)
        session.sendOutboundPath(localFile('slow.zip'), 'send marker')
        await waitUntil(() => releases.length === 2)
        await end(how)
        expect(footerOf(turn.cardId)).toContain(terminal[how])
        expect(footerOf(turn.cardId)).toContain('📎 1')
        if (how === 'crash') expect(crashNotices()[0]).toContain('还没传完的文件会继续传')
        releases[1]!()
        await waitUntil(() => session.fileDeliveries.size === 0)
        expect(cards()).toEqual([['sent.mp4 ready'], ['slow.zip ready']])
      } finally { for (const settle of releases) settle(); await release() }
    })

    test.each(endings)('%s: a generated image that finishes after the card closed arrives as one separate message', async how => {
      const { session, turn, end, release } = running(`card_${how}_image`)
      let uploaded!: (key: string) => void
      setImageUploadHandler(() => new Promise(resolve => { uploaded = resolve }))
      try {
        sessionTools.addTool(session, 'img', 'ImageGeneration', { revisedPrompt: 'picture' })
        sessionTools.completeTool(session, 'img', '/tmp/generated.png', false)
        await end(how)
        expect(cardkit.isDisposed(turn.cardId)).toBe(true)
        expect(sentImages).toEqual([])
        uploaded('img_late')
        await waitUntil(() => session.fileDeliveries.size === 0)
        expect(sentImages).toEqual([['chat_id', 'img_late']])
        expect(calls.some(call => String(call.body?.element).includes('img_late'))).toBe(false)
      } finally { uploaded?.('img_late'); await release() }
    })

    test.each(endings)('a %s while a card change waits for an image on the old card closes both cards at once', async how => {
      const oldCard = `card_${how}_rotation`
      const { session, turn, end, release } = running(oldCard)
      let uploaded!: (key: string) => void
      setImageUploadHandler(() => new Promise(resolve => { uploaded = resolve }))
      try {
        sessionTools.addTool(session, 'img', 'ImageGeneration', { revisedPrompt: 'picture' })
        sessionTools.completeTool(session, 'img', '/tmp/generated.png', false)
        await cardkit.flush(oldCard)
        session.startMidTurnRotate(turn)
        await waitUntil(() => turn.cardId !== oldCard)
        await end(how)
        expect(cardkit.isDisposed(oldCard)).toBe(true)
        expect(cardkit.isDisposed(turn.cardId)).toBe(true)
        expect(footerOf(turn.cardId)).toContain(terminal[how])
        uploaded('img_late')
        await waitUntil(() => session.fileDeliveries.size === 0)
        expect(sentImages).toEqual([['chat_id', 'img_late']])
      } finally { uploaded?.('img_late'); await release() }
    })

    test('an idle crash does not wait for the files of the turn before it, whose card still counts them', async () => {
      const { session, turn, uploads, crash, release } = running('card_crash_idle')
      try {
        session.sendOutboundPath(localFile('slow.zip', 1024), 'send marker')
        const closed = session.closeTurnCard()
        session.status = 'idle'
        crash()
        await waitUntil(() => crashNotices().length === 1)
        expect(await settlesSoon(session.onUserMessage('继续', [], 'ou_user', 'om_next'))).toBe(true)
        expect(cardkit.isDisposed(turn.cardId)).toBe(false)
        uploads[0]!.settle(true)
        await closed
        expect(footerOf(turn.cardId)).toContain('📎 1')
        expect(footerOf(turn.cardId)).not.toContain('异常退出')
      } finally { await release() }
    })

    test.each(['during', 'after'] as const)('a replacement process that exits %s startup does not make its message wait for the older upload', async when => {
      const { session, uploads, crash, release } = running(`card_crash_again_${when}`)
      try {
        session.sendOutboundPath(localFile('slow.zip', 1024), 'send marker')
        crash()
        await waitUntil(() => crashNotices().length === 1)
        const spawnAgent = session.spawnAgent
        const start = session.startUnlocked.bind(session)
        if (when === 'during') {
          session.spawnAgent = () => {
            const next = spawnAgent()
            next.sendInitialize = () => crash(next)
            return next
          }
        } else {
          session.startUnlocked = async (opts: unknown) => {
            const ok = await start(opts)
            crash()
            return ok
          }
        }
        expect(await settlesSoon(session.onUserMessage('继续', [], 'ou_user', 'om_next'))).toBe(true)
        await waitUntil(() => crashNotices().length === 2)
        expect(uploads[0]!.signal.aborted).toBe(false)
      } finally { await release() }
    })
  })

  test('a backend-started turn without a sender reads the chat\'s last real sender for a Drive delivery', async () => {
    const runtime = await import('./file-delivery-runtime')
    const requests: any[] = []
    const create = spyOn(runtime, 'createFileDelivery').mockImplementation((request: any) => {
      requests.push(request)
      return { add: () => {}, finish: async () => [], cancel: () => false, sent: [], closed: false }
    })
    try {
      const session = new Session('restored-project', 'chat_id') as any
      const turn = turnState()
      turn.userOpenId = ''
      turn.trigger = 'scheduled_wakeup'
      session.currentTurn = turn
      session.lastUserOpenId = ''
      setLastUserMessageSender('ou_last_real_sender')
      session.sendOutboundPath(localFile('video.mp4'), 'send marker')
      expect(sentTexts.filter(text => text.includes('文件交付失败'))).toEqual([])
      expect(requests).toHaveLength(1)
      expect(requests[0].managerOpenId).toBe('')
      // Read live only when the folder is needed, from the chat itself; never kept on the request.
      expect(lastUserMessageSenderCalls).toEqual([])
      expect(await requests[0].lookupManagerOpenId()).toBe('ou_last_real_sender')
      expect(lastUserMessageSenderCalls).toEqual(['chat_id'])

      // A sender this process already saw is used directly.
      const later = new Session('restored-project-2', 'chat_id') as any
      const laterTurn = turnState()
      laterTurn.userOpenId = ''
      later.currentTurn = laterTurn
      later.lastUserOpenId = 'ou_recent_sender'
      later.sendOutboundPath(localFile('video-2.mp4'), 'send marker')
      expect(requests[1].managerOpenId).toBe('ou_recent_sender')
    } finally { create.mockRestore() }
  })

  test('small files never initialize Drive or require a delivery requester', () => {
    const session = new Session('native-files', 'chat') as any
    const turn = turnState()
    turn.userOpenId = ''
    session.currentTurn = turn
    session.createFileDeliveryForTurn = () => { throw new Error('Drive must not be used for small files') }
    const report = localFile('report.pdf', 1024)
    session.sendOutboundPath(report, 'send marker')
    expect(sentLocalFiles).toEqual([['chat', report]])
    expect(turn.driveDeliveries).toBeUndefined()
    expect(sentTexts).toHaveLength(0)
  })

  test('dispatches [[send: ...]] immediately upon closing ]] and re-sends the same path across segments, tool regeneration, and mid-turn steering while background work keeps the turn open', async () => {
    const session = new Session('immediate-send-open-turn', 'chat_id') as any
    const proc = new FakeAgentProc('agy', 'agy-vlog-card') as any
    session.selectedProvider = 'agy'
    session.proc = proc
    session.wireProc(proc)
    const turn = turnState('card_open_bg_turn')
    turn.provider = 'agy'
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const qr = localFile('card-share-qr.png', 1024)
    try {
      // 1. Streamed marker: must NOT fire before closing `]]`, and MUST fire immediately when `]]` arrives
      // even though the turn remains open (simulating a long-running background watcher task).
      proc.emit('assistant_text', { text: `新版 V46 正式上线：\n\n[[send: ${qr}]`, parentToolUseId: null })
      expect(sentLocalFiles).toEqual([])
      proc.emit('assistant_text', { text: ']', parentToolUseId: null })
      expect(sentLocalFiles).toEqual([['chat_id', qr]])
      // Trailing deltas in the same segment must not re-fire the already completed marker.
      proc.emit('assistant_text', { text: '\n后台客服工单静默巡检仍在运行中。', parentToolUseId: null })
      expect(sentLocalFiles).toEqual([['chat_id', qr]])
      proc.emit('assistant_block_stop', { parentToolUseId: null })

      // 2. While the same turn is still open waiting on the background task, user steers a follow-up request
      // ("我们自己的兴趣卡码也给我发一个"), agent refreshes the same file path and outputs [[send: qr]] again.
      session.submittedSteering.set('steer-1', {
        proc,
        epoch: session.procEpoch,
        generation: session.steeringGeneration,
        turn,
        consumed: false,
        settled: true,
        turnClosed: false,
        batch: [{ text: '我们自己的兴趣卡码也给我发一个', wireText: '我们自己的兴趣卡码也给我发一个', userOpenId: 'ou_user', msgId: 'om_steer_1' }],
        reactions: new Map(),
      })
      proc.emit('user_input_consumed', { inputId: 'steer-1' })
      proc.emit('input_batch_end', { itemId: 'agy:1:item1' })
      await waitUntil(() => session.steeringBoundary === null && !turn.rotating)

      proc.emit('tool_use', { id: 'tu_refresh_qr', name: 'Bash', input: { command: '# desc: 刷新分享码\ninterest-card-cli publish share' }, parentToolUseId: null })
      proc.emit('tool_result', { tool_use_id: 'tu_refresh_qr', content: 'ok', is_error: false, parentToolUseId: null })
      proc.emit('assistant_text', { text: `这是官方分享码：\n\n[[send: ${qr}]]`, parentToolUseId: null })
      // Immediately sent while the turn is STILL open!
      expect(session.currentTurn).toBe(turn)
      expect(sentLocalFiles).toEqual([['chat_id', qr], ['chat_id', qr]])
      proc.emit('assistant_block_stop', { parentToolUseId: null })

      // 3. Even without user steering, a later step in the same open turn (e.g. tool fix or background wake)
      // outputting a complete [[send: qr]] marker sends immediately again.
      proc.emit('assistant_text', { text: `再次确认补白边后的分享码：\n[[send: ${qr}]]`, parentToolUseId: null })
      expect(sentLocalFiles).toEqual([['chat_id', qr], ['chat_id', qr], ['chat_id', qr]])

      // 4. Capacity card rotation mid-segment preserves the scan cursor: an already-sent marker in carryText
      // is not re-sent after swap, while an incomplete marker carried across swap fires immediately on `]]`.
      const secondQr = localFile('group-qr.png', 1024)
      proc.emit('assistant_text', { text: `\n群二维码：[[send: ${secondQr}`, parentToolUseId: null })
      const beforeRotateCardId = turn.cardId
      session.startMidTurnRotate(turn)
      await waitUntil(() => turn.cardId !== beforeRotateCardId && !turn.rotating)
      expect(sentLocalFiles).toHaveLength(3)
      proc.emit('assistant_text', { text: ']]', parentToolUseId: null })
      expect(sentLocalFiles).toEqual([
        ['chat_id', qr],
        ['chat_id', qr],
        ['chat_id', qr],
        ['chat_id', secondQr],
      ])
    } finally {
      if (turn.rotating) await turn.rotating
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
      session.dispose()
    }
  })

  test('a marker shown in a fenced code block is not delivered, and does not hold back the real one for the same file', async () => {
    const session = new Session('fenced-send-example', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-fenced-send') as any
    session.selectedProvider = 'claude'
    session.proc = proc
    session.wireProc(proc)
    const turn = turnState('card_fenced_send')
    turn.provider = 'claude'
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const report = localFile('fenced-report.txt', 1024)
    try {
      proc.emit('assistant_text', { text: `写法如下：\n\`\`\`text\n[[send: ${report}`, parentToolUseId: null })
      proc.emit('assistant_text', { text: ']]\n```\n', parentToolUseId: null })
      expect(sentLocalFiles).toEqual([])
      proc.emit('assistant_text', { text: `文件在这里：\n[[send: ${report}]]`, parentToolUseId: null })
      expect(sentLocalFiles).toEqual([['chat_id', report]])
      expect(sentTexts).toEqual([])
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
      session.dispose()
    }
  })

  test('cardless background fallback turn dispatches complete [[send: ...]] immediately without waiting for turn result', async () => {
    const session = new Session('cardless-immediate-send', 'chat_id') as any
    const proc = new FakeAgentProc('agy', 'agy-cardless') as any
    session.selectedProvider = 'agy'
    session.proc = proc
    session.wireProc(proc)
    session.bgResumeCardless = true
    const qr = localFile('cardless-qr.png', 1024)
    try {
      proc.emit('assistant_text', { text: `后台产出二维码：\n[[send: ${qr}`, parentToolUseId: null })
      expect(sentLocalFiles).toEqual([])
      proc.emit('assistant_text', { text: ']]\n仍在继续等待后续后台任务', parentToolUseId: null })
      // Sent immediately before `result` arrives!
      expect(sentLocalFiles).toEqual([['chat_id', qr]])

      // When `result` eventually arrives, flushOrphanAssistantToChat posts the fallback text without double-sending qr.
      proc.emit('result', {})
      await waitUntil(() => sentTexts.some(text => text.includes('后台产出二维码')))
      expect(sentLocalFiles).toEqual([['chat_id', qr]])
    } finally {
      session.dispose()
    }
  })

  test('reports missing files and directories without sending or creating a cloud batch', () => {
    const session = new Session('invalid-files', 'chat') as any
    session.currentTurn = turnState()
    session.createFileDeliveryForTurn = () => { throw new Error('must validate the file first') }
    session.sendOutboundPath(join(fileDir, 'missing.zip'), 'send marker')
    session.sendOutboundPath(fileDir, 'send marker')
    expect(sentLocalFiles).toEqual([])
    expect(session.currentTurn.driveDeliveries).toBeUndefined()
    expect(sentTexts).toHaveLength(2)
    expect(sentTexts.every(text => text.includes('文件交付失败'))).toBe(true)
  })

  test('refuses the Lodestar config file, also through a symlink, while data-dir files still go out', async () => {
    const { symlinkSync, writeFileSync } = await import('node:fs')
    const session = new Session('config-file', 'chat') as any
    session.currentTurn = turnState()
    session.createFileDeliveryForTurn = () => { throw new Error('the config file never reaches Drive') }
    const config = process.env.LODESTAR_CONFIG!
    const link = join(fileDir, 'settings.toml')
    symlinkSync(config, link)
    // Not a security boundary (the Agent can read the config through its shell): only the config file is refused.
    const log = join(process.env.LODESTAR_DATA_DIR!, 'delivery-test-daemon.log')
    writeFileSync(log, 'line\n')
    try {
      for (const path of [config, link, config]) session.sendOutboundPath(path, 'send marker')
      session.sendOutboundPath(log, 'send marker')
      expect(sentLocalFiles).toEqual([['chat', log]])
      expect(sentTexts).toEqual(Array(2).fill('❌ 不交付 Lodestar 配置文件（含飞书与中转站密钥）'))
      expect(session.currentTurn.driveDeliveries).toBeUndefined()
    } finally { rmSync(log, { force: true }) }
  })

  test('reports a cloud setup failure without falling back to a chat attachment', () => {
    const session = new Session('cloud-failure', 'chat') as any
    session.currentTurn = turnState()
    session.createFileDeliveryForTurn = () => { throw new Error('云空间权限不足') }
    session.sendOutboundPath(localFile('large.zip'), 'send marker')
    expect(sentLocalFiles).toEqual([])
    expect(sentTexts.some(text => text.includes('云空间权限不足'))).toBe(true)
    expect(session.currentTurn.outboundSentPaths.size).toBe(0)
  })

  test('releases the pending input claim after the backend rejects its input write', async () => {
    const session = new Session('file-input-error', 'chat') as any
    const proc = new FakeAgentProc('codex')
    const send = proc.sendUserText.bind(proc)
    proc.sendUserText = () => { throw new Error('input closed') }
    await expect(session.sendClaimedUserText(proc, '生成报告')).rejects.toThrow('input closed')
    expect(session.pendingUserMessageCount).toBe(0)
    proc.sendUserText = send
    await session.sendClaimedUserText(proc, '生成报告')
    expect(proc.sentTexts).toEqual(['生成报告'])
  })

  test('nontranslated Claude sources retain their existing failed-input and interrupt handling', async () => {
    for (const sourceId of ['claude-sub', 'glm', 'deepseek']) {
      const session = new Session(`plain-${sourceId}`, 'chat') as any
      const proc = new FakeAgentProc('claude', `${sourceId}-session`, sourceId) as any
      proc.hasPendingNativeTurn = () => false
      session.proc = proc
      session.wireProc(proc)
      session.closeTurnCard = async () => {}
      session.pendingUserMessageCount = 2
      proc.lastResult = { ...proc.lastResult, subtype: 'claude_turn_start_failed', is_error: true }
      proc.emit('result', { subtype: 'claude_turn_start_failed', is_error: true, error: 'native write failed' })
      expect(session.pendingUserMessageCount).toBe(2)
      session.userInterrupted = true
      session.interrupt()
      expect(session.userInterrupted).toBe(true)
      session.dispose()
    }
  })

  test('files is no longer intercepted as a control command', async () => {
    const session = new Session('file-commands', 'chat') as any
    for (const command of ['files', 'files on', 'FILES OFF', 'files status']) {
      expect(await session.runCommand(command, 'ou_user')).toBe(false)
    }
    expect(sentCards).toHaveLength(0)
    expect(sentTexts).toHaveLength(0)
  })

  test('a delivery card goes out while the turn is still running, and a later file gets a card of its own', async () => {
    const session = new Session('drive-mid-turn', 'chat_id') as any
    const turn = turnState('card_drive_mid_turn')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const { releases, receipts, cards } = holdDriveUploads(session)
    const [video, archive, report] = ['video.mp4', 'archive.zip', 'report.pdf'].map(name => localFile(name))
    session.sendOutboundPath(video, 'send marker')
    await waitUntil(() => releases.length === 1)
    session.sendOutboundPath(archive, 'send marker')
    releases[0]!()
    await waitUntil(() => releases.length === 2)
    // The second file was already waiting when the first one finished.
    expect(cards()).toEqual([])
    releases[1]!()
    await waitUntil(() => receipts.length === 1)
    expect(cards()).toEqual([['video.mp4 ready', 'archive.zip ready']])
    expect(session.currentTurn).toBe(turn)

    session.sendOutboundPath(report, 'send marker')
    await waitUntil(() => releases.length === 3)
    const closed = session.closeTurnCard()
    releases[2]!()
    await closed
    expect(cards()).toEqual([['video.mp4 ready', 'archive.zip ready'], ['report.pdf ready']])
    expect(receipts[0]!.id).not.toBe(receipts[1]!.id)
    expect(turn.outboundSentPaths).toEqual(new Set([video, archive, report]))
    expect(session.fileDeliveries.size).toBe(0)
  })

  test('keeps one delivery across rotations, deduplicates markers, and waits for final publication', async () => {
    const session = new Session('files', 'chat_id') as any
    const turn = turnState('card_file_receipt')
    cardkit.recordCardCreated(turn.cardId, 1)
    session.currentTurn = turn
    const admitted: string[] = []
    let release!: (paths: string[]) => void
    let finishStarted = false
    const publication = new Promise<string[]>(resolve => { release = resolve })
    let factories = 0
    session.createFileDeliveryForTurn = (captured: any) => {
      expect(captured.userOpenId).toBe('ou_user')
      factories++
      return { add: (path: string) => { admitted.push(path) }, finish: () => { finishStarted = true; return publication } }
    }
    const large = localFile('large.mp4')
    session.sendOutboundPath(large, 'send marker')
    session.sendOutboundPath(large, 'duplicate marker')
    const report = localFile('report.pdf')
    session.sendOutboundPath(report, 'send marker after rotation')
    expect(factories).toBe(1)
    expect(admitted).toEqual([large, report])
    expect(turn.outboundSentPaths.size).toBe(0)
    expect(sentLocalFiles).toHaveLength(0)
    const closed = session.closeTurnCard()
    await waitUntil(() => finishStarted)
    expect(cardkit.isDisposed(turn.cardId)).toBe(false)
    release([large])
    await closed
    expect(turn.outboundSentPaths.has(large)).toBe(true)
    expect(turn.outboundSentPaths.has(report)).toBe(false)
    expect(cardkit.isDisposed(turn.cardId)).toBe(true)
  })

  test.each([
    ['codex', 'success'], ['claude', 'success'], ['dsh', 'success'],
    ['codex', 'error_during_execution'], ['claude', 'error_during_execution'], ['dsh', 'error_during_execution'],
  ] as const)('%s keeps an upload running when a result hands queued input to a new card (result=%s)', async (provider, subtype) => {
    const isError = subtype !== 'success'
    const session = new Session('file-handoff', 'chat_id') as any
    const proc = new FakeAgentProc(provider)
    session.proc = proc
    session.selectedProvider = provider
    session.selectedEffort = 'high'
    session.wireProc(proc)
    const turn = turnState(`card_file_handoff_${provider}_${isError}`)
    turn.provider = provider
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const receipts: FileDeliverySnapshot[] = []
    const errors: string[] = []
    let uploadSignal: AbortSignal | undefined
    let release!: () => void
    const delivery = new FileDeliveryBatch({
      chatId: 'chat_id', managerOpenId: 'ou_user', projectName: 'file-handoff', createdAt: turn.startedAt,
    }, {
      resolveFolder: async () => ({ token: 'folder', url: 'https://example.feishu.cn/drive/folder/folder' }),
      uploadFile: async (path, _folder, onUploaded, signal) => {
        uploadSignal = signal
        await new Promise<void>((resolve, reject) => {
          release = resolve
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
        const file = { token: 'video', name: path, bytes: 40 * 1024 * 1024, url: 'https://example.feishu.cn/file/video' }
        onUploaded(file)
        return file
      },
      sendCard: async snapshot => { receipts.push(structuredClone(snapshot)); return 'om_receipt' },
      persist: () => {},
      reportError: async message => { errors.push(message) },
    })
    session.createFileDeliveryForTurn = () => delivery
    const preview = localFile('preview.mp4')
    session.sendOutboundPath(preview, 'send marker')
    await waitUntil(() => uploadSignal !== undefined)
    try {
      session.pendingMidTurnMsgs = [{
        text: '继续下一步', wireText: '继续下一步', userOpenId: 'ou_user', msgId: 'om_followup',
      }]
      proc.lastResult = { ...proc.lastResult, subtype, is_error: isError }
      proc.emit('result', { is_error: isError })
      await waitUntil(() => proc.sentTexts.includes('继续下一步'))
      const nextTurn = session.currentTurn
      expect(nextTurn).not.toBeNull()
      expect(nextTurn).not.toBe(turn)
      expect(uploadSignal!.aborted).toBe(false)
      expect(delivery.snapshot.files[0].status).toBe('pending')
      expect(receipts).toHaveLength(0)
      expect(cardkit.isDisposed(turn.cardId)).toBe(false)
      expect(session.fileDeliveries.has(delivery)).toBe(true)

      release()
      await session.waitForTurnCloses()
      expect(receipts).toHaveLength(1)
      expect(receipts[0].files.map(file => file.status)).toEqual(['ready'])
      expect(receipts[0].error).toBeUndefined()
      expect(errors).toEqual([])
      expect(turn.outboundSentPaths.has(preview)).toBe(true)
      expect(cardkit.isDisposed(turn.cardId)).toBe(true)
      expect(session.fileDeliveries.size).toBe(0)
      expect(session.currentTurn).toBe(nextTurn)
      expect(nextTurn.outboundSentPaths.size).toBe(0)
      const footer = calls.find(call => call.method === 'PUT' && call.path === `/cards/${turn.cardId}/elements/footer`)
      expect(JSON.stringify(footer?.body)).toContain(isError ? '用户已介入' : '📨 转交新卡')
    } finally {
      release()
      await session.waitForTurnCloses()
      if (session.currentTurn) await session.closeTurnCard()
    }
  })

  test.each([['kill', '已终止'], ['shutdown', 'daemon SIGTERM']])('%s cancels file delivery after the agent finished and its turn was captured', async (how, reason) => {
    const session = new Session('closing-files', 'chat_id') as any
    const turn = turnState('card_closing_files')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    let finishStarted = false
    let cancelled = ''
    let release!: (paths: string[]) => void
    const published = new Promise<string[]>(resolve => { release = resolve })
    session.createFileDeliveryForTurn = () => ({
      add: () => {},
      finish: () => { finishStarted = true; return published },
      cancel: (reason: string) => { cancelled = reason; release([]); return true },
    })
    const large = localFile('large.mp4')
    session.sendOutboundPath(large, 'send marker')
    const close = session.closeTurnCard()
    await waitUntil(() => finishStarted)
    expect(session.currentTurn).toBeNull()
    if (how === 'kill') await session.runCommand('kill', 'ou_user')
    else await session.stop(reason, { announce: false })
    await close
    expect(cancelled).toBe(reason)
    expect(cardkit.isDisposed(turn.cardId)).toBe(true)
    expect(session.fileDeliveries.size).toBe(0)
  })
})

describe('generated image delivery', () => {
  test('a generated image over 30 MiB uses Drive and deduplicates its later send marker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-large-image-test-'))
    const image = join(dir, 'large-image.png')
    const fd = openSync(image, 'w')
    try { ftruncateSync(fd, feishu.MAX_UPLOAD_BYTES + 1) } finally { closeSync(fd) }
    const session = new Session('large-image', 'chat_id') as any
    const turn = turnState('card_large_image')
    session.currentTurn = turn
    const admitted: string[] = []
    session.createFileDeliveryForTurn = () => ({ add: (path: string) => admitted.push(path), finish: async () => admitted, cancel: () => false })
    cardkit.recordCardCreated(turn.cardId, 1)
    try {
      sessionTools.addTool(session, 'large-image-call', 'ImageGeneration', { revisedPrompt: 'Large picture' })
      sessionTools.completeTool(session, 'large-image-call', image, false)
      await sessionTools.waitForImageDeliveries(turn)
      session.sendOutboundPath(image, 'duplicate marker')
      expect(admitted).toEqual([image])
      expect(uploadedImages).toEqual([])
      expect(sentImages).toEqual([])
      expect(sentLocalFiles).toEqual([])
      expect(turn.outboundSentPaths.has(image)).toBe(false)
      await session.closeTurnCard()
      expect(turn.outboundSentPaths.has(image)).toBe(true)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
      session.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a generated image between 10 MiB and 30 MiB skips the 10 MiB image API and sends via uploadAndSend file channel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-medium-image-test-'))
    const image = join(dir, 'medium-image.png')
    const fd = openSync(image, 'w')
    try { ftruncateSync(fd, feishu.MAX_IMAGE_UPLOAD_BYTES + 1024) } finally { closeSync(fd) }
    const session = new Session('medium-image', 'chat_id') as any
    const turn = turnState('card_medium_image')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    try {
      sessionTools.addTool(session, 'medium-image-call', 'ImageGeneration', { revisedPrompt: '12 MB sheet' })
      sessionTools.completeTool(session, 'medium-image-call', image, false)
      await sessionTools.waitForImageDeliveries(turn)
      await cardkit.flush(turn.cardId)
      expect(uploadedImages).toEqual([])
      expect(sentImages).toEqual([])
      expect(sentLocalFiles).toEqual([['chat_id', image]])
      expect(turn.outboundSentPaths.has(image)).toBe(true)
      const update = calls.filter(call => call.method === 'PUT' && call.path.endsWith('/elements/tool_0')).at(-1)!
      expect(JSON.parse(update.body.element).elements[0].content).toContain('图片超过 10 MB，已改用文件消息发送。')
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
      session.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('card rotation waits for the generated image on the old tool card', async () => {
    const session = new Session('image-rotation', 'chat_id') as any
    const oldCardId = 'card_image_rotation_old'
    const turn = turnState(oldCardId)
    session.currentTurn = turn
    cardkit.recordCardCreated(oldCardId, 1)
    let release!: (key: string) => void
    setImageUploadHandler(() => new Promise(resolve => { release = resolve }))
    try {
      sessionTools.addTool(session, 'image-call', 'ImageGeneration', { revisedPrompt: 'Prompt before rotation' })
      sessionTools.completeTool(session, 'image-call', '/tmp/rotated-image.png', false)
      await cardkit.flush(oldCardId)
      session.startMidTurnRotate(turn)
      await waitUntil(() => turn.cardId !== oldCardId)
      const rotating = turn.rotating
      expect(rotating).not.toBeNull()
      release('img_before_rotation')
      await rotating
      expect(calls.some(call => call.path === `/cards/${oldCardId}/elements/tool_0` && String(call.body?.element).includes('img_before_rotation'))).toBe(true)
      expect(sentImages).toEqual([])
      expect(turn.outboundSentPaths.has('/tmp/rotated-image.png')).toBe(true)
    } finally {
      release?.('img_before_rotation')
      if (turn.rotating) await turn.rotating
      session.stopFooterStatus(turn)
      await cardkit.dispose(oldCardId); await cardkit.dispose(turn.cardId); session.dispose()
    }
  })

  test('renders the completed prompt and picture in the tool fold without a separate image message', async () => {
    const session = new Session('image-fold', 'chat_id') as any
    const turn = turnState('card_image_fold')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    try {
      sessionTools.addTool(session, 'image-call', 'ImageGeneration', { status: 'inProgress', prompt: 'Original prompt' })
      sessionTools.completeTool(session, 'image-call', '/tmp/generated.png', false, { status: 'completed', revisedPrompt: 'Actual image prompt' })
      await sessionTools.waitForImageDeliveries(turn)
      await cardkit.flush(turn.cardId)
      const update = calls.filter(call => call.method === 'PUT' && call.path.endsWith('/elements/tool_0')).at(-1)!
      const element = JSON.parse(update.body.element)
      expect(element.expanded).toBe(false)
      expect(element.header.title.content).not.toContain('Actual image prompt')
      expect(element.elements[0].content).toContain('Original prompt')
      expect(element.elements[0].content).toContain('Actual image prompt')
      expect(element.elements[1]).toMatchObject({ tag: 'img', img_key: 'img_generated', preview: true })
      expect(uploadedImages).toEqual(['/tmp/generated.png'])
      expect(sentImages).toEqual([])
      expect(turn.outboundSentPaths.has('/tmp/generated.png')).toBe(true)
      session.sendOutboundPath('/tmp/generated.png', 'duplicate marker')
      expect(sentLocalFiles).toEqual([])
    } finally { session.stopFooterStatus(turn); await cardkit.dispose(turn.cardId); session.dispose() }
  })

  test('kill cancels a generated image even while its original turn is closing, with no fallback send', async () => {
    const session = new Session('image-kill', 'chat_id') as any
    const turn = turnState('card_image_kill')
    session.currentTurn = turn
    session.footerUsageSuffix = async () => ''
    cardkit.recordCardCreated(turn.cardId, 1)
    let signal: AbortSignal | undefined
    const upload = spyOn(feishu, 'uploadImageKey').mockImplementation(async (_path, _failure, options) => {
      signal = options?.signal
      return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal!.reason), { once: true }))
    })
    try {
      sessionTools.addTool(session, 'img', 'ImageGeneration', { revisedPrompt: 'picture' })
      sessionTools.completeTool(session, 'img', '/tmp/generated.png', false)
      const closing = session.closeTurnCard()
      expect(session.currentTurn).toBeNull()
      expect(signal?.aborted).toBe(false)
      expect(await session.runCommand('kill', 'ou_user')).toBe(true)
      await closing
      expect(signal?.aborted).toBe(true)
      expect(session.fileDeliveries.size).toBe(0)
      expect(turn.outboundSentPaths.size).toBe(0)
      expect(sentImages).toEqual([])
      expect(sentLocalFiles).toEqual([])
      expect(sentTexts.filter(text => text.includes('已取消未完成的文件上传'))).toHaveLength(1)
      expect(sentTexts.some(text => text.includes('生成图片发送失败'))).toBe(false)
    } finally { upload.mockRestore(); session.dispose(); await cardkit.dispose(turn.cardId) }
  })

  test('a rejected inline image uses the already uploaded image as one standalone message', async () => {
    const session = new Session('image-separate', 'chat_id') as any
    const turn = turnState('card_image_separate')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const normalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT' && String(init.body).includes('img_generated')) {
        return Response.json({ code: 200570, msg: 'inline image rejected', error: { log_id: 'inline-image-log' } })
      }
      return normalFetch(input, init)
    }) as typeof fetch
    try {
      sessionTools.addTool(session, 'image-call', 'ImageGeneration', { revisedPrompt: 'Prompt stays folded' })
      sessionTools.completeTool(session, 'image-call', '/tmp/generated.png', false)
      await sessionTools.waitForImageDeliveries(turn)
      expect(sentImages).toEqual([['chat_id', 'img_generated']])
      expect(uploadedImages).toHaveLength(1)
      expect(sentLocalFiles).toEqual([])
      const update = calls.filter(call => call.method === 'PUT' && call.path.endsWith('/elements/tool_0')).at(-1)!
      expect(JSON.parse(update.body.element).elements[0].content).toContain('图片已单独发送')
      expect(JSON.parse(update.body.element).elements[0].content).toContain('code=200570 message=inline image rejected log_id=inline-image-log')
    } finally { globalThis.fetch = normalFetch; session.stopFooterStatus(turn); await cardkit.dispose(turn.cardId); session.dispose() }
  })

  test('turn close waits for image delivery before retiring its card', async () => {
    const session = new Session('image-close', 'chat_id') as any
    const turn = turnState('card_image_close')
    turn.userOpenId = ''
    session.currentTurn = turn
    session.selectedProvider = 'codex'; session.selectedTokenSourceId = null
    session.currentTokenSource = () => undefined
    cardkit.recordCardCreated(turn.cardId, 1)
    let release!: (key: string) => void
    setImageUploadHandler(() => new Promise(resolve => { release = resolve }))
    try {
      sessionTools.addTool(session, 'image-call', 'ImageGeneration', { revisedPrompt: 'Delayed image' })
      sessionTools.completeTool(session, 'image-call', '/tmp/delayed.png', false)
      let closed = false
      const close = session.closeTurnCard().then(() => { closed = true })
      await Bun.sleep(10)
      expect(closed).toBe(false)
      release('img_delayed')
      await close
      expect(closed).toBe(true)
      expect(turn.outboundSentPaths.has('/tmp/delayed.png')).toBe(true)
      expect(calls.some(call => call.method === 'PUT' && String(call.body?.element).includes('img_delayed'))).toBe(true)
      expect(sentImages).toEqual([])
    } finally { release?.('img_delayed'); await sessionTools.waitForImageDeliveries(turn); session.stopFooterStatus(turn); await cardkit.dispose(turn.cardId); session.dispose() }
  })

  test.each([true, false])('image status write failure only notifies when image delivery failed (sent: %s)', async sent => {
    const session = new Session('image-note-failure', 'chat_id') as any
    const turn = turnState('card_image_note_failure')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const send = sent ? null : spyOn(feishu, 'sendImage').mockImplementation(async (_chatId, _key, onFailure) => {
      onFailure?.({ code: 230001, msg: 'image send rejected', error: { log_id: 'image-send-log' } })
      return null
    })
    const normalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT' && String(input).endsWith('/elements/tool_0')) {
        const isImage = String(init.body).includes('img_generated')
        return Response.json({ code: 300121, msg: isImage ? 'image rejected' : 'note rejected',
          error: { log_id: isImage ? 'image-rejection-log' : 'note-rejection-log' } })
      }
      return normalFetch(input, init)
    }) as typeof fetch
    try {
      sessionTools.addTool(session, 'image-call', 'ImageGeneration', { revisedPrompt: 'Prompt' })
      sessionTools.completeTool(session, 'image-call', '/tmp/generated.png', false)
      await sessionTools.waitForImageDeliveries(turn)
      expect(sentImages).toEqual(sent ? [['chat_id', 'img_generated']] : [])
      expect(turn.outboundSentPaths.has('/tmp/generated.png')).toBe(sent)
      expect(sentRawTexts).toHaveLength(0)
      expect(sentTexts).toHaveLength(sent ? 0 : 1)
      if (!sent) {
        expect(sentTexts[0]).toContain('生成图片发送失败')
        expect(sentTexts[0]).toContain('code=230001 message=image send rejected log_id=image-send-log')
      }
    } finally { send?.mockRestore(); globalThis.fetch = normalFetch; session.stopFooterStatus(turn); await cardkit.dispose(turn.cardId); session.dispose() }
  })

  test('retains an upload rejection returned through the failure callback', async () => {
    const session = new Session('image-upload-failure', 'chat_id') as any
    const turn = turnState('card_image_upload_failure')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const upload = spyOn(feishu, 'uploadImageKey').mockImplementation(async (_path, onFailure) => {
      onFailure?.({ code: 230001, msg: 'upload rejected', error: { log_id: 'upload-log' } })
      return null
    })
    try {
      sessionTools.addTool(session, 'image-call', 'ImageGeneration', { revisedPrompt: 'Prompt' })
      sessionTools.completeTool(session, 'image-call', '/tmp/generated.png', false)
      await sessionTools.waitForImageDeliveries(turn)
      expect(sentLocalFiles).toEqual([['chat_id', '/tmp/generated.png']])
      const update = calls.filter(call => call.method === 'PUT' && call.path.endsWith('/elements/tool_0')).at(-1)!
      expect(JSON.parse(update.body.element).elements[0].content).toContain('code=230001 message=upload rejected log_id=upload-log')
    } finally { upload.mockRestore(); session.stopFooterStatus(turn); await cardkit.dispose(turn.cardId); session.dispose() }
  })
})

describe('Session fresh conversation state', () => {
  for (const provider of ['codex', 'claude'] as const) {
    test(`${provider} shows the backend's concrete error in the final card`, async () => {
      const session = new Session('backend-error-detail', 'chat_id') as any
      const proc = new FakeAgentProc(provider, 'error-session')
      const turn = turnState(`card_error_detail_${provider}`)
      turn.provider = provider
      turn.userOpenId = ''
      session.proc = proc
      session.currentTurn = turn
      session.footerUsageSuffix = async () => ''
      session.wireProc(proc)
      cardkit.recordCardCreated(turn.cardId, 1)
      proc.lastResult = { ...proc.lastResult, is_error: true, subtype: 'error_during_execution' }
      try {
        proc.emit('result', { is_error: true, error: 'Account quota exceeded: request was rejected' })
        await session.waitForTurnCloses()
        const footer = calls.find(call => call.method === 'PUT' && call.path === `/cards/${turn.cardId}/elements/footer`)
        expect(footer?.body.element).toContain('Account quota exceeded: request was rejected')
      } finally {
        session.stopFooterStatus(turn)
        await cardkit.dispose(turn.cardId)
      }
    })
  }

  test('resets visible turn numbering and per-conversation counters', () => {
    const session = new Session('probe', 'chat_id') as any
    session.turnCounter = 7
    session.currentGoal = { objective: 'old goal', status: 'in_progress' }
    session.cumStats = { tokens: 123, costUsd: 1.25, turns: 4 }
    session.lastTurnDelta = { tokens: 12, costUsd: 0.25, durationMs: 900 }
    session.currentTurnUsageBaseline = { total_tokens: 100 }
    session.currentTurnUsageBaselineKnown = true
    session.lastTurnUsage = { total_tokens: 120 }
    session.usageTotalsSeedUnknown = true

    session.resetFreshConversationState()

    expect(session.turnCounter).toBe(0)
    expect(session.currentGoal).toBeNull()
    expect(session.cumStats).toEqual({ tokens: 0, costUsd: 0, turns: 0 })
    expect(session.lastTurnDelta).toBeNull()
    expect(session.currentTurnUsageBaseline).toBeNull()
    expect(session.currentTurnUsageBaselineKnown).toBe(false)
    expect(session.lastTurnUsage).toBeNull()
    expect(session.usageTotalsSeedUnknown).toBe(false)
  })
})

describe('Session token accounting', () => {
  test('uses Claude result usage when resumed totals baseline is unknown', () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.currentTurnUsageBaseline = null
    session.currentTurnUsageBaselineKnown = false
    session.usageTotalsSeedUnknown = true
    proc.lastResult = {
      cost_usd: 0.03,
      cost_delta_usd: 0.03,
      duration_ms: 1200,
      num_turns: 1,
      usage: {
        input_tokens: 10,
        output_tokens: 2,
        cache_read_input_tokens: 3,
        total_tokens: 15,
      },
      subtype: 'success',
      is_error: false,
    }
    proc.lastTotalUsage = {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 30,
      total_tokens: 150,
    }

    session.accumulateResultStats()

    expect(session.lastTurnUsage).toEqual({
      input_tokens: 10,
      output_tokens: 2,
      cache_read_input_tokens: 3,
      total_tokens: 15,
    })
    expect(session.lastTurnDelta).toEqual({
      tokens: 12,
      costUsd: 0,
      durationMs: 1200,
    })
    expect(session.cumStats).toEqual({
      tokens: 12,
      costUsd: 0,
      turns: 1,
    })
  })
})

describe('Session assistant rendering', () => {
  for (const { reason, label, message } of [
    { reason: undefined, label: '模型满载', message: 'Selected model is at capacity' },
    { reason: 'capacity', label: '模型满载', message: 'Selected model is at capacity' },
    { reason: 'stream_disconnected', label: '连接中断', message: 'stream disconnected before completion: An error occurred while processing your request.' },
    { reason: 'compact_connection_failed', label: '压缩连接中断', message: 'Error running remote compact task: Connection failed: error sending request' },
    { reason: 'transient_error', label: '服务暂时异常', message: 'Server overloaded, please try again later.' },
  ] as const) {
    test(`${reason ?? 'legacy capacity'} backoff keeps the card open, renders retry phases and preserves usage before the retry`, async () => {
      const session = new Session('retry-card', 'chat_id') as any
      const proc = new FakeAgentProc('codex', 'retry-thread') as any
      const turn = turnState('card_retry')
      session.proc = proc
      session.currentTurn = turn
      session.status = 'working'
      session.wireProc(proc)
      cardkit.recordCardCreated(turn.cardId, 1)
      try {
        proc.lastTotalUsage = { total_tokens: 100, input_tokens: 80, output_tokens: 20 }
        proc.emit('turn_started', { turn_id: 'original-turn' })
        proc.lastTotalUsage = { total_tokens: 150, input_tokens: 110, output_tokens: 40 }
        proc.turnRetry = { phase: 'waiting', attempt: 1, delayMs: 5_000, message, reason }
        proc.emit('turn_retry', proc.turnRetry)
        session.startWorkingFooter(turn)
        await cardkit.flush(turn.cardId)
        expect(session.status).toBe('working')
        expect(session.currentTurn).toBe(turn)
        expect(turn.footerStatusLabel).toBe(`⏳ ${label} · 5s 后重试 #1`)
        expect(calls.some(call => call.method === 'PUT' && JSON.stringify(call.body).includes(`${label} · 5s 后重试 #1`))).toBe(true)

        proc.turnRetry = { ...proc.turnRetry, phase: 'retrying', delayMs: 0 }
        proc.emit('turn_retry', proc.turnRetry)
        session.startWorkingFooter(turn)
        await cardkit.flush(turn.cardId)
        expect(turn.footerStatusLabel).toBe(`⏳ ${label} · 正在重试 #1`)
        await waitUntil(() => calls.some(call => call.method === 'PUT' && JSON.stringify(call.body).includes(`${label} · 正在重试 #1`)))

        proc.turnRetry = null
        proc.emit('turn_started', { turn_id: 'retry-turn', retry: true })
        expect(turn.footerStatusLabel).not.toContain(label)
        expect(turn.footerStatusLabel).not.toContain('重试')
        proc.lastTotalUsage = { total_tokens: 200, input_tokens: 140, output_tokens: 60 }
        session.accumulateResultStats()
        expect(session.lastTurnUsage).toMatchObject({ total_tokens: 100, input_tokens: 60, output_tokens: 40 })
        expect(session.cumStats.turns).toBe(1)
      } finally {
        session.stopFooterStatus(turn)
        await cardkit.dispose(turn.cardId)
      }
    })

    test(`a card opened after ${reason ?? 'legacy capacity'} failure reads the current retry state`, async () => {
      const session = new Session('retry-card-opening', 'chat_id') as any
      const proc = new FakeAgentProc('codex', 'retry-thread') as any
      session.proc = proc
      session.wireProc(proc)
      proc.turnRetry = { phase: 'waiting', attempt: 1, delayMs: 5_000, message, reason }
      proc.emit('turn_retry', proc.turnRetry)
      const turn = turnState('card_retry_opening')
      session.currentTurn = turn
      cardkit.recordCardCreated(turn.cardId, 1)
      try {
        session.startThinkingFooter(turn)
        expect(turn.footerStatusLabel).toBe(`⏳ ${label} · 5s 后重试 #1`)
      } finally {
        session.stopFooterStatus(turn)
        await cardkit.dispose(turn.cardId)
      }
    })
  }

  test('native Codex retries stay visible across card rotation and give way to progress or host recovery', async () => {
    const session = new Session('native-retry', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'thread') as any
    const turn = turnState('card_native_retry')
    session.wireProc(proc)
    cardkit.recordCardCreated(turn.cardId, 50)
    const sendSpy = spyOn(feishu, 'sendCard').mockResolvedValue('om_retry')
    const retry = (value: unknown) => {
      proc.codexRequestRetry = value
      proc.emit('codex_request_retry', value)
    }
    try {
      retry({ reason: 'reconnect', progress: '2/5' })
      session.currentTurn = turn
      session.startThinkingFooter(turn)
      expect(turn.footerStatusLabel).toBe('⏳ Codex 正在重连 2/5')
      retry({ reason: 'https_fallback', progress: null })
      expect(turn.footerStatusLabel).toBe('⏳ Codex 已切换到 HTTPS 重试')
      retry({ reason: 'body_timeout', progress: '1/5' })
      session.startWritingFooter(turn)
      session.startWorkingFooter(turn)
      const status = '⏳ 请求体读取超时 · Codex 重试 1/5'
      expect(turn.footerStatusLabel).toBe(status)
      session.maybeMidTurnRotate()
      await turn.rotating
      expect(turn.cardId).not.toBe('card_native_retry')
      expect(turn.footerStatusLabel).toBe(status)
      await waitUntil(() => calls.some(c => c.method === 'PUT' && c.path.startsWith(`/cards/${turn.cardId}/`)
        && JSON.stringify(c.body).includes(status)))
      retry(null)
      expect(turn.footerStatusLabel).toBe('Thinking...')
      retry({ reason: 'retry', progress: null })
      expect(turn.footerStatusLabel).toBe('⏳ Codex 正在重试')
      proc.codexRequestRetry = null
      proc.turnRetry = { phase: 'waiting', attempt: 1, delayMs: 5000, reason: 'transient_error', message: 'error' }
      proc.emit('turn_retry', proc.turnRetry)
      expect(turn.footerStatusLabel).toBe('⏳ 服务暂时异常 · 5s 后重试 #1')
      expect(session.currentTurn).toBe(turn)
    } finally {
      if (turn.rotating) await turn.rotating
      sendSpy.mockRestore()
      session.stopFooterStatus(turn)
      await cardkit.dispose('card_native_retry')
      await cardkit.dispose(turn.cardId)
    }
  })

  test('a resting turn keeps showing when it goes on, through later status changes and a new card, until that rest ends', async () => {
    const session = new Session('resting', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'resting-thread') as any
    const turn = turnState('card_resting')
    session.proc = proc
    session.wireProc(proc)
    cardkit.recordCardCreated(turn.cardId, 50)
    const sendSpy = spyOn(feishu, 'sendCard').mockResolvedValue('om_resting')
    const footers = (cardId: string): string => JSON.stringify(calls.filter(call => call.method === 'PUT' && call.path.startsWith(`/cards/${cardId}/`)))
    try {
      // 还没有卡片时没有页脚可写。
      proc.emit('sleep_started', { id: 'early', durationMs: 60_000 })
      proc.emit('sleep_ended', { id: 'early' })
      session.currentTurn = turn
      session.startThinkingFooter(turn)
      expect(turn.footerStatusLabel).toBe('Thinking...')

      proc.emit('sleep_started', { id: 'rest', durationMs: 25 * 60_000 })
      const resting = turn.footerStatusLabel
      expect(resting).toMatch(/^💤 休眠中 · (\d\d-\d\d )?\d\d:\d\d 继续$/)
      session.startWorkingFooter(turn)
      session.startWritingFooter(turn)
      expect(turn.footerStatusLabel).toBe(resting)
      await waitUntil(() => footers('card_resting').includes(resting))

      session.maybeMidTurnRotate()
      await turn.rotating
      expect(turn.cardId).not.toBe('card_resting')
      expect(turn.footerStatusLabel).toBe(resting)
      await waitUntil(() => footers(turn.cardId).includes(resting))

      proc.emit('sleep_ended', { id: 'another' })
      expect(turn.footerStatusLabel).toBe(resting)
      proc.emit('sleep_ended', { id: 'rest' })
      expect(turn.footerStatusLabel).toBe('Thinking...')
      session.startWorkingFooter(turn)
      expect(turn.footerStatusLabel).toBe('Working...')
    } finally {
      if (turn.rotating) await turn.rotating
      sendSpy.mockRestore()
      session.stopFooterStatus(turn)
      await cardkit.dispose('card_resting')
      await cardkit.dispose(turn.cardId)
    }
  })

  test('buffers assistant deltas and inserts one completed markdown element without content streaming', async () => {
    // 本测断言 bucket 档位文案；显式钉死模式，隔离本机配置差异。
    const cfg = config as any
    const previousRuntime = cfg.runtime
    cfg.runtime = { ...(previousRuntime ?? {}), live_elapsed: 'bucket' }
    const session = new Session('probe', 'chat_id') as any
    const turn = turnState()
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)

    try {
      session.appendAssistant('Hello')
      session.appendAssistant(', world')
      await cardkit.flush(turn.cardId)

      expect(calls.some(call => call.path.endsWith('/content'))).toBe(false)
      expect(calls.some(call => call.method === 'POST' && call.path === `/cards/${turn.cardId}/elements`)).toBe(false)

      session.finalizeCurrentAssistantSegment()
      await cardkit.flush(turn.cardId)
      await waitUntil(() => !turn.footerStatusWriteCardId)

      const assistantAdd = calls.find(call =>
        call.method === 'POST' &&
        call.path === `/cards/${turn.cardId}/elements`
      )
      expect(JSON.parse(assistantAdd?.body.elements ?? '[]')).toEqual([{
        tag: 'markdown',
        element_id: 'assistant_0',
        content: 'Hello, world',
      }])

      const footerWrites = calls
        .filter(call => call.method === 'PUT' && call.path === `/cards/${turn.cardId}/elements/footer`)
        .map(call => JSON.parse(call.body.element).content as string)
      // cc13607:footer 计时改相对档位(0s → <30s 档),不再是秒数
      expect(footerWrites.some(content => content.startsWith('Writing... (<30s)'))).toBe(true)
      expect(footerWrites.some(content => content.startsWith('Working... (<30s)'))).toBe(true)
      expect(calls.some(call => call.path.endsWith('/content'))).toBe(false)
    } finally {
      session.stopFooterStatus(turn)
      if (previousRuntime === undefined) delete cfg.runtime
      else cfg.runtime = previousRuntime
      await cardkit.dispose(turn.cardId)
    }
  })

  test('passes assistant text through unmodified without the askusr marker protocol', async () => {
    const session = new Session('probe', 'chat_id') as any
    const turn = turnState()
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)

    try {
      session.appendAssistant('Before [[askusr: {"questions":[{"question":"Pick?","options":["A","B"]}]}]] after')
      session.finalizeCurrentAssistantSegment()
      await cardkit.flush(turn.cardId)

      // askusr marker 协议已退役:正文原样上卡,不再剥离/替换/建独立问答卡。
      expect(sentCards.length).toBe(0)
      const assistantAdd = calls.find(call =>
        call.method === 'POST' &&
        call.path === `/cards/${turn.cardId}/elements`
      )
      const elements = JSON.parse(assistantAdd?.body.elements ?? '[]')
      expect(elements[0]?.content).toContain('[[askusr:')
      expect(elements[0]?.content).not.toContain('已发起澄清问题')
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })
})

describe('Session ordered formula rendering across providers', () => {
  const renderedBlocks = {
    blocks: [
      { type: 'markdown' as const, text: '前文' },
      {
        type: 'image' as const,
        element: {
          tag: 'img', img_key: 'img_v2_formula_x',
          alt: { tag: 'plain_text', content: 'x' }, size: '40px 20px',
        },
      },
      { type: 'markdown' as const, text: '中段' },
      {
        type: 'image' as const,
        element: {
          tag: 'img', img_key: 'img_v2_formula_y',
          alt: { tag: 'plain_text', content: 'y' }, size: '42px 20px',
        },
      },
      { type: 'markdown' as const, text: '后文' },
    ],
    formulaCount: 2,
    renderedImageCount: 2,
  }

  test('raw and rendered states keep one column_set element on both backends', async () => {
    const session = new Session('math-order', 'chat_id') as any
    const renderSpy = spyOn(mathRender, 'renderMathInText').mockResolvedValue(renderedBlocks as any)
    const replaceSpy = spyOn(cardkit, 'replaceElementChecked').mockResolvedValue(true)

    try {
      for (const provider of ['codex', 'claude'] as const) {
        const turn = turnState(`card_math_${provider}`)
        turn.provider = provider
        const raw = session.completedAssistantElement('assistant_0', '前文 $$x$$ 后文')
        expect(raw.tag).toBe('column_set')
        expect(raw.element_id).toBe('assistant_0')

        await session.replaceSegmentWithMathImgs(
          turn, turn.cardId, 'assistant_0', '前文 $$x$$ 中段 $$y$$ 后文',
        )
        const replacement = replaceSpy.mock.calls.at(-1)?.[2] as any
        expect(replacement.tag).toBe('column_set')
        expect(replacement.element_id).toBe('assistant_0')
        expect(replacement.columns[0].elements.map((element: any) => element.tag)).toEqual([
          'markdown', 'img', 'markdown', 'img', 'markdown',
        ])
        expect(replaceSpy.mock.calls.at(-1)?.[3]).toEqual({ notifyCardFailure: false })
        expect(turn.mathRendered.get(turn.cardId).has('assistant_0')).toBe(true)
      }
    } finally {
      renderSpy.mockRestore()
      replaceSpy.mockRestore()
    }
  })

  test('keeps visible raw LaTeX when the atomic formula enhancement fails', async () => {
    const session = new Session('math-raw', 'chat_id') as any
    const turn = turnState('card_math_raw')
    turn.provider = 'claude'
    const renderSpy = spyOn(mathRender, 'renderMathInText').mockResolvedValue(renderedBlocks as any)
    const replaceSpy = spyOn(cardkit, 'replaceElementChecked').mockResolvedValue(false)

    try {
      await session.replaceSegmentWithMathImgs(
        turn, turn.cardId, 'assistant_0', '前文 $$x$$ 中段 $$y$$ 后文',
      )
      expect(replaceSpy).toHaveBeenCalledTimes(1)
      expect(turn.mathRendered?.get(turn.cardId)?.has('assistant_0')).not.toBe(true)
    } finally {
      renderSpy.mockRestore()
      replaceSpy.mockRestore()
    }
  })

  test('preserves the complete reply if the final formula container was never created', async () => {
    const session = new Session('math-close-fallback', 'chat_id') as any
    const turn = turnState('card_math_close_fallback')
    const rawReply = '前文\n\n$$x^2+y^2=z^2$$\n\n后文'
    turn.provider = 'claude'
    turn.userOpenId = ''
    turn.currentAssistantSegmentId = 'assistant_0'
    turn.currentAssistantText = rawReply
    turn.segmentTexts.set('assistant_0', rawReply)
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      const failedBodyAdd = method === 'POST' && path === `/cards/${turn.cardId}/elements`
      return new Response(JSON.stringify(failedBodyAdd
        ? { code: 300121, msg: 'card element rejected' }
        : { code: 0, data: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    await session.closeTurnCard(undefined, { hasFreshResult: false })

    expect(sentTexts).toHaveLength(1)
    expect(sentTexts[0]).toContain('对话卡片正文写入失败')
    expect(sentTexts[0]).toContain(rawReply)
    expect(sentRawTexts).toHaveLength(0)
  })
})

describe('Session compact command', () => {
  test.each(['success', 'interrupted', 'failed', 'unconfirmed'])('Codex manual compact owns retries and a single %s outcome', async outcome => {
    const session = new Session('compact-codex', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'compact-thread') as any
    session.wireProc(proc)
    session.status = 'idle'
    session.initCount = 1
    const listeners = ['result', 'error', 'turn_started', 'context_compacted', 'codex_request_retry', 'token_usage', 'exit']
    const originalCounts = listeners.map(name => proc.listenerCount(name))
    const footers = () => calls.filter(c => c.method === 'PUT' && c.path.endsWith('/elements/footer'))
      .map(c => JSON.parse(c.body.element).content as string)
    const id = { threadId: proc.sessionId, turnId: 'manual' }
    const result = { codexManualCompaction: true, turn_id: id.turnId, subtype: outcome, is_error: outcome === 'failed' }
    proc.compactThread = async () => {
      proc.emit('turn_started', { thread_id: id.threadId, turn_id: id.turnId })
      proc.emit('context_compacted', { ...id, phase: 'start' })
      proc.codexRequestRetry = { reason: 'reconnect', progress: '2/5' }
      proc.emit('codex_request_retry', proc.codexRequestRetry)
    }
    try {
      const command = session.runCommand('cm')
      await waitUntil(() => footers().some(text => text.includes('Codex 正在重连 2/5') && text.includes('stop')))
      expect(session.manualContextCompactionPending).toBe(true)
      proc.emit('codex_request_retry', { reason: 'body_timeout', progress: '1/5' })
      await waitUntil(() => footers().some(text => text.includes('请求体读取超时 · Codex 重试 1/5')))
      proc.emit('context_compacted', { ...id, phase: 'end', turnId: 'stale' })
      proc.emit('result', { ...result, turn_id: 'stale' })
      if (outcome === 'interrupted') {
        session.cancelManualCompaction(false)
      } else if (outcome !== 'unconfirmed') {
        proc.emit('token_usage', { ...id, usage: { total_tokens: 5361 }, contextWindow: 258000 })
        proc.emit('context_compacted', { ...id, phase: 'end' })
      }
      await Promise.resolve()
      expect(session.manualContextCompactionPending).toBe(true)
      proc.lastResult.is_error = result.is_error
      proc.emit('result', { ...result, error: result.is_error ? 'remote upload failed' : undefined })
      expect(await command).toBe(true)
      expect(session.manualContextCompactionPending).toBe(false)
      expect(session.manualContextCompactionDispatched).toBe(false)
      expect(listeners.map(name => proc.listenerCount(name))).toEqual(originalCounts)
      const terminal = footers().filter(text => /上下文已压缩|压缩已取消|压缩失败/.test(text))
      expect(terminal).toHaveLength(1)
      expect(terminal[0]).toContain(outcome === 'success' ? '✅ 上下文已压缩'
        : outcome === 'interrupted' ? '🛑 上下文压缩已取消'
        : outcome === 'failed' ? '❌ 上下文压缩失败: remote upload failed' : '缺少压缩完成确认')
      if (outcome === 'success') expect(terminal[0]).toContain('🧠 2% (5.4K/258K)')
      expect(proc.sentTexts).toEqual([])
      expect(sentRawTexts).toEqual([])
      expect(sentTexts).toEqual([])
    } finally { session.dispose() }
  })

  test('clears stale idle pending count before rejecting active turns', async () => {
    class FakeProc extends EventEmitter {
      sessionId = 'thread_stale_pending'
      turnId = 'turn_compact'
      compactCalls = 0

      isAlive(): boolean {
        return true
      }

      async compactThread(): Promise<void> {
        this.compactCalls++
        queueMicrotask(() => {
          this.emit('token_usage', {
            usage: { total_tokens: 5_361 },
            totalUsage: { total_tokens: 5_361 },
            contextWindow: 258_000,
            threadId: this.sessionId,
            turnId: this.turnId,
          })
          this.emit('context_compacted', {
            phase: 'end',
            threadId: this.sessionId,
            turnId: this.turnId,
          })
        })
      }
    }

    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeProc()
    session.proc = proc
    session.status = 'idle'
    session.initCount = 1
    session.pendingUserMessageCount = 1
    session.pendingReactionIds = new Map([['om_user_msg', 'reaction_one_second']])

    await expect(session.runCommand('cm')).resolves.toBe(true)

    expect(proc.compactCalls).toBe(1)
    expect(session.pendingUserMessageCount).toBe(0)
    expect(deletedReactions).toEqual([['om_user_msg', 'reaction_one_second']])
    expect(sentTexts.some(text => text.includes('先 `stop`'))).toBe(false)
    expect(sentRawTexts.some(text => text.includes('先 `stop`'))).toBe(false)
    const footerWrites = calls
      .filter(call => call.method === 'PUT' && call.path.endsWith('/elements/footer'))
      .map(call => JSON.parse(call.body.element).content as string)
    expect(footerWrites.some(content =>
      content.includes('✅ 上下文已压缩') && content.includes('🧠 2% (5.4K/258K)')
    )).toBe(true)
  })
})

describe('Session whitespace-only assistant blocks', () => {
  test('a block with no visible text is never written to the card, when it ends or when the turn closes', async () => {
    const session = new Session('probe-ws-segment', 'chat_id') as any
    const turn = turnState('card_ws_segment')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)

    session.appendAssistant('real paragraph')
    session.finalizeCurrentAssistantSegment()
    session.appendAssistant('\n\n')
    session.finalizeCurrentAssistantSegment()
    await session.closeTurnCard(undefined, { hasFreshResult: false })

    const written = calls.filter(call => call.path.includes('/elements'))
    const added = written.filter(call => call.method === 'POST')
      .flatMap(call => JSON.parse(call.body.elements).map((element: any) => element.element_id as string))
    const replaced = written.filter(call => call.method === 'PUT').map(call => call.path.split('/').pop())
    expect(added.filter(id => id.startsWith('assistant_'))).toEqual(['assistant_0'])
    // The first block is already shown as it is, and the second never created `assistant_1`: closing writes neither.
    expect(replaced.filter(id => id!.startsWith('assistant_'))).toEqual([])
    session.dispose()
  })
})

describe('Session compact command process exit', () => {
  test('a process exit during compaction is reported once without an unhandled rejection', async () => {
    class ExitingProc extends EventEmitter {
      provider = 'claude'
      sessionId = 'claude-session-compact-exit'
      isAlive(): boolean { return true }
      // Like the Claude backend: pending for the whole compaction, rejected by the exit.
      compactThread(): Promise<void> {
        return new Promise((_, reject) => {
          this.once('exit', () => reject(new Error('claude thread exited during /compact')))
        })
      }
    }
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    const session = new Session('compact-exit', 'chat_id') as any
    const proc = new ExitingProc()
    session.proc = proc
    session.status = 'idle'
    session.initCount = 1
    try {
      const command = session.runCommand('cm')
      await new Promise(resolve => setTimeout(resolve, 20))
      proc.emit('exit')
      await expect(command).resolves.toBe(true)
      await new Promise(resolve => setTimeout(resolve, 20))

      expect(unhandled).toEqual([])
      expect(session.manualContextCompactionPending).toBe(false)
      const footerWrites = calls
        .filter(call => call.method === 'PUT' && call.path.endsWith('/elements/footer'))
        .map(call => JSON.parse(call.body.element).content as string)
      expect(footerWrites.some(content => content.includes('❌ 上下文压缩失败') && content.includes('exited during /compact'))).toBe(true)
    } finally {
      process.off('unhandledRejection', onUnhandled)
      session.dispose()
    }
  })
})

describe('Session Claude history store', () => {
  test('a launcher source lists and resolves conversations from its own directory, other sources from the shared one', () => {
    const previous = listTokenSources()
    resetTokenSourceRegistry()
    const make = (id: string, claudeHistoryDir?: string) => registerTokenSource({
      id, kind: claudeHistoryDir ? 'reclaude' : 'test', agent: 'claude', display: id, enabled: true,
      models: [], defaultModel: '', modelCatalogState: { status: 'ready', updatedAt: 1 },
      ...(claudeHistoryDir ? { claudeHistoryDir } : {}),
      refreshModels: async () => {}, spawnEnv: (env: Record<string, string | undefined>) => env,
      resolveSpawnModel: (model: string) => model,
      readUsage: async () => ({ state: 'not_applicable' as const, windows: [] }),
    })
    make('shared-source')
    make('launcher-source', '/rec/accounts/101/config')
    const session = new Session('history-store', 'chat_id') as any
    try {
      session.selectedProvider = 'claude'
      session.selectedTokenSourceId = 'shared-source'
      const shared = session.claudeHistoryOptions().configDir
      expect(shared).not.toBe('/rec/accounts/101/config')
      session.selectedTokenSourceId = 'launcher-source'
      expect(session.claudeHistoryOptions()).toEqual({ configDir: '/rec/accounts/101/config' })
      session.selectedTokenSourceId = null
      expect(session.claudeHistoryOptions()).toEqual({ configDir: shared })
    } finally {
      session.dispose()
      resetTokenSourceRegistry()
      for (const item of previous) registerTokenSource(item)
    }
  })
})

describe('Session compact command cancellation', () => {
  /** Like the Claude backend: the compaction stays pending until the native side answers. */
  class CompactingProc extends EventEmitter {
    provider = 'claude'
    sessionId = 'claude-session-compact-cancel'
    alive = true
    interrupts = 0
    kills = 0
    constructor(private readonly answersInterrupt: boolean) { super() }
    isAlive(): boolean { return this.alive }
    compactThread(): Promise<void> {
      return new Promise((_, reject) => {
        this.once('cancelled', () => reject(new Error('Compaction canceled.')))
        this.once('failed', (error: Error) => reject(error))
        this.once('exit', () => reject(new Error('claude thread exited during /compact')))
      })
    }
    sendInterrupt(): void {
      this.interrupts++
      if (this.answersInterrupt) this.emit('cancelled')
    }
    async kill(): Promise<void> {
      this.kills++
      this.alive = false
      this.emit('exit')
    }
  }
  const footers = () => calls
    .filter(call => call.method === 'PUT' && call.path.endsWith('/elements/footer'))
    .map(call => JSON.parse(call.body.element).content as string)
  function compacting(name: string, answersInterrupt: boolean) {
    const session = new Session(name, 'chat_id') as any
    const proc = new CompactingProc(answersInterrupt)
    session.proc = proc
    session.status = 'idle'
    session.initCount = 1
    return { session, proc }
  }
  const text = (value: string) => JSON.stringify({ text: value })

  test('a stop that arrives during compaction cancels it instead of waiting behind it', async () => {
    const { session, proc } = compacting('compact-cancel-stop', true)
    try {
      const command = session.runCommand('cm')
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(session.manualContextCompactionPending).toBe(true)

      expect(cancelCompactionOnArrival(session, 'text', text(' ST '))).toBe(true)
      await expect(command).resolves.toBe(true)
      expect(proc.interrupts).toBe(1)
      expect(proc.kills).toBe(0)
      expect(session.manualContextCompactionPending).toBe(false)
      expect(footers().some(content => content.includes('🛑 上下文压缩已取消'))).toBe(true)
      expect(footers().some(content => content.includes('上下文压缩失败'))).toBe(false)
    } finally {
      session.dispose()
    }
  })

  test('a kill also stops a backend that never answers the interrupt', async () => {
    const { session, proc } = compacting('compact-cancel-kill', false)
    try {
      const command = session.runCommand('cm')
      await new Promise(resolve => setTimeout(resolve, 20))
      session.cancelManualCompaction(true, 30)
      expect(proc.interrupts).toBe(1)
      expect(proc.kills).toBe(0)
      await expect(command).resolves.toBe(true)
      expect(proc.kills).toBe(1)
      expect(footers().some(content => content.includes('🛑 上下文压缩已取消'))).toBe(true)
    } finally {
      session.dispose()
    }
  })

  test('a stop does not force a silent backend, and nothing happens without a pending compaction', async () => {
    const { session, proc } = compacting('compact-cancel-soft', false)
    try {
      expect(cancelCompactionOnArrival(session, 'text', text('kill'))).toBe(false)
      const command = session.runCommand('cm')
      await new Promise(resolve => setTimeout(resolve, 20))
      session.cancelManualCompaction(false, 10)
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(proc.kills).toBe(0)
      expect(session.manualContextCompactionPending).toBe(true)
      // Only the control commands end a compaction; ordinary messages wait their turn.
      for (const [type, content] of [['text', text('please continue')], ['text', text('cm')], ['text', text('hi')],
        ['text', text('hi 工作')], ['text', text('rs 工作\n然后继续')], ['text', text('restart 工作')],
        ['post', text('stop')], ['text', 'not json'], ['text', undefined]] as const) {
        expect(cancelCompactionOnArrival(session, type, content)).toBe(false)
      }
      // `rs 备注` restarts onto a named account: still a restart.
      for (const word of ['kill', 'kl', 'restart', 'rs', 'clear', 'cl', 'rs 工作', ' RS \t工作 ']) {
        expect(cancelCompactionOnArrival(session, 'text', text(word))).toBe(true)
      }
      proc.emit('exit')
      await command
    } finally {
      session.dispose()
    }
  })

  test('a cancel request the backend ignored does not relabel an unrelated failure', async () => {
    const { session, proc } = compacting('compact-cancel-ignored', false)
    try {
      const command = session.runCommand('cm')
      await new Promise(resolve => setTimeout(resolve, 20))
      session.cancelManualCompaction(false)
      proc.emit('failed', new Error('Error during compaction: overloaded'))
      await command
      expect(footers().some(content => content.includes('❌ 上下文压缩失败: Error during compaction: overloaded'))).toBe(true)
      expect(footers().some(content => content.includes('已取消'))).toBe(false)
    } finally {
      session.dispose()
    }
  })

  test('a stop or kill that arrives while the status card is still opening cancels before anything is sent', async () => {
    const { session, proc } = compacting('compact-cancel-opening', true)
    let compactCalls = 0
    const compactThread = proc.compactThread.bind(proc)
    proc.compactThread = () => { compactCalls++; return compactThread() }
    let releaseCard!: () => void
    const cardGate = new Promise<void>(resolve => { releaseCard = resolve })
    const originalConvert = cardkit.convertMessageToCard
    let converting = false
    const convert = spyOn(cardkit, 'convertMessageToCard').mockImplementation(async (messageId: string) => {
      converting = true
      await cardGate
      return originalConvert(messageId)
    })
    try {
      const command = session.runCommand('cm')
      await waitUntil(() => converting)
      // 状态卡还没开好时到达的 stop、kill 同样在到达时取消；压缩还没发出，不打断、不强停空闲的后端。
      expect(cancelCompactionOnArrival(session, 'text', text('stop'))).toBe(true)
      session.cancelManualCompaction(true, 10)
      releaseCard()
      expect(await command).toBe(true)
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(compactCalls).toBe(0)
      expect(proc.interrupts).toBe(0)
      expect(proc.kills).toBe(0)
      expect(session.manualContextCompactionPending).toBe(false)
      expect(footers().some(content => content.includes('🛑 上下文压缩已取消'))).toBe(true)
    } finally {
      convert.mockRestore()
      releaseCard()
      session.dispose()
    }
  })

  for (const block of ['an unconfirmed process stop', 'unconfirmed model settings'] as const) {
    test(`cm is refused like ordinary messages while the session has ${block}`, async () => {
      const { session, proc } = compacting(`compact-refused-${block.replace(/ /g, '-')}`, true)
      let compactCalls = 0
      proc.compactThread = async () => { compactCalls++ }
      if (block === 'an unconfirmed process stop') {
        session.blockedProc = proc
        session.blockedProcReason = 'kill returned while process still reports alive'
      } else {
        session.modelSettingsChange = { proc, phase: 'pending', cancel: () => {} }
      }
      try {
        expect(await session.runCommand('cm')).toBe(true)
        expect(compactCalls).toBe(0)
        expect(session.manualContextCompactionPending).toBe(false)
        const reason = block === 'an unconfirmed process stop' ? '会话已阻断' : '模型设置仍在等待后端确认'
        expect(footers().some(content => content.includes(reason))).toBe(true)
      } finally {
        session.modelSettingsChange = null
        session.blockedProc = null
        session.dispose()
      }
    })
  }

  test('a failure that was not requested is still reported as a failure', async () => {
    const { session, proc } = compacting('compact-cancel-unrequested', true)
    try {
      const command = session.runCommand('cm')
      await new Promise(resolve => setTimeout(resolve, 20))
      proc.emit('cancelled')
      await command
      expect(footers().some(content => content.includes('❌ 上下文压缩失败: Compaction canceled.'))).toBe(true)
      // A cancellation flag from an earlier run must not relabel the next failure.
      session.manualContextCompactionCancelled = true
      const again = session.runCommand('cm')
      await new Promise(resolve => setTimeout(resolve, 20))
      proc.emit('cancelled')
      await again
      expect(footers().filter(content => content.includes('❌ 上下文压缩失败')).length).toBeGreaterThanOrEqual(2)
    } finally {
      session.dispose()
    }
  })
})

describe('Session automatic context compaction events', () => {
  test('deduplicates repeated completion for the same compaction item', async () => {
    const session = new Session('compact-dedupe', 'chat_id') as any
    const turn = turnState('card_compact_dedupe')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const start = {
      phase: 'start', threadId: 'thread_1', turnId: 'turn_1', itemId: 'compact_1',
    }
    const end = {
      phase: 'end', threadId: 'thread_1', turnId: 'turn_1', itemId: 'compact_1',
    }

    try {
      session.handleContextCompacted(start)
      session.handleContextCompacted(end)
      session.handleContextCompacted({ ...end, sourceMethod: 'rawResponseItem/completed' })
      // Same physical completion through a turn-only surface, then an
      // anonymous legacy surface, must both be coalesced even before the
      // first Card Kit write has landed.
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_1', turnId: 'turn_1',
      })
      session.handleContextCompacted({ phase: 'event' })
      await cardkit.flush(turn.cardId)
      await waitUntil(() => turn.contextCompactionCompleted.has('compact_1'))

      expect(turn.contextCompactCount).toBe(1)
      expect(turn.contextCompactionPending.size).toBe(0)
      expect(turn.contextCompactionCompleted.has('compact_1')).toBe(true)
      const compactAdds = calls.filter(call =>
        call.method === 'POST' &&
        call.path === `/cards/${turn.cardId}/elements` &&
        JSON.parse(call.body.elements)[0]?.element_id === 'context_compact_0'
      )
      const compactReplaces = calls.filter(call =>
        call.method === 'PUT' &&
        call.path === `/cards/${turn.cardId}/elements/context_compact_0`
      )
      expect(compactAdds).toHaveLength(1)
      expect(compactReplaces).toHaveLength(1)
      expect(sentRawTexts).toHaveLength(0)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test('treats a completion delivered after card close as a logged lifecycle event', () => {
    const session = new Session('compact-after-close', 'chat_id') as any

    session.handleContextCompacted({
      phase: 'end', threadId: 'thread_closed', turnId: 'turn_closed', itemId: 'compact_closed',
    })

    expect(sentRawTexts).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })

  test('deduplicates generic-turn completion followed by an item completion', async () => {
    const session = new Session('compact-alias-order', 'chat_id') as any
    const turn = turnState('card_compact_alias_order')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)

    try {
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_alias', turnId: 'turn_alias',
      })
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_alias', turnId: 'turn_alias', itemId: 'compact_alias',
      })
      await cardkit.flush(turn.cardId)
      await waitUntil(() => turn.contextCompactionCompleted.has('turn_alias'))

      expect(turn.contextCompactCount).toBe(1)
      let compactAdds = calls.filter(call =>
        call.method === 'POST' &&
        call.path === `/cards/${turn.cardId}/elements` &&
        JSON.parse(call.body.elements)[0]?.element_id?.startsWith('context_compact_')
      )
      expect(compactAdds).toHaveLength(1)
      // Once compact_alias claimed the generic turn receipt, a different
      // explicit item in the same turn must remain a new compaction.
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_alias', turnId: 'turn_alias', itemId: 'compact_alias_b',
      })
      await waitUntil(() => turn.contextCompactionCompleted.has('compact_alias_b'))
      compactAdds = calls.filter(call =>
        call.method === 'POST' &&
        call.path === `/cards/${turn.cardId}/elements` &&
        JSON.parse(call.body.elements)[0]?.element_id?.startsWith('context_compact_')
      )
      expect(compactAdds).toHaveLength(2)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test('deduplicates an anonymous completion followed by an identified alias', async () => {
    const session = new Session('compact-anonymous-alias', 'chat_id') as any
    const turn = turnState('card_compact_anonymous_alias')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)

    try {
      session.handleContextCompacted({ phase: 'event' })
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_anon', turnId: 'turn_anon', itemId: 'compact_anon',
      })
      await cardkit.flush(turn.cardId)
      await waitUntil(() => turn.lastContextCompactionWasAnonymous)

      expect(turn.contextCompactCount).toBe(1)
      const compactAdds = calls.filter(call =>
        call.method === 'POST' &&
        call.path === `/cards/${turn.cardId}/elements` &&
        JSON.parse(call.body.elements)[0]?.element_id?.startsWith('context_compact_')
      )
      expect(compactAdds).toHaveLength(1)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test('a distinct explicit item in the same backend turn is not swallowed by the turn alias', async () => {
    const session = new Session('compact-distinct-items', 'chat_id') as any
    const turn = turnState('card_compact_distinct_items')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)

    try {
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_shared', turnId: 'turn_shared', itemId: 'compact_item_a',
      })
      await waitUntil(() => turn.contextCompactionCompleted.has('compact_item_a'))
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_shared', turnId: 'turn_shared', itemId: 'compact_item_b',
      })
      await waitUntil(() => turn.contextCompactionCompleted.has('compact_item_b'))

      expect(turn.contextCompactCount).toBe(2)
      const compactAdds = calls.filter(call =>
        call.method === 'POST' &&
        call.path === `/cards/${turn.cardId}/elements` &&
        JSON.parse(call.body.elements)[0]?.element_id?.startsWith('context_compact_')
      )
      expect(compactAdds).toHaveLength(2)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test('an explicit unmatched item completion does not consume another pending item', async () => {
    const session = new Session('compact-item-owner', 'chat_id') as any
    const turn = turnState('card_compact_item_owner')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)

    try {
      session.handleContextCompacted({
        phase: 'start', threadId: 'thread_items', turnId: 'turn_items', itemId: 'compact_a',
      })
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_items', turnId: 'turn_items', itemId: 'compact_b',
      })
      await waitUntil(() => turn.contextCompactionCompleted.has('compact_b'))

      expect(turn.contextCompactionPending.has('compact_a')).toBe(true)
      expect(turn.contextCompactCount).toBe(2)
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_items', turnId: 'turn_items', itemId: 'compact_a',
      })
      await waitUntil(() => turn.contextCompactionCompleted.has('compact_a'))
      expect(turn.contextCompactionPending.size).toBe(0)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test('does not attach an old turn compaction completion to a newer turn', async () => {
    const session = new Session('compact-owner', 'chat_id') as any
    const oldTurn = turnState('card_compact_owner_old')
    oldTurn.userOpenId = ''
    session.currentTurn = oldTurn
    cardkit.recordCardCreated(oldTurn.cardId, 1)
    session.handleContextCompacted({
      phase: 'start', threadId: 'thread_owner', turnId: 'turn_old', itemId: 'compact_owner',
    })
    await cardkit.flush(oldTurn.cardId)

    const newTurn = turnState('card_compact_owner_new')
    newTurn.userOpenId = ''
    session.currentTurn = newTurn
    cardkit.recordCardCreated(newTurn.cardId, 1)

    try {
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_owner', turnId: 'turn_old', itemId: 'compact_owner',
      })
      await cardkit.flush(newTurn.cardId)

      expect(newTurn.contextCompactCount).toBe(0)
      expect(newTurn.contextCompactionPending.size).toBe(0)
      expect(calls.some(call =>
        call.path === `/cards/${newTurn.cardId}/elements` &&
        call.method === 'POST' &&
        JSON.parse(call.body.elements)[0]?.element_id?.startsWith('context_compact_')
      )).toBe(false)
      expect(sentRawTexts).toHaveLength(0)
    } finally {
      session.stopFooterStatus(oldTurn)
      session.stopFooterStatus(newTurn)
      await cardkit.dispose(oldTurn.cardId)
      await cardkit.dispose(newTurn.cardId)
    }
  })

  test('buffers compaction events while the conversation card is opening', async () => {
    const session = new Session('compact-open-window', 'chat_id') as any
    session.pendingTurnInputs = ['hello']
    const owner = session.beginTurnOpen(null, 0, true)
    let signalConvertStarted: () => void = () => {}
    const convertStarted = new Promise<void>(resolve => { signalConvertStarted = resolve })
    let releaseConvert: () => void = () => {}
    const convertGate = new Promise<void>(resolve => { releaseConvert = resolve })
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      if (path === '/cards/id_convert') {
        signalConvertStarted()
        await convertGate
        return new Response(JSON.stringify({ code: 0, data: { card_id: 'card_compact_opened' } }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    const opening = session.openTurnCard(owner, '', 'user_message')
    await convertStarted
    session.handleContextCompacted({
      phase: 'start', threadId: 'thread_open', turnId: 'turn_open', itemId: 'compact_open',
    })
    session.handleContextCompacted({
      phase: 'end', threadId: 'thread_open', turnId: 'turn_open', itemId: 'compact_open',
    })
    expect(owner.pendingCompactions).toHaveLength(2)

    let turn: any = null
    try {
      releaseConvert()
      turn = await opening
      expect(turn?.cardId).toBe('card_compact_opened')
      await waitUntil(() => turn.contextCompactionCompleted.has('compact_open'))
      expect(turn.contextCompactCount).toBe(1)
      expect(sentRawTexts).toHaveLength(0)
    } finally {
      releaseConvert()
      session.releaseTurnOpen(owner)
      if (turn) {
        session.stopFooterStatus(turn)
        await cardkit.dispose(turn.cardId)
      }
    }
  })

  test('an eager pre-input card open does not claim a late prior-turn compaction', () => {
    const session = new Session('compact-eager-open', 'chat_id') as any
    const owner = session.beginTurnOpen(null, 0, false)

    session.handleContextCompacted({
      phase: 'end', threadId: 'thread_prior', turnId: 'turn_prior', itemId: 'compact_prior',
    })

    expect(owner.pendingCompactions).toHaveLength(0)
    expect(sentRawTexts).toHaveLength(0)
    session.releaseTurnOpen(owner)
  })

  test('manual compact completion never leaks into a newly opened turn', async () => {
    const session = new Session('compact-manual-owner', 'chat_id') as any
    const turn = turnState('card_compact_manual_owner')
    session.currentTurn = turn
    session.manualContextCompactionPending = true
    cardkit.recordCardCreated(turn.cardId, 1)

    try {
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_manual', turnId: 'turn_manual', itemId: 'compact_manual',
      })
      session.manualContextCompactionPending = false
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_manual', turnId: 'turn_manual',
      })
      session.handleContextCompacted({ phase: 'event' })

      expect(turn.contextCompactCount).toBe(0)
      expect(turn.contextCompactionPending.size).toBe(0)
      expect(calls).toHaveLength(0)
    } finally {
      session.manualContextCompactionPending = false
      await cardkit.dispose(turn.cardId)
    }
  })

  test('an anonymous manual completion tombstones an immediate identified alias', async () => {
    const session = new Session('compact-manual-anonymous', 'chat_id') as any
    const turn = turnState('card_compact_manual_anonymous')
    session.currentTurn = turn
    session.manualContextCompactionPending = true
    cardkit.recordCardCreated(turn.cardId, 1)

    try {
      session.handleContextCompacted({ phase: 'event' })
      session.manualContextCompactionPending = false
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_manual_alias', turnId: 'turn_manual_alias', itemId: 'compact_manual_alias',
      })
      expect(turn.contextCompactCount).toBe(0)
      expect(calls).toHaveLength(0)
    } finally {
      session.manualContextCompactionPending = false
      await cardkit.dispose(turn.cardId)
    }
  })

  test('moves an in-progress compaction panel to the replacement card', async () => {
    const session = new Session('compact-rotate', 'chat_id') as any
    const turn = turnState('card_compact_old')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      const data = path === '/cards/id_convert' ? { card_id: 'card_compact_new' } : {}
      return new Response(JSON.stringify({ code: 0, data }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    try {
      session.handleContextCompacted({
        phase: 'start', threadId: 'thread_2', turnId: 'turn_2', itemId: 'compact_2',
      })
      await cardkit.flush(turn.cardId)
      session.startMidTurnRotate(turn)
      await turn.rotating

      expect(turn.cardId).toBe('card_compact_new')
      expect(turn.contextCompactionPending.get('compact_2')?.cardId).toBe('card_compact_new')
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_2', turnId: 'turn_2', itemId: 'compact_2',
      })
      await waitUntil(() => turn.contextCompactionCompleted.has('compact_2'))
      await cardkit.flush(turn.cardId)

      expect(calls.some(call =>
        call.method === 'POST' &&
        call.path === '/cards/card_compact_new/elements' &&
        JSON.parse(call.body.elements)[0]?.element_id === 'context_compact_0'
      )).toBe(true)
      expect(calls.some(call =>
        call.method === 'PUT' &&
        call.path === '/cards/card_compact_new/elements/context_compact_0'
      )).toBe(true)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test('commits completion receipts only after Card Kit lands and allows retry after MISS', async () => {
    const session = new Session('compact-write-retry', 'chat_id') as any
    const turn = turnState('card_compact_write_retry')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1, (code, failure) => {
      session.onCardWriteFailure(turn, turn.cardId, code, failure)
    })
    let rejectCompletion = true
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      if (
        rejectCompletion &&
        method === 'PUT' &&
        path === `/cards/${turn.cardId}/elements/context_compact_0`
      ) {
        return new Response(JSON.stringify({ code: 300121, msg: 'temporary replace reject' }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch
    const start = {
      phase: 'start', threadId: 'thread_retry', turnId: 'turn_retry', itemId: 'compact_retry',
    }
    const end = {
      phase: 'end', threadId: 'thread_retry', turnId: 'turn_retry', itemId: 'compact_retry',
    }

    try {
      session.handleContextCompacted(start)
      session.handleContextCompacted(end)
      await waitUntil(() => !turn.contextCompactionCompleting.has('compact_retry'))
      expect(turn.contextCompactionPending.has('compact_retry')).toBe(true)
      expect(turn.contextCompactionCompleted.has('compact_retry')).toBe(false)

      rejectCompletion = false
      session.handleContextCompacted(end)
      await waitUntil(() => turn.contextCompactionCompleted.has('compact_retry'))
      expect(turn.contextCompactionPending.size).toBe(0)
      const completionPuts = calls.filter(call =>
        call.method === 'PUT' &&
        call.path === `/cards/${turn.cardId}/elements/context_compact_0`
      )
      expect(completionPuts).toHaveLength(2)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test('a capacity failure while completing automatically retries on the replacement card', async () => {
    const session = new Session('compact-capacity-rotate', 'chat_id') as any
    const turn = turnState('card_compact_capacity_old')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1, (code, failure) => {
      session.onCardWriteFailure(turn, turn.cardId, code, failure)
    })
    let rejectOldCompletion = true
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      if (path === '/cards/id_convert') {
        return new Response(JSON.stringify({ code: 0, data: { card_id: 'card_compact_capacity_new' } }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (
        rejectOldCompletion &&
        method === 'PUT' &&
        path === '/cards/card_compact_capacity_old/elements/context_compact_0'
      ) {
        rejectOldCompletion = false
        return new Response(JSON.stringify({ code: 300305, msg: 'number of card components exceeds 200' }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    try {
      session.handleContextCompacted({
        phase: 'start', threadId: 'thread_capacity', turnId: 'turn_capacity', itemId: 'compact_capacity',
      })
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_capacity', turnId: 'turn_capacity', itemId: 'compact_capacity',
      })
      await waitUntil(() => turn.contextCompactionCompleted.has('compact_capacity'))

      expect(turn.cardId).toBe('card_compact_capacity_new')
      expect(turn.rotateCount).toBe(1)
      expect(turn.failureRotateCount).toBe(1)
      expect(calls.some(call =>
        call.method === 'PUT' &&
        call.path === '/cards/card_compact_capacity_new/elements/context_compact_0'
      )).toBe(true)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  for (const withStart of [false, true]) {
    test(`an oversized compaction completion stops retrying unchanged content without blocking later output (start=${withStart})`, async () => {
      const session = new Session('compact-oversized', 'chat_id') as any
      const turn = turnState('card_compact_oversized_0')
      turn.userOpenId = ''
      session.currentTurn = turn
      let replacementCount = 0
      cardkit.recordCardCreated(turn.cardId, 1, (code, failure) => {
        session.onCardWriteFailure(turn, 'card_compact_oversized_0', code, failure)
      })
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
        const body = init?.body ? JSON.parse(String(init.body)) : null
        calls.push({ method: String(init?.method ?? 'GET'), path, body })
        const response = path === '/cards/id_convert'
          ? { code: 0, data: { card_id: `card_compact_oversized_${++replacementCount}` } }
          : String(body?.element ?? body?.elements).includes('✅ 🚨 上下文压缩')
            ? { code: 200860, msg: 'card over max size' }
            : { code: 0, data: {} }
        return new Response(JSON.stringify(response), { headers: { 'Content-Type': 'application/json' } })
      }) as typeof fetch
      const notice = { threadId: 'thread_oversized', turnId: 'turn_oversized', itemId: 'compact_oversized' }
      try {
        if (withStart) session.handleContextCompacted({ ...notice, phase: 'start' })
        session.handleContextCompacted({ ...notice, phase: 'end' })
        await waitUntil(() => !turn.contextCompactionCompleting.has('compact_oversized') && !turn.rotating)
        expect(replacementCount).toBe(1)
        expect(turn.contextCompactionCompleted.has('compact_oversized')).toBe(false)
        expect(turn.cardRotationFailed).toBe(false)
        expect(sentRawTexts).toHaveLength(1)
        expect(sentRawTexts[0]).toContain('换卡后仍超出飞书容量，写入失败')
        expect(sentRawTexts[0]).toContain('message=card over max size')
        expect(sentRawTexts[0]).toContain('log_id=MISS')
        expect(await cardkit.addElementChecked(turn.cardId, {
          tag: 'markdown', element_id: 'later_output', content: '后续回复仍可写入',
        })).toBe(true)
      } finally {
        if (turn.rotating) await turn.rotating
        session.stopFooterStatus(turn)
        for (let i = 0; i <= replacementCount; i++) await cardkit.dispose(`card_compact_oversized_${i}`)
      }
    })
  }

  test('a duplicate start-panel add reconciles with a terminal replace', async () => {
    const session = new Session('compact-start-add-retry', 'chat_id') as any
    const turn = turnState('card_compact_start_add_retry')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1, (code, failure) => {
      session.onCardWriteFailure(turn, turn.cardId, code, failure)
    })
    let compactAddAttempt = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      const addedElement = method === 'POST' && path === `/cards/${turn.cardId}/elements`
        ? JSON.parse(calls.at(-1)?.body.elements ?? '[]')[0]
        : null
      if (addedElement?.element_id === 'context_compact_0' && ++compactAddAttempt === 1) {
        return new Response(JSON.stringify({ code: 300315, msg: 'Duplicate ID; code: 300301' }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    try {
      session.handleContextCompacted({
        phase: 'start', threadId: 'thread_add_retry', turnId: 'turn_add_retry', itemId: 'compact_add_retry',
      })
      session.handleContextCompacted({
        phase: 'end', threadId: 'thread_add_retry', turnId: 'turn_add_retry', itemId: 'compact_add_retry',
      })
      await waitUntil(() => turn.contextCompactionCompleted.has('compact_add_retry'))

      expect(compactAddAttempt).toBe(1)
      expect(calls.some(call =>
        call.method === 'PUT' &&
        call.path.endsWith('/elements/context_compact_0')
      )).toBe(true)
      expect(turn.contextCompactionPending.size).toBe(0)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })
})

describe('Session model settings completion', () => {
  let previousSources: ReturnType<typeof listTokenSources>
  beforeEach(() => { previousSources = listTokenSources() })
  afterEach(() => {
    resetTokenSourceRegistry()
    for (const source of previousSources) registerTokenSource(source)
  })

  function setup(provider: 'claude' | 'dsh' | 'codex' = 'claude') {
    const sourceId = `settings-${provider}`
    registerTokenSource({ id: sourceId, kind: 'test', agent: provider, display: sourceId, enabled: true,
      models: ['review-before', 'review-after'].map(model => ({ model, display: model,
        efforts: ['high', 'max'], defaultEffort: 'high' })),
      defaultModel: 'review-before', modelCatalogState: { status: 'ready', updatedAt: 1 },
      refreshModels: async () => {}, spawnEnv: env => env, resolveSpawnModel: model => model,
      readUsage: async () => ({ state: 'not_applicable', windows: [] }),
    })
    const session = new Session(`settings-${provider}`, 'chat_id') as any
    const proc = new FakeAgentProc(provider, 'settings-session', sourceId)
    proc.lastModel = 'review-before'; proc.lastEffort = 'high'
    Object.assign(session, { proc, selectedProvider: provider, selectedTokenSourceId: sourceId,
      selectedModel: 'review-before', selectedEffort: 'high', initCount: 1 })
    session.modelPanels.set('settings', { models: ['review-before', 'review-after'].map(model => ({
      provider, sourceId, model, displayName: model, efforts: [{ effort: 'high' }, { effort: 'max' }],
    })) })
    return { session, proc, sourceId }
  }

  function deferUpdate(proc: FakeAgentProc) {
    let release!: () => void
    let reject!: (error: Error) => void
    const gate = new Promise<void>((resolve, fail) => { release = resolve; reject = fail })
    proc.setModelSettings = async (model, effort) => {
      proc.setModelSettingsCalls.push([model, effort])
      await gate
      proc.lastModel = model; proc.lastEffort = effort
    }
    const original = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: any, ms: number, ...args: any[]) =>
      original(callback, ms === 20_000 ? 5 : ms, ...args)) as any)
    return { release, reject, restore: () => { timer.mockRestore(); release() } }
  }

  test.each(['claude', 'dsh'] as const)('busy %s keeps the late acknowledgement and prevents overlapping selections', async provider => {
    const { session, proc } = setup(provider)
    session.currentTurn = { ...turnState(), provider }
    const deferred = deferUpdate(proc)
    const save = spyOn(feishu, 'bindSessionModelChecked')
    const model = provider === 'claude' ? 'review-before' : 'review-after'
    try {
      const pending = await session.onModelEffortSelect(model, 'max', 'settings', '', provider)
      expect(pending.pending).toBe(true)
      expect(pending.message).toContain('尚不能判断')
      expect(JSON.stringify(pending.card)).not.toContain('选择已保存')
      expect(save).not.toHaveBeenCalled()
      expect(session.selectedEffort).toBe('high')
      expect((await session.onModelEffortSelect('review-before', 'high', 'settings', '', provider)).message).toContain('本次选择未执行')
      await session.onUserMessage('new input while settings are unknown')
      expect(proc.sentTexts).toEqual([])
      expect(sentTexts.join('\n')).toContain('本条消息未送给 Agent')
      deferred.release()
      expect((await pending.completion).ok).toBe(true)
      expect(session.selectedModel).toBe(model)
      expect(session.selectedEffort).toBe('max')
      expect(save).toHaveBeenCalledTimes(1)
      expect(session.modelSettingsChange).toBeNull()
      expect(proc.setModelSettingsCalls).toHaveLength(1)
    } finally { deferred.restore(); save.mockRestore(); session.dispose() }
  })

  test('soft stop interrupts the task without claiming an uncancellable model update was cancelled', async () => {
    const { session, proc } = setup('dsh')
    session.currentTurn = { ...turnState(), provider: 'dsh' }
    const interrupt = spyOn(proc, 'sendInterrupt')
    const deferred = deferUpdate(proc)
    try {
      const pending = await session.onModelEffortSelect('review-after', 'max', 'settings', '', 'dsh')
      expect(await session.runCommand('stop')).toBe(true)
      expect(interrupt).toHaveBeenCalledTimes(1)
      expect(proc.isAlive()).toBe(true)
      expect(session.modelSettingsChange.phase).toBe('pending')
      expect(session.selectedModel).toBe('review-before')
      deferred.release()
      expect((await pending.completion).ok).toBe(true)
      expect(session.selectedModel).toBe('review-after')
    } finally { deferred.restore(); interrupt.mockRestore(); session.dispose() }
  })

  test('process stop cancels the pending selection and ignores an old process acknowledgement', async () => {
    const { session, proc } = setup()
    const deferred = deferUpdate(proc)
    const save = spyOn(feishu, 'bindSessionModelChecked')
    try {
      const pending = await session.onModelEffortSelect('review-after', 'max', 'settings', '', 'claude')
      expect(pending.pending).toBe(true)
      await session.stop('test stop', { announce: false })
      const replacement = new FakeAgentProc('claude', 'new-session', proc.tokenSourceId)
      session.proc = replacement
      deferred.release()
      const result = await pending.completion
      expect(result.ok).toBe(false)
      expect(result.message).toContain('原进程正在停止')
      expect(save).not.toHaveBeenCalled()
      expect(session.selectedModel).toBe('review-before')
      expect(session.proc).toBe(replacement)
    } finally { deferred.restore(); save.mockRestore(); session.dispose() }
  })

  test('shutdown settles an unanswered model update before draining card actions', async () => {
    const { session, proc } = setup()
    const deferred = deferUpdate(proc)
    try {
      const pending = await session.onModelEffortSelect('review-after', 'max', 'settings', '', 'claude')
      session.closeModelSettingsChanges()
      expect((await pending.completion).message).toContain('daemon 正在停止')
      expect(session.selectedModel).toBe('review-before')
      expect((await session.onModelEffortSelect('review-after', 'max', 'settings', '', 'claude')).message).toContain('本次模型选择未执行')
      expect(proc.setModelSettingsCalls).toHaveLength(1)
    } finally { deferred.restore(); session.dispose() }
  })

  test('a late rejection remains visible and reselecting the saved model actually reapplies it', async () => {
    const { session, proc } = setup()
    const deferred = deferUpdate(proc)
    try {
      const pending = await session.onModelEffortSelect('review-after', 'max', 'settings', '', 'claude')
      deferred.reject(new Error('backend control rejected'))
      const result = await pending.completion
      expect(result.ok).toBe(false)
      expect(result.message).toContain('backend control rejected')
      expect(session.currentModelLabel()).toBeNull()
      expect(session.currentEffortLabel()).toBeNull()
      await session.onUserMessage('must not reach an unconfirmed model')
      expect(proc.sentTexts).toEqual([])
      proc.setModelSettings = FakeAgentProc.prototype.setModelSettings.bind(proc)
      const retry = await session.onModelEffortSelect('review-before', 'high', 'settings', '', 'claude')
      expect(retry.ok).toBe(true)
      expect(retry.message).not.toContain('当前已是')
      expect(proc.setModelSettingsCalls.at(-1)).toEqual(['review-before', 'high'])
      expect(session.modelSettingsChange).toBeNull()
    } finally { deferred.restore(); session.dispose() }
  })

  test('partial Claude success shows the confirmed model and MISS effort until a successful retry', async () => {
    const { session, sourceId } = setup()
    const proc = new ClaudeAgentProcess({ workDir: session.workDir, tokenSourceId: sourceId,
      model: 'review-before', effort: 'high' }) as any
    session.proc = proc
    proc.started = true
    let actualModel = 'review-before'
    proc.query = { setModel: async (model: string) => { actualModel = model },
      applyFlagSettings: async () => { throw new Error('flag settings rejected') } }
    const save = spyOn(feishu, 'bindSessionModelChecked')
    try {
      const failed = await session.onModelEffortSelect('review-after', 'max', 'settings', '', 'claude')
      expect(failed.ok).toBe(false)
      expect(failed.message).toContain('模型已切换为 review-after')
      expect(failed.message).toContain('思考档位未确认')
      expect(failed.message).toContain('flag settings rejected')
      expect(actualModel).toBe('review-after')
      expect(session.currentModelLabel()).toBe('review-after')
      expect(session.currentEffortLabel()).toBeNull()
      expect(session.runtimeModelSelection()).toEqual({ provider: 'claude', model: 'review-after', effort: null })
      expect(save).not.toHaveBeenCalled()
      expect(session.selectedModel).toBe('review-before')
      proc.query.applyFlagSettings = async () => {}
      const retry = await session.onModelEffortSelect('review-after', 'max', 'settings', '', 'claude')
      expect(retry.ok).toBe(true)
      expect(session.currentEffortLabel()).toBe('max')
      expect(session.selectedModel).toBe('review-after')
      expect(save).toHaveBeenCalledTimes(1)
    } finally { save.mockRestore(); session.dispose() }
  })

  test('persistence failure after backend success preserves the confirmed runtime settings', async () => {
    const { session, proc } = setup()
    proc.setModelSettings = async (model, effort) => { proc.lastModel = model; proc.lastEffort = effort }
    const save = spyOn(feishu, 'bindSessionModelChecked').mockImplementation(() => { throw new Error('model fsync failed') })
    try {
      const result = await session.onModelEffortSelect('review-after', 'max', 'settings', '', 'claude')
      expect(result.ok).toBe(false)
      expect(result.message).toContain('模型和思考档位已应用，但保存选择失败')
      expect(result.message).toContain('model fsync failed')
      expect(session.selectedModel).toBe('review-before')
      expect(session.runtimeModelSelection()).toEqual({ provider: 'claude', model: 'review-after', effort: 'max' })
      save.mockImplementation(() => {})
      expect((await session.onModelEffortSelect('review-after', 'max', 'settings', '', 'claude')).ok).toBe(true)
      expect(session.selectedModel).toBe('review-after')
      expect(session.modelSettingsChange).toBeNull()
    } finally { save.mockRestore(); session.dispose() }
  })

  test('source configuration changes during confirmation cannot silently stop a process or save a stale selection', async () => {
    const { session, proc, sourceId } = setup()
    const source = getTokenSource(sourceId)!
    source.spawnRevision = 'before'
    session.procSourceRevisions.set(proc, tokenSourceProcessRevision(source, 'review-before'))
    const deferred = deferUpdate(proc)
    const save = spyOn(feishu, 'bindSessionModelChecked')
    try {
      const pending = await session.onModelEffortSelect('review-after', 'max', 'settings', '', 'claude')
      source.spawnRevision = 'changed'
      deferred.release()
      const result = await pending.completion
      expect(result.ok).toBe(false)
      expect(result.message).toContain('进程账号配置已变化')
      expect(proc.killCalls).toBe(0)
      expect(save).not.toHaveBeenCalled()
      expect(session.selectedModel).toBe('review-before')
      expect(session.currentModelLabel()).toBe('review-after')
    } finally { deferred.restore(); save.mockRestore(); session.dispose() }
  })

  test('queued input waits for model confirmation and resumes once using the selected model', async () => {
    const { session, proc } = setup('dsh')
    const deferred = deferUpdate(proc)
    session.currentTurn = { ...turnState(), provider: 'dsh' }
    session.pendingMidTurnMsgs.push({ text: 'queued request', wireText: 'queued request', userOpenId: 'ou_user', msgId: '' })
    try {
      const pending = await session.onModelEffortSelect('review-after', 'max', 'settings', '', 'dsh')
      session.currentTurn = null
      await session.drainMidTurnAndOpen()
      expect(session.pendingMidTurnMsgs).toHaveLength(1)
      expect(proc.sentTexts).toEqual([])
      deferred.release()
      expect((await pending.completion).ok).toBe(true)
      await waitUntil(() => proc.sentTexts.length === 1)
      expect(proc.sentTexts[0]).toContain('queued request')
      expect(session.currentTurn.model).toBe('review-after')
      expect(session.pendingMidTurnMsgs).toEqual([])
    } finally {
      deferred.restore()
      if (session.currentTurn) await session.closeTurnCard()
      session.dispose()
    }
  })

  test('busy Codex selection accurately says restart is required', async () => {
    const { session } = setup('codex')
    session.currentTurn = turnState()
    try {
      const result = await session.onModelEffortSelect('review-after', 'high', 'settings', '', 'codex')
      expect(result.ok).toBe(true)
      expect(JSON.stringify(result.card)).toContain('需重启进程生效')
      expect(JSON.stringify(result.card)).not.toContain('后续新 turn 使用')
    } finally { session.dispose() }
  })

  test('Codex persistence failure cannot claim that the running model was already changed', async () => {
    const { session } = setup('codex')
    session.currentTurn = turnState()
    const save = spyOn(feishu, 'bindSessionModelChecked').mockImplementation(() => { throw new Error('model fsync failed') })
    try {
      const result = await session.onModelEffortSelect('review-after', 'high', 'settings', '', 'codex')
      expect(result).toMatchObject({ ok: false, message: '模型切换失败: model fsync failed' })
      expect(session.selectedModel).toBe('review-before')
      expect(session.runtimeModelSelection()).toEqual({ provider: 'codex', model: 'review-before', effort: 'high' })
      expect(session.modelSettingsChange).toBeNull()
    } finally { save.mockRestore(); session.dispose() }
  })

  test('a running DSH or Antigravity process without an effort reading shows MISS, never a Codex default, while another provider is selected', () => {
    for (const provider of ['dsh', 'agy'] as const) {
      const session = new Session(`runtime-effort-${provider}`, 'chat_id') as any
      const proc = new FakeAgentProc(provider, 'native-session', provider) as any
      proc.lastModel = 'running-model'
      proc.lastEffort = null
      session.proc = proc
      session.selectedProvider = 'codex'
      try {
        expect(session.runtimeModelSelection()).toEqual({ provider, model: 'running-model', effort: null })
      } finally { session.dispose() }
    }
  })
})

describe('Session provider switching', () => {
  beforeAll(() => {
    buildTokenSourcesFromConfig()
    // 切换用例从目录刷新成功后开始；只准备测试数据，不访问真实账号。
    const glm = getTokenSource('glm')!
    glm.enabled = true
    glm.models = [{ model: 'GLM-5.2', display: 'GLM-5.2', efforts: ['max'], defaultEffort: 'max' }]
    glm.defaultModel = 'GLM-5.2'
    glm.modelCatalogState = { status: 'ready', updatedAt: 1 }
    const deepseek = getTokenSource('deepseek')!
    deepseek.enabled = true
    deepseek.models = [{ model: 'deepseek-v4-pro', display: 'DeepSeek V4 Pro', efforts: ['high'], defaultEffort: 'high' }]
    deepseek.defaultModel = 'deepseek-v4-pro'
    deepseek.modelCatalogState = { status: 'ready', updatedAt: 1 }
  })
  afterAll(() => resetTokenSourceRegistry())

  test('uses the channel instructions with each backend\'s question tool', () => {
    const session = new Session('probe', 'chat_id') as any

    for (const provider of ['codex', 'claude', 'dsh', 'agy'] as const) {
      session.selectedProvider = provider
      expect(session.spawnDeveloperInstructions()).toBe(channelInstructions(provider))
    }
    expect(channelInstructions('codex')).not.toBe(channelInstructions('claude'))

    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'claude-sub'
    expect(session.spawnDeveloperInstructions()).toBe(channelInstructions('claude'))
    expect(session.spawnDeveloperInstructions()).toContain('AskUserQuestion')
    session.dispose()
  })

  test('Claude models start with the send_to_user tool and its line, other models without either', () => {
    const session = new Session('probe', 'chat_id') as any
    const launches: any[] = []
    const spy = spyOn(agentLaunch, 'createAgentProcess').mockImplementation(options => {
      launches.push(options)
      return { process: new FakeAgentProc('claude') as any, sourceRevision: null }
    })
    try {
      session.selectedProvider = 'claude'
      for (const [kind, model] of [['claude-subscription', 'opus'], ['glm', 'GLM-5.2']] as const) {
        session.currentTokenSource = () => ({ id: kind, kind, enabled: true, defaultModel: model })
        session.selectedTokenSourceId = kind
        session.selectedModel = model
        session.selectedEffort = 'max'
        session.spawnAgent()
      }
      expect(launches.map(launch => [launch.model, launch.userMessageTool, launch.developerInstructions])).toEqual([
        ['opus', true, channelInstructions('claude', USER_MESSAGE_TOOL)],
        ['GLM-5.2', undefined, channelInstructions('claude')],
      ])
    } finally {
      spy.mockRestore()
      session.dispose()
    }
  })

  test('a computer without git starts sessions with one line about it', async () => {
    const session = new Session('probe', 'chat_id') as any
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-session-no-git-'))
    // An existing directory next to the project's own, so the lookup would really ask git.
    Object.defineProperty(session, 'workDir', { value: dir })
    const path = process.env.PATH
    const notice = '⚠️ 没有检测到 git：wt 用不了，其他功能照常'
    try {
      expect(session.withWorktreeInstructionNotice('✅ 已就绪')).toBe('✅ 已就绪')
      process.env.PATH = dir
      expect(session.spawnDeveloperInstructions()).toBe(channelInstructions(session.currentProvider()))
      expect(session.delegatedAgentDeveloperInstructions('claude')).toBe('')
      expect(session.withWorktreeInstructionNotice('✅ 已就绪')).toBe(`✅ 已就绪\n${notice}`)
      expect((await session.buildConsoleOpts()).worktreeInstructionNotice).toBe(notice)
    } finally {
      process.env.PATH = path
      session.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('keeps selected provider resume id from being overwritten by stale backend events', () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'codex-thread-1')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.lastSessionId = 'claude-session-1'

    session.persistResumableSessionId()

    expect(boundResumes).toEqual([['probe', 'codex-thread-1', 'codex']])
    expect(session.lastSessionId).toBe('claude-session-1')
  })

  test('fresh Codex init clears the old binding but never persists its unmaterialized thread id', () => {
    const session = new Session('codex-fresh-init', 'chat_id') as any
    const oldRef = { provider: 'codex' as const, sessionId: 'old-thread', cwd: session.workDir }
    resumeRefs.set(`${session.sessionName}:codex`, oldRef)
    session.selectedProvider = 'codex'
    session.lastSessionRef = oldRef
    session.lastSessionId = oldRef.sessionId
    const proc = new FakeAgentProc('codex', 'fresh-thread')
    proc.launchKind = 'fresh'
    proc.conversationResumable = false
    session.proc = proc

    session.wireProc(proc)
    proc.emit('init', { session_id: proc.sessionId })

    expect(boundResumes).toEqual([])
    expect(clearedResumes).toContainEqual([session.sessionName, 'codex'])
    expect(resumeRefs.has(`${session.sessionName}:codex`)).toBe(false)
    expect(session.lastSessionRef).toBeNull()
    expect(session.lastSessionId).toBeNull()
  })

  test('fresh Codex response-level turn_started stays unbound until materialization is confirmed', () => {
    const session = new Session('codex-materialized', 'chat_id') as any
    session.selectedProvider = 'codex'
    const proc = new FakeAgentProc('codex', 'fresh-thread')
    proc.launchKind = 'fresh'
    proc.conversationResumable = false
    session.proc = proc
    session.wireProc(proc)

    proc.emit('init', { session_id: proc.sessionId })
    proc.emit('turn_started', { turn_id: 'turn-1', thread_id: proc.sessionId })
    expect(boundResumes).toEqual([])

    proc.conversationResumable = true
    proc.emit('conversation_materialized', {
      session_id: proc.sessionId,
      source: 'turn/started notification',
    })
    expect(boundResumes).toEqual([[session.sessionName, 'fresh-thread', 'codex']])
    expect(session.lastSessionId).toBe('fresh-thread')
  })

  test('failed Codex materialization verification is visible and never writes a resume point', () => {
    const session = new Session('codex-materialize-fails', 'chat_id') as any
    session.selectedProvider = 'codex'
    const proc = new FakeAgentProc('codex', 'fresh-thread')
    proc.launchKind = 'fresh'
    proc.conversationResumable = false
    session.proc = proc
    session.wireProc(proc)
    proc.emit('init', { session_id: proc.sessionId })

    proc.emit('conversation_materialization_failed', {
      session_id: proc.sessionId,
      path: '/rollouts/rollout-fresh-thread.jsonl',
      source: 'turn/started notification',
      error: new Error('thread/read says not materialized'),
    })

    expect(boundResumes).toEqual([])
    expect(session.lastSessionId).toBeNull()
    expect(sentRawTexts.join('\n')).toContain('Codex 会话落盘确认失败，未写恢复点')
    expect(sentRawTexts.join('\n')).toContain('thread/read says not materialized')
  })

  test('a fast Codex result defers then commits its fork checkpoint after materialization', () => {
    const session = new Session('codex-fast-checkpoint', 'chat_id') as any
    session.selectedProvider = 'codex'
    const proc = new FakeAgentProc('codex', 'fresh-thread')
    proc.launchKind = 'fresh'
    proc.conversationResumable = false
    session.proc = proc
    session.wireProc(proc)
    session.lastTurnUserPreview = 'fast input'
    const checkpoint = {
      provider: 'codex' as const,
      kind: 'turn' as const,
      id: 'turn-fast',
      source: { provider: 'codex' as const, sessionId: 'fresh-thread', cwd: session.workDir },
    }

    proc.emit('result', { is_error: false, checkpoint })
    expect(turnAnchorsBySession.has(session.sessionName)).toBe(false)
    expect(session.pendingCodexTurnAnchors).toHaveLength(1)

    proc.conversationResumable = true
    proc.emit('conversation_materialized', {
      session_id: proc.sessionId,
      source: 'turn/started notification',
    })

    expect(session.pendingCodexTurnAnchors).toHaveLength(0)
    expect(turnAnchorsBySession.get(session.sessionName)).toEqual([{
      checkpoint,
      preview: 'fast input',
      ts: expect.any(Number),
      writes: [],
    }])
  })

  test('resumed Codex init can persist because the source rollout already exists', () => {
    const session = new Session('codex-resume-init', 'chat_id') as any
    session.selectedProvider = 'codex'
    const proc = new FakeAgentProc('codex', 'resumed-thread')
    proc.launchKind = 'resume'
    proc.conversationResumable = true
    session.proc = proc
    session.wireProc(proc)

    proc.emit('init', { session_id: proc.sessionId })

    expect(boundResumes).toEqual([[session.sessionName, 'resumed-thread', 'codex']])
  })

  test('fresh Codex init fails visibly when clearing the old resume binding cannot fsync', async () => {
    const session = new Session('codex-fresh-clear-fails', 'chat_id') as any
    const oldRef = { provider: 'codex' as const, sessionId: 'old-thread', cwd: session.workDir }
    resumeRefs.set(`${session.sessionName}:codex`, oldRef)
    session.selectedProvider = 'codex'
    session.lastSessionRef = oldRef
    session.lastSessionId = oldRef.sessionId
    const proc = new FakeAgentProc('codex', 'fresh-thread')
    proc.launchKind = 'fresh'
    proc.conversationResumable = false
    proc.sendInitialize = () => {
      proc.emit('init', { session_id: proc.sessionId })
    }
    session.spawnAgent = () => proc
    setResumeWriteError(new Error('resume-map clear fsync failed'))
    const statuses: string[] = []

    try {
      const ok = await session.start({
        announce: false,
        onStatus: (status: string) => statuses.push(status),
      })
      expect(ok).toBe(false)
      expect(proc.killCalls).toBe(1)
      expect(statuses.join('\n')).toContain('resume-map clear fsync failed')
      expect(resumeRefs.get(`${session.sessionName}:codex`)).toEqual(oldRef)
      expect(session.lastSessionId).toBe('old-thread')
    } finally {
      setResumeWriteError(null)
    }
  })

  test('persists selected Claude resume id from init before a turn boundary', () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-init')
    session.proc = proc
    session.selectedProvider = 'claude'

    session.wireProc(proc)
    proc.emit('init', { session_id: 'claude-session-init' })

    expect(boundResumes).toEqual([['probe', 'claude-session-init', 'claude']])
    expect(session.lastSessionId).toBe('claude-session-init')
  })

  test('persists selected Claude resume id from result if turn_started was missed', () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-result')
    session.proc = proc
    session.selectedProvider = 'claude'

    session.wireProc(proc)
    proc.emit('result', {})

    expect(boundResumes).toEqual([['probe', 'claude-session-result', 'claude']])
    expect(session.lastSessionId).toBe('claude-session-result')
  })

  test('footer follows the actual Claude process while the persisted target points to Codex', () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    proc.lastModel = 'claude:GLM-5.2[1m]'
    proc.lastEffort = 'max'
    session.proc = proc
    session.selectedProvider = 'codex'
    session.selectedTokenSourceId = 'codex-sub'
    session.selectedModel = 'gpt-5.6-sol'
    session.selectedEffort = 'xhigh'

    const footer = session.withModel('Thinking(1s)')

    expect(footer).toContain('claude · GLM-5.2/max')
    expect(footer).not.toContain('gpt-5.6-sol')
  })

  test('footer keeps the turn snapshot after the persisted target changes', () => {
    const session = new Session('probe', 'chat_id') as any
    session.currentTurn = {
      ...turnState(),
      provider: 'claude',
      model: 'claude:GLM-5.2[1m]',
      effort: 'max',
    }
    session.selectedProvider = 'codex'
    session.selectedModel = 'gpt-5.6-sol'
    session.selectedEffort = 'xhigh'

    const footer = session.withModel('Writing(2s)')

    expect(footer).toContain('claude · GLM-5.2/max')
    expect(footer).not.toContain('gpt-5.6-sol')
  })

  test('consumes hyphenated DSH setup commands before they can reach the model', async () => {
    const session = new Session('probe', 'chat_id') as any
    expect(await session.runCommand('deepseek-harness-setup')).toBe(true)
    expect(await session.runCommand('DEEPSEEK-HARNESS-SETUP one two three')).toBe(true)
    expect(sentTexts.filter(text => text.includes('deepseek-harness-setup')).length).toBe(2)
  })

  test('OpenRouter setup is routed to the registered source without sending credentials to an Agent', async () => {
    const session = new Session('probe', 'chat_id') as any
    expect(await session.runCommand('openrouter-setup')).toBe(true)
    expect(sentTexts.some(text => text.includes('openrouter-setup <api_key>'))).toBe(true)
    expect(session.isRunning()).toBe(false)
  })

  test.each(['stopped', 'idle', 'working'])('disabled Claude subscription rejects new input while %s without stopping the process', async state => {
    const sourceId = 'claude-sub'
    const session = new Session('subscription-off', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'existing-conversation', sourceId)
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = sourceId
    session.selectedModel = 'sonnet'
    session.selectedEffort = 'high'
    session.proc = state === 'stopped' ? null : proc
    session.currentTurn = state === 'working' ? turnState('running-subscription') : null
    session.status = state
    const turn = session.currentTurn
    const hint = 'Claude Code 订阅已禁用；发送 claude-sub on 启用'
    session.tokenSource = () => ({ id: sourceId, kind: 'claude-subscription', enabled: false,
      modelCatalogState: { status: 'disabled', error: hint } })
    try {
      await session.onUserMessage('new task', [], 'ou_user', 'om_new')
      expect(sentTexts.at(-1)).toContain(hint)
      expect(sentTexts.at(-1)).toContain('消息未送给 Agent')
      expect(proc.sentTexts).toEqual([])
      expect(proc.killCalls).toBe(0)
      expect(session.currentTurn).toBe(turn)
      expect(session.pendingMidTurnMsgs).toEqual([])
      expect(session.status).toBe(state)
    } finally { session.currentTurn = null; session.dispose() }
  })

  test.each([false, true])('Claude subscription rechecks the switch after opening an input card (queued=%s)', async queued => {
    const session = new Session('subscription-race', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'existing-conversation', 'claude-sub')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'claude-sub'
    session.selectedModel = 'sonnet'
    session.selectedEffort = 'high'
    session.initCount = 1
    const source = { id: 'claude-sub', kind: 'claude-subscription', agent: 'claude', enabled: true,
      modelCatalogState: { status: 'ready', error: 'Claude Code 订阅已禁用；发送 claude-sub on 启用' } }
    session.tokenSource = () => source
    const statuses: string[] = []
    session.openTurnCard = async () => {
      source.enabled = false
      const turn = turnState('switch-during-card-open')
      session.currentTurn = turn
      session.pendingTurnInputs = []
      return turn
    }
    session.closeTurnCard = async (status: string) => { statuses.push(status); session.currentTurn = null }
    try {
      if (queued) {
        session.pendingMidTurnMsgs = [{ text: 'queued task', wireText: 'queued task', userOpenId: '', msgId: '' }]
        await session.drainMidTurnAndOpen()
      } else await session.onUserMessage('new task')
      expect(proc.sentTexts).toEqual([])
      expect(proc.killCalls).toBe(0)
      expect(statuses.join('\n')).toContain('消息未送给 Agent')
      expect(session.pendingUserMessageCount).toBe(0)
      expect(session.pendingMidTurnMsgs).toEqual([])
      expect(session.currentTurn).toBeNull()
      expect(session.status).toBe('idle')
      source.enabled = true
      expect(await session.sendClaimedUserText(proc, 'enabled again')).toBe(true)
      expect(proc.sentTexts).toHaveLength(1)
      expect(proc.sentTexts[0]).toContain('enabled again')
      expect(proc.killCalls).toBe(0)
    } finally {
      session.dispose()
    }
  })

  test('MD uses cached models immediately and never waits for catalog I/O', async () => {
    const previous = listTokenSources()
    resetTokenSourceRegistry()
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let refreshes = 0
    const models = Array.from({ length: 9 }, (_, i) => ({ model: `vendor/model-${i}`, display: `Model ${i}`, efforts: ['high' as const], defaultEffort: 'high' as const }))
    const source = { id: 'md-cache', kind: 'test', agent: 'codex' as const, display: 'Codex', enabled: true,
      models, defaultModel: models[0].model,
      modelCatalogState: { status: 'ready' as 'ready' | 'loading' | 'failed', updatedAt: 1, error: undefined as string | undefined },
      async refreshModels() { refreshes++; await pending },
      spawnEnv: (env: Record<string, string | undefined>) => env, resolveSpawnModel: (model: string) => model,
      readUsage: async () => ({ state: 'not_applicable' as const, windows: [] }),
    }
    registerTokenSource(source)
    const session = new Session('md-cache-test', 'chat_id')
    const background = refreshAllTokenSourceModels()
    try {
      expect(await session.runCommand('md')).toBe(true)
      expect(JSON.stringify(sentCards[0])).toContain('9 个模型')
      expect(refreshes).toBe(1)
      const panelId = [...session.modelPanels.keys()][0]
      expect(session.modelPanels.get(panelId)?.messageId).toBe('om_status_1')
      expect((await session.onProviderSelect(source.id, panelId)).ok).toBe(true)
      source.models = []
      source.modelCatalogState.status = 'loading'
      await session.showModelPanel()
      expect(JSON.stringify(sentCards.at(-1))).toContain('模型目录加载中')
      expect(JSON.stringify(sentCards.at(-1))).not.toContain('0 个模型')
      const loadingId = [...session.modelPanels.keys()].at(-1)!
      expect((await session.onProviderSelect(source.id, loadingId)).ok).toBe(false)
      source.modelCatalogState.status = 'failed'; source.modelCatalogState.error = 'HTTP 503'
      await session.showModelPanel()
      expect(JSON.stringify(sentCards.at(-1))).toContain('模型目录 MISS')
      expect(JSON.stringify(sentCards.at(-1))).toContain('HTTP 503')
      expect(refreshes).toBe(1)
    } finally {
      release(); await background; session.dispose(); resetTokenSourceRegistry()
      for (const entry of previous) registerTokenSource(entry)
    }
  })

  test('manual model lists refresh immediately while pagination and internal redraws reuse the committed catalog', async () => {
    const { cachedTokenSource, disposeCachedTokenSource } = await import('./token-source-cache')
    const previous = listTokenSources()
    resetTokenSourceRegistry()
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    let refreshes = 0
    const create = () => {
      const raw: import('./token-source').TokenSource = {
        id: 'manual-catalog', kind: 'codex-subscription', agent: 'codex', display: 'Codex', enabled: true,
        models: [], defaultModel: '', accountRevision: () => 'stable', modelCatalogState: { status: 'idle', updatedAt: null },
        async refreshModels() {
          refreshes++; await barrier
          const available = Array.from({ length: 26 }, (_, i) => ({ model: `manual-${i}`, display: `Manual ${i}`, efforts: ['high' as const], defaultEffort: 'high' as const }))
          raw.models = available.slice(0, 25)
          raw.modelSelection = { mode: 'catalog', modelIds: raw.models.map(m => m.model), availableModels: available }
          raw.modelCatalogState = { status: 'ready', updatedAt: Date.now() }
        },
        spawnEnv: env => env, resolveSpawnModel: model => model,
        readUsage: async () => ({ state: 'not_applicable', windows: [] }),
      }
      return raw
    }
    const source = cachedTokenSource(create, {}, 'manual-account', 'manual-config')
    registerTokenSource(source)
    const session = new Session('manual-catalog', 'chat_id')
    try {
      await session.showModelPanel()
      const panelId = [...session.modelPanels.keys()][0]!
      const pending = await session.onProviderSelect(source.id, panelId, true)
      expect(pending.pending).toBe(true)
      expect(pending.canPresent?.()).toBe(true)
      const repeated = await session.onProviderSelect(source.id, panelId, true)
      expect(repeated.completion).toBe(pending.completion)
      expect((await session.onModelPage(panelId, source.id, 0)).ok).toBe(false)
      // Stop stays usable while the shared lookup is still pending. A new
      // explicit request must not reuse the cancelled presentation receipt.
      await session.stop('test', { announce: false })
      const afterStop = await session.onProviderSelect(source.id, panelId, true)
      expect(afterStop.completion).not.toBe(pending.completion)
      release()
      expect((await pending.completion!).canPresent?.()).toBe(false)
      const ready = await afterStop.completion!
      expect(ready.ok).toBe(true)
      expect(ready.canPresent?.()).toBe(true)
      expect(refreshes).toBe(1)
      expect(JSON.stringify(ready.card)).toContain('manual-0')
      expect((await session.onModelPage(panelId, source.id, 1)).ok).toBe(true)
      expect((await session.onProviderSelect(source.id, panelId)).ok).toBe(true)
      expect(refreshes).toBe(1)
      const add = await session.onModelAddOpen(panelId, source.id, true)
      expect(add.pending).toBe(true)
      const hidden = await add.completion!
      expect(hidden.ok).toBe(true)
      expect(JSON.stringify(hidden.card)).toContain('manual-25')
      expect(refreshes).toBe(2)
      expect((await session.onModelAddOpen(panelId, source.id)).ok).toBe(true)
      expect(refreshes).toBe(2)
    } finally {
      release(); session.dispose(); disposeCachedTokenSource(source); resetTokenSourceRegistry()
      for (const source of previous) registerTokenSource(source)
    }
  })

  test('manual model refresh failures remain visible and can be retried without waiting for the automatic cadence', async () => {
    const previous = listTokenSources()
    let fails = true, refreshes = 0
    const source: import('./token-source').TokenSource = {
      id: 'manual-failure', kind: 'test', agent: 'claude', display: 'Test', enabled: true,
      models: [], defaultModel: '', modelCatalogState: { status: 'failed', updatedAt: 1, error: 'previous failure' },
      async refreshModels() {
        refreshes++
        if (fails) throw new Error('HTTP 503 directory unavailable')
        source.models = [{ model: 'recovered', display: 'Recovered', efforts: ['high'], defaultEffort: 'high' }]
        source.modelCatalogState = { status: 'ready', updatedAt: 2 }
      },
      spawnEnv: env => env, resolveSpawnModel: model => model,
      readUsage: async () => ({ state: 'not_applicable', windows: [] }),
    }
    registerTokenSource(source)
    const session = new Session('manual-failure', 'chat_id')
    try {
      session.modelPanels.set('panel', { models: [], messageId: 'om_manual' })
      const first = await session.onProviderSelect(source.id, 'panel', true)
      const failed = await first.completion!
      expect(failed.ok).toBe(false)
      expect(failed.message).toContain('HTTP 503 directory unavailable')
      expect(failed.canPresent?.()).toBe(true)
      fails = false
      const second = await session.onProviderSelect(source.id, 'panel', true)
      expect((await second.completion!).ok).toBe(true)
      expect(refreshes).toBe(2)
    } finally {
      session.dispose(); resetTokenSourceRegistry()
      for (const entry of previous) registerTokenSource(entry)
    }
  })

  test.each(['stop', 'dispose', 'shutdown', 'panel', 'source', 'account'] as const)('manual directory receipts cannot overwrite a later %s transition', async transition => {
    const { modelActionCompletion } = await import('./session-util')
    const previous = listTokenSources()
    const source: import('./token-source').TokenSource = {
      id: 'manual-late', kind: 'codex-subscription', agent: 'codex', display: 'Codex', enabled: true,
      models: [{ model: 'late', display: 'Late', efforts: ['high'], defaultEffort: 'high' }], defaultModel: 'late',
      modelCatalogState: { status: 'ready', updatedAt: 1 }, refreshModels: async () => {},
      spawnEnv: env => env, resolveSpawnModel: model => model,
      readUsage: async () => ({ state: 'not_applicable', windows: [] }),
    }
    registerTokenSource(source)
    const session = new Session('manual-late', 'chat_id')
    const account = spyOn(session, 'tokenSourceAccountId').mockReturnValue('original')
    try {
      session.modelPanels.set('panel', { models: [], messageId: 'om_manual' })
      const pending = await session.onProviderSelect(source.id, 'panel', true)
      // The backend can finish while presentation of the pending card is still awaiting I/O.
      const final = await pending.completion!
      expect(final.ok).toBe(true)
      expect(final.canPresent?.()).toBe(true)
      if (transition === 'stop') await session.stop('test', { announce: false })
      else if (transition === 'dispose') session.dispose()
      else if (transition === 'shutdown') session.closeModelSettingsChanges()
      else if (transition === 'panel') session.modelPanels.set('panel', { models: [] })
      else if (transition === 'source') registerTokenSource({ ...source, spawnRevision: 'changed' })
      else account.mockReturnValue('changed')
      expect(final.canPresent?.()).toBe(false)
      let presented = false
      await modelActionCompletion(Promise.resolve(final), async () => { presented = true })
      expect(presented).toBe(false)
      if (transition === 'stop') {
        const retry = await session.onProviderSelect(source.id, 'panel', true)
        expect((await retry.completion!).canPresent?.()).toBe(true)
      }
    } finally {
      account.mockRestore(); session.dispose(); resetTokenSourceRegistry()
      for (const entry of previous) registerTokenSource(entry)
    }
  })

  test('a refresh invalidated by a stop while it runs still ends its pending card', async () => {
    const { modelActionCompletion } = await import('./session-util')
    const previous = listTokenSources()
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    const source: import('./token-source').TokenSource = {
      id: 'manual-stopped', kind: 'test', agent: 'claude', display: 'Test', enabled: true,
      models: [{ model: 'kept', display: 'Kept', efforts: ['high'], defaultEffort: 'high' }], defaultModel: 'kept',
      modelCatalogState: { status: 'ready', updatedAt: 1 }, refreshModels: async () => { await barrier },
      spawnEnv: env => env, resolveSpawnModel: model => model,
      readUsage: async () => ({ state: 'not_applicable', windows: [] }),
    }
    registerTokenSource(source)
    const session = new Session('manual-stopped', 'chat_id')
    try {
      session.modelPanels.set('panel', { models: [], messageId: 'om_manual' })
      const pending = await session.onProviderSelect(source.id, 'panel', true)
      expect(JSON.stringify(pending.card)).toContain('模型目录刷新中')
      await session.stop('test', { announce: false })
      release()
      // 刷新结果作废、不写模型列表，但「刷新中」卡要以终态结束，不能一直转圈。
      const final = await pending.completion!
      expect(final.ok).toBe(false)
      expect(JSON.stringify(final.card)).toContain('模型目录刷新已作废')
      expect(JSON.stringify(final.card)).not.toContain('kept')
      let presented: unknown = null
      await modelActionCompletion(Promise.resolve(final), async result => { presented = result })
      expect(presented).toBe(final)
      // 面板已被之后的操作接手时仍不覆盖它。
      session.modelPanels.set('panel', { models: [] })
      expect(final.canPresent?.()).toBe(false)
    } finally {
      release(); session.dispose(); resetTokenSourceRegistry()
      for (const entry of previous) registerTokenSource(entry)
    }
  })

  test.each(['stop', 'kill', 'clear', 'md', 'provider select', 'model select'] as const)(
    'a pending custom-model prompt is abandoned by %s, so a later ordinary message is not taken as a model name',
    async trigger => {
      const session = new Session('custom-prompt-abandon', 'chat_id') as any
      session.modelCustomPrompt = { sourceId: 'glm', panelId: 'panel_prompt', cardMessageId: 'om_prompt' }
      try {
        if (trigger === 'provider select') await session.onProviderSelect('glm', 'panel_other')
        else if (trigger === 'model select') await session.onModelSelect('glm-5.2', 'panel_other', 'ou_user')
        else expect(await session.runCommand(trigger, 'ou_user')).toBe(true)
        expect(session.modelCustomPrompt).toBeNull()
        // 提示卡改成已取消，不再让人以为还在等模型名。
        expect(updatedCards.some(([id, card]) => id === 'om_prompt' && JSON.stringify(card).includes('已取消补录'))).toBe(true)
        expect(await session.consumeModelCustomMessage('好的', 'ou_user')).toBe(false)
      } finally {
        session.dispose()
      }
    },
  )

  test('large model catalogs page through a snapshot and reject stale or cross-page choices', async () => {
    const previous = listTokenSources()
    const source = {
      id: 'openrouter', kind: 'openrouter', agent: 'claude' as const, display: 'OpenRouter', enabled: true,
      models: Array.from({ length: 45 }, (_, i) => ({ model: `vendor/model-${i}`, display: `Model ${i}`,
        efforts: ['high' as const], defaultEffort: 'high' as const })),
      defaultModel: '', modelCatalogState: { status: 'ready' as const, updatedAt: Date.now() },
      refreshModels: async () => {}, spawnEnv: (env: Record<string, string | undefined>) => env,
      resolveSpawnModel: (model: string) => model,
      readUsage: async () => ({ state: 'not_applicable' as const, windows: [] }),
    }
    registerTokenSource(source)
    try {
      const session = new Session('probe', 'chat_id') as any
      session.modelPanels.set('openrouter-page', { models: [] })
      const first = await session.onProviderSelect('openrouter', 'openrouter-page')
      expect(first.ok).toBe(true)
      expect(session.modelPanels.get('openrouter-page').models).toHaveLength(20)
      expect(JSON.stringify(first.card)).toContain('第 1 / 3 页')
      expect(JSON.stringify(first.card)).not.toContain('vendor/model-20')
      // 刷新后仍按本面板快照翻页，避免数组下标指到另一模型。
      source.models = []
      const last = await session.onModelPage('openrouter-page', 'openrouter', 2)
      expect(last.ok).toBe(true)
      expect(session.modelPanels.get('openrouter-page').models).toHaveLength(5)
      expect(JSON.stringify(last.card)).toContain('vendor/model-44')
      expect(JSON.stringify(last.card)).not.toContain('vendor/model-0')
      expect((await session.onModelSelect('vendor/model-0', 'openrouter-page', '', { provider: 'claude' })).ok).toBe(false)
      // 单档位会直接应用，因此也必须检查刷新后的真实目录，不能应用旧快照。
      expect((await session.onModelSelect('vendor/model-44', 'openrouter-page', '', { provider: 'claude' })).ok).toBe(false)
      expect((await session.onModelEffortSelect('vendor/model-44', 'high', 'openrouter-page', '', 'claude')).ok).toBe(false)
      for (const page of [-1, 3, 0.5, NaN]) expect((await session.onModelPage('openrouter-page', 'openrouter', page)).ok).toBe(false)
      expect((await session.onModelPage('openrouter-page', 'glm', 0)).ok).toBe(false)
      expect((await session.onModelPage('stale', 'openrouter', 0)).ok).toBe(false)
      expect((await session.onProviderSelect('openrouter', 'stale')).ok).toBe(false)
    } finally {
      resetTokenSourceRegistry()
      for (const item of previous) registerTokenSource(item)
    }
  })

  test('md explains persistent mode next to the level and starts Codex with it', async () => {
    const previous = listTokenSources()
    const source = {
      id: 'persistent-source', kind: 'test', agent: 'codex' as const, display: 'Codex', enabled: true,
      models: [{ model: 'gpt-6.3-astra', display: 'GPT-6.3 Astra', efforts: ['xhigh' as const, 'ultra' as const, 'persistent' as const],
        defaultEffort: 'xhigh' as const }],
      defaultModel: 'gpt-6.3-astra', modelCatalogState: { status: 'ready' as const, updatedAt: Date.now() },
      refreshModels: async () => {}, spawnEnv: (env: Record<string, string | undefined>) => env,
      resolveSpawnModel: (model: string) => model,
      readUsage: async () => ({ state: 'not_applicable' as const, windows: [] }),
    }
    registerTokenSource(source)
    const session = new Session('persistent-panel', 'chat_id') as any
    try {
      session.modelPanels.set('persistent-panel', { models: [] })
      expect((await session.onProviderSelect(source.id, 'persistent-panel')).ok).toBe(true)
      const levels = await session.onModelSelect('gpt-6.3-astra', 'persistent-panel', '', { provider: 'codex' })
      expect(JSON.stringify(levels.card).match(/持续模式/g)).toHaveLength(1)
      expect(JSON.stringify(levels.card)).toContain('要停发 stop')
      expect((await session.onModelEffortSelect('gpt-6.3-astra', 'persistent', 'persistent-panel', '', 'codex')).ok).toBe(true)
      expect(session.selectedEffort).toBe('persistent')
      expect(session.effortForSpawn()).toBe('persistent')
    } finally {
      session.dispose()
      resetTokenSourceRegistry()
      for (const item of previous) registerTokenSource(item)
    }
  })

  test('Claude source default efforts are authoritative and missing defaults are not replaced by max', () => {
    const previous = listTokenSources()
    registerTokenSource({ id: 'openrouter', kind: 'openrouter', agent: 'claude', display: 'OpenRouter', enabled: true,
      models: [{ model: 'vendor/known', display: 'Known', efforts: ['medium'], defaultEffort: 'medium' },
        { model: 'vendor/missing', display: 'Missing', efforts: ['high'], defaultEffort: null }],
      defaultModel: 'vendor/known', refreshModels: async () => {}, spawnEnv: env => env, resolveSpawnModel: model => model,
      readUsage: async () => ({ state: 'not_applicable', windows: [] }),
    })
    try {
      const session = new Session('probe', 'chat_id') as any
      session.selectedProvider = 'claude'
      session.selectedTokenSourceId = 'openrouter'
      session.selectedModel = 'vendor/known'
      session.selectedEffort = null
      expect(session.claudeEffortForSpawn()).toBe('medium')
      expect(session.currentEffortLabel()).toBe('medium')
      session.selectedModel = 'vendor/missing'
      expect(session.currentEffortLabel()).toBeNull()
      expect(session.withModel('ready')).toContain('claude · vendor/missing/MISS')
      expect(() => session.claudeEffortForSpawn()).toThrow('MISS')
    } finally {
      resetTokenSourceRegistry()
      for (const item of previous) registerTokenSource(item)
    }
  })

  test('selecting a native-default model skips effort and replaces only the idle process while preserving its resume id', async () => {
    const previous = listTokenSources()
    const source = { id: 'openrouter-env', kind: 'openrouter', agent: 'claude' as const, display: 'OpenRouter', enabled: true,
      spawnRevision: 'account', modelEnvironmentRevision: (model: string) => model === 'vendor/default' ? 'unset' : 'level',
      models: [{ model: 'vendor/level', display: 'Level', efforts: ['high' as const], defaultEffort: 'high' as const },
        { model: 'vendor/default', display: 'Default', efforts: ['default' as const], defaultEffort: 'default' as const }],
      defaultModel: '', modelCatalogState: { status: 'ready' as const, updatedAt: 1 },
      refreshModels: async () => {}, spawnEnv: (env: Record<string, string | undefined>) => env,
      resolveSpawnModel: (model: string) => model, readUsage: async () => ({ state: 'not_applicable' as const, windows: [] }),
    }
    registerTokenSource(source)
    const session = new Session('openrouter-env-switch', 'chat_id') as any
    try {
      const proc = new FakeAgentProc('claude', 'preserved-session', source.id)
      session.proc = proc
      session.procSourceRevisions.set(proc, tokenSourceProcessRevision(source, 'vendor/level'))
      session.selectedProvider = 'claude'; session.selectedTokenSourceId = source.id
      session.selectedModel = 'vendor/level'; session.selectedEffort = 'high'
      session.modelPanels.set('mode-panel', { models: [{ provider: 'claude', sourceId: source.id, model: 'vendor/default',
        displayName: 'Default', efforts: [{ effort: 'default' }] }] })
      const result = await session.onModelSelect('vendor/default', 'mode-panel', '', { provider: 'claude' })
      expect(result.ok).toBe(true)
      expect(JSON.stringify(result.card)).not.toContain('选择 effort')
      expect(session.selectedModel).toBe('vendor/default')
      expect(session.selectedTokenSourceId).toBe(source.id)
      expect(session.modelPanels.has('mode-panel')).toBe(false)
      expect(proc.setModelSettingsCalls).toEqual([])
      expect(proc.killCalls).toBe(1)
      expect(session.selectedEffort).toBe('default')
      expect(boundResumes).toContainEqual([session.sessionName, 'preserved-session', 'claude'])
    } finally {
      session.dispose()
      resetTokenSourceRegistry()
      for (const entry of previous) registerTokenSource(entry)
    }
  })

  test('selecting a newly registered DSH GLM model loads its new configuration and retains native history', async () => {
    const previous = listTokenSources()
    let catalogRevision = 'before-registration'
    const source = { id: 'dsh-glm-new-model', kind: 'dsh-glm', agent: 'dsh' as const, display: 'GLM Coding Plan', enabled: true,
      spawnRevision: 'account', modelEnvironmentRevision: () => catalogRevision,
      models: ['glm-5.3', 'glm-manual'].map(model => ({ model, display: model, efforts: ['high' as const], defaultEffort: 'high' as const })),
      defaultModel: 'glm-5.3', modelCatalogState: { status: 'ready' as const, updatedAt: 1 },
      refreshModels: async () => {}, spawnEnv: (env: Record<string, string | undefined>) => env,
      resolveSpawnModel: (model: string) => model, readUsage: async () => ({ state: 'not_applicable' as const, windows: [] }),
    }
    registerTokenSource(source)
    const session = new Session('dsh-glm-new-model', 'chat_id') as any
    try {
      const proc = new FakeAgentProc('dsh', 'preserved-dsh-session', source.id)
      session.proc = proc
      session.procSourceRevisions.set(proc, tokenSourceProcessRevision(source, 'glm-5.3'))
      session.selectedProvider = 'dsh'; session.selectedTokenSourceId = source.id
      session.selectedModel = 'glm-5.3'; session.selectedEffort = 'high'
      catalogRevision = 'after-registration'
      session.modelPanels.set('custom-model-panel', { models: [{ provider: 'dsh', sourceId: source.id, model: 'glm-manual',
        displayName: 'Manual', efforts: [{ effort: 'high' }] }] })
      const result = await session.onModelEffortSelect('glm-manual', 'high', 'custom-model-panel', '', 'dsh')
      expect(result.ok).toBe(true)
      expect(proc.setModelSettingsCalls).toEqual([])
      expect(proc.killCalls).toBe(1)
      expect(session.selectedModel).toBe('glm-manual')
      expect(boundResumes).toContainEqual([session.sessionName, 'preserved-dsh-session', 'dsh'])
    } finally {
      session.dispose()
      resetTokenSourceRegistry()
      for (const entry of previous) registerTokenSource(entry)
    }
  })

  test('the same Packy model can change default effort mode only by replacing its idle process', async () => {
    const previous = listTokenSources()
    const source = { id: 'packy-effort-test', kind: 'packy', agent: 'claude' as const, display: 'Packy', enabled: true,
      models: [{ model: 'mimo-v2.5-pro', display: 'MiMo', efforts: ['default' as const, 'high' as const], defaultEffort: 'default' as const }],
      defaultModel: 'mimo-v2.5-pro', modelCatalogState: { status: 'ready' as const, updatedAt: 1 },
      refreshModels: async () => {}, spawnEnv: (env: Record<string, string | undefined>) => env,
      resolveSpawnModel: (model: string) => model, readUsage: async () => ({ state: 'not_applicable' as const, windows: [] }),
    }
    registerTokenSource(source)
    const session = new Session('packy-effort-mode', 'chat_id') as any
    try {
      const proc = new FakeAgentProc('claude', 'packy-effort-session', source.id)
      session.proc = proc
      session.selectedProvider = 'claude'; session.selectedTokenSourceId = source.id
      session.selectedModel = 'mimo-v2.5-pro'; session.selectedEffort = 'default'
      proc.lastEffort = 'default'
      session.modelPanels.set('packy-effort-panel', { models: [{ provider: 'claude', sourceId: source.id,
        model: 'mimo-v2.5-pro', displayName: 'MiMo', efforts: [{ effort: 'default' }, { effort: 'high' }] }] })
      const result = await session.onModelEffortSelect('mimo-v2.5-pro', 'high', 'packy-effort-panel', '', 'claude')
      expect(result.ok).toBe(true)
      expect(proc.setModelSettingsCalls).toEqual([])
      expect(proc.killCalls).toBe(1)
      expect(session.selectedEffort).toBe('high')
      expect(boundResumes).toContainEqual([session.sessionName, 'packy-effort-session', 'claude'])
    } finally {
      session.dispose()
      resetTokenSourceRegistry()
      for (const entry of previous) registerTokenSource(entry)
    }
  })

  test('DSH model panel accepts off effort and updates the same native process', async () => {
    const previous = listTokenSources()
    registerTokenSource({ id: 'deepseek-harness', kind: 'deepseek-harness', agent: 'dsh', display: 'DeepSeek Harness', enabled: true,
      models: [{ model: 'deepseek-v4-flash', display: 'Flash', efforts: ['off', 'high'], defaultEffort: 'high' }],
      defaultModel: 'deepseek-v4-flash', modelCatalogState: { status: 'ready', updatedAt: Date.now() },
      refreshModels: async () => {}, spawnEnv: env => env, resolveSpawnModel: model => model,
      readUsage: async () => ({ state: 'not_applicable', windows: [] }),
    })
    try {
      const session = new Session('probe', 'chat_id') as any
      const proc = new FakeAgentProc('dsh', 'dsh-session', 'deepseek-harness')
      session.proc = proc
      session.selectedProvider = 'dsh'
      session.selectedTokenSourceId = 'deepseek-harness'
      session.selectedModel = 'deepseek-v4-flash'
      session.selectedEffort = 'high'
      session.modelPanels.set('panel-dsh', { models: [{ provider: 'dsh', sourceId: 'deepseek-harness', model: 'deepseek-v4-flash',
        displayName: 'Flash', efforts: [{ effort: 'off', isDefault: false }, { effort: 'high', isDefault: true }] }] })
      const result = await session.onModelEffortSelect('deepseek-v4-flash', 'off', 'panel-dsh', 'ou_user', 'dsh')
      expect(result.ok).toBe(true)
      expect(proc.setModelSettingsCalls).toEqual([['deepseek-v4-flash', 'off']])
      expect(proc.killCalls).toBe(0)
      expect(session.selectedProvider).toBe('dsh')
      expect(session.selectedEffort).toBe('off')
      expect(JSON.stringify(result.card)).toContain('DeepSeek Harness')
    } finally {
      resetTokenSourceRegistry()
      for (const source of previous) registerTokenSource(source)
    }
  })

  test('DSH effort display shows MISS for a model outside the catalog while the spawn path still refuses it', () => {
    const previous = listTokenSources()
    registerTokenSource({ id: 'deepseek-harness', kind: 'deepseek-harness', agent: 'dsh', display: 'DeepSeek Harness', enabled: true,
      models: [{ model: 'deepseek-v4-flash', display: 'Flash', efforts: ['off', 'high'], defaultEffort: 'high' }],
      defaultModel: 'deepseek-v4-flash', modelCatalogState: { status: 'ready', updatedAt: Date.now() },
      refreshModels: async () => {}, spawnEnv: env => env, resolveSpawnModel: model => model,
      readUsage: async () => ({ state: 'not_applicable', windows: [] }),
    })
    const session = new Session('dsh-effort-display', 'chat_id') as any
    try {
      session.selectedProvider = 'dsh'
      session.selectedTokenSourceId = 'deepseek-harness'
      session.selectedModel = 'deepseek-v4-flash'
      session.selectedEffort = null
      expect(session.currentEffortLabel()).toBe('high')
      session.selectedModel = 'removed-model'
      expect(session.currentEffortLabel()).toBeNull()
      expect(session.withModel('status')).toContain('removed-model/MISS')
      expect(() => session.dshEffortForSpawn()).toThrow('DSH model reasoning effort is unavailable')
      session.selectedEffort = 'off'
      expect(session.currentEffortLabel()).toBe('off')
    } finally {
      session.dispose()
      resetTokenSourceRegistry()
      for (const source of previous) registerTokenSource(source)
    }
  })

  test('DSH cannot replace a busy Claude process', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session', 'glm')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'glm'
    session.currentTurn = { ...turnState(), provider: 'claude' }
    session.modelPanels.set('panel-dsh', { models: [{ provider: 'dsh', sourceId: 'deepseek-harness', model: 'deepseek-v4-flash',
      displayName: 'Flash', efforts: [{ effort: 'off', isDefault: true }] }] })
    const result = await session.onModelEffortSelect('deepseek-v4-flash', 'off', 'panel-dsh', 'ou_user', 'dsh')
    expect(result.ok).toBe(false)
    expect(proc.killCalls).toBe(0)
    expect(session.selectedProvider).toBe('claude')
  })

  test('rejects cross-provider model switch while a turn is active', async () => {
    const session = new Session('probe', 'chat_id') as any
    session.proc = new FakeAgentProc('codex', 'codex-thread-1')
    session.selectedProvider = 'codex'
    session.currentTurn = turnState()
    session.modelPanels.set('panel-glm', { models: [{
      provider: 'claude', sourceId: 'glm', model: 'GLM-5.2', displayName: 'GLM-5.2',
      efforts: [{ effort: 'max', isDefault: true }],
    }] })

    const result = await session.onModelEffortSelect('GLM-5.2', 'max', 'panel-glm', 'ou_user', 'claude')

    expect(result.ok).toBe(false)
    expect(result.message).toContain('正在执行或排队')
    expect(boundResumes).toEqual([])
    expect(session.selectedProvider).toBe('codex')
  })

  test('keeps idle Claude process, hot-swaps model via setModelSettings (no respawn)', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1', 'glm')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'glm'
    session.selectedModel = 'GLM-4.7'
    session.selectedEffort = 'max'
    session.modelPanels.set('panel-glm', { models: [{
      provider: 'claude', sourceId: 'glm', model: 'GLM-5.2', displayName: 'GLM-5.2',
      efforts: [{ effort: 'max', isDefault: true }],
    }] })

    const result = await session.onModelEffortSelect('GLM-5.2', 'max', 'panel-glm', 'ou_user', 'claude')

    expect(result.ok).toBe(true)
    expect(session.selectedModel).toBe('GLM-5.2')
    expect(session.selectedTokenSourceId).toBe('glm')
    // 不重启 agent(保持之前体验):热切换 setModelSettings,不 kill、proc 还在
    expect(proc.killCalls).toBe(0)
    expect(session.proc).toBe(proc)
    expect(proc.setModelSettingsCalls).toEqual([['GLM-5.2[1m]', 'max']])  // 未观测默认 [1m](客户端记账 1M)
    expect(result.card ? JSON.stringify(result.card) : '').toContain('下一轮')
  })

  test('GLM→DeepSeek (same provider, different token source) respawns to swap base_url/env', async () => {
    // 跨 token source 切换(GLM↔DeepSeek↔Claude 订阅,同 provider='claude')env(base_url/凭据)不同,
    // 必须杀进程重启换 env —— setModelSettings 只改 model 不重注入 env,留着旧进程会拿
    // deepseek 模型名打到 GLM 端点(base URL 错)。故 onModelEffortSelect 跳过热切换,
    // applyModelSelection→stopIdleMismatchedProcess 据 proc.tokenSourceId 判 mismatch 并杀。
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1', 'glm')   // 进程是 GLM spawn 的
    session.proc = proc
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'glm'
    session.selectedModel = 'GLM-5.2'
    session.selectedEffort = 'max'
    session.modelPanels.set('panel-ds', { models: [{
      provider: 'claude', sourceId: 'deepseek', model: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro',
      efforts: [{ effort: 'high', isDefault: true }],
    }] })

    const result = await session.onModelEffortSelect('deepseek-v4-pro', 'high', 'panel-ds', 'ou_user', 'claude')

    expect(result.ok).toBe(true)
    expect(session.selectedTokenSourceId).toBe('deepseek')
    // 跨 source → 不热切换(避免给将死的进程做无意义 RPC),直接杀进程重启换 env:
    expect(proc.setModelSettingsCalls).toEqual([])
    expect(proc.killCalls).toBe(1)
    expect(session.proc).not.toBe(proc)   // 旧进程已杀;下轮 start 用 deepseek 的 base_url 重 spawn
  })

  test('model switching waits through Claude SDK cleanup before committing the new selection', async () => {
    const session = new Session('model-sdk-cleanup', 'chat_id') as any
    const previous = { provider: 'claude' as const, tokenSourceId: 'glm', model: 'GLM-5.2', effort: 'max' }
    Object.assign(session, { selectedProvider: previous.provider, selectedTokenSourceId: previous.tokenSourceId,
      selectedModel: previous.model, selectedEffort: previous.effort })
    const proc = new ClaudeAgentProcess({ workDir: session.workDir, effort: 'max', tokenSourceId: 'glm' }) as any
    proc.sessionId = 'claude-before-switch'
    proc.started = true
    let signalClose!: () => void
    const closing = new Promise<void>(resolve => { signalClose = resolve })
    proc.query = {
      close: signalClose,
      async *[Symbol.asyncIterator]() {
        await closing
        // SDK cleanup can spend about 2 s waiting for stdin EOF to finish.
        await new Promise(resolve => setTimeout(resolve, 1200))
      },
    }
    const readLoop = proc.readLoop(proc.query)
    session.proc = proc
    session.wireProc(proc)
    session.modelPanels.set('switch', { models: [{ provider: 'claude', sourceId: 'deepseek',
      model: 'deepseek-v4-pro', displayName: 'DeepSeek', efforts: [{ effort: 'high' }] }] })
    const save = spyOn(feishu, 'bindSessionModelChecked')
    try {
      const switching = session.onModelEffortSelect('deepseek-v4-pro', 'high', 'switch', '', 'claude')
      await closing
      const duringClose = session.conversationRouting()
      const writesDuringClose = save.mock.calls.length
      const result = await switching

      expect(duringClose).toMatchObject(previous)
      expect(writesDuringClose).toBe(0)
      expect(result.ok).toBe(true)
      expect(proc.isAlive()).toBe(false)
      expect(session.proc).toBeNull()
      expect(save).toHaveBeenCalledWith(session.sessionName, 'claude', 'deepseek-v4-pro', 'high', 'deepseek')
      expect(resumeRefs.get(`${session.sessionName}:claude`)?.sessionId).toBe('claude-before-switch')
    } finally {
      await readLoop
      save.mockRestore()
      session.dispose()
    }
  })

  test.each([
    { provider: 'codex' as const, sourceId: 'codex-sub', model: 'gpt-6-astra', effort: 'max' as const },
    { provider: 'claude' as const, sourceId: 'deepseek', model: 'deepseek-v4-pro', effort: 'high' as const },
  ])('failed switch to $sourceId keeps the old selection and retries without duplicate error messages', async target => {
    const source = getTokenSource(target.sourceId)!
    const sourceBefore = { enabled: source.enabled, models: source.models, modelCatalogState: source.modelCatalogState }
    source.enabled = true
    source.models = [{ model: target.model, display: target.model, efforts: [target.effort], defaultEffort: target.effort }]
    source.modelCatalogState = { status: 'ready', updatedAt: 1 }
    const session = new Session(`model-failed-${target.sourceId}`, 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-before-switch', 'glm')
    session.proc = proc
    session.selectedProvider = 'claude'; session.selectedTokenSourceId = 'glm'
    session.selectedModel = 'GLM-5.2'; session.selectedEffort = 'max'
    session.modelPanels.set('switch', { models: [{ ...target, displayName: target.model,
      efforts: [{ effort: target.effort }] }] })
    const save = spyOn(feishu, 'bindSessionModelChecked')
    let attempts = 0
    proc.kill = async () => { attempts++; throw new Error('SDK close timeout') }
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await session.onModelEffortSelect(target.model, target.effort, 'switch', '', target.provider)
        expect(result).toMatchObject({ ok: false, message: '模型切换失败: SDK close timeout' })
        expect(session.conversationRouting()).toMatchObject({ provider: 'claude', tokenSourceId: 'glm',
          model: 'GLM-5.2', effort: 'max' })
        expect(session.proc).toBe(proc)
        expect(session.blockedProc).toBe(proc)
        expect(session.modelPanels.has('switch')).toBe(true)
      }
      expect(attempts).toBe(2)
      expect(save).not.toHaveBeenCalled()
      expect(sentTexts).toEqual([]) // The card-action dispatcher owns the visible failure receipt.

      proc.kill = FakeAgentProc.prototype.kill.bind(proc)
      const retry = await session.onModelEffortSelect(target.model, target.effort, 'switch', '', target.provider)
      expect(retry.ok).toBe(true)
      expect(session.proc).toBeNull()
      expect(save).toHaveBeenCalledTimes(1)
    } finally {
      Object.assign(source, sourceBefore)
      save.mockRestore()
      session.dispose()
    }
  })

  test('reselecting a previously saved target still stops the mismatched process', async () => {
    const session = new Session('model-stale-selection', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-before-switch', 'glm')
    session.proc = proc
    session.selectedProvider = 'claude'; session.selectedTokenSourceId = 'deepseek'
    session.selectedModel = 'deepseek-v4-pro'; session.selectedEffort = 'high'
    session.modelPanels.set('switch', { models: [{ provider: 'claude', sourceId: 'deepseek',
      model: 'deepseek-v4-pro', displayName: 'DeepSeek', efforts: [{ effort: 'high' }] }] })
    try {
      const result = await session.onModelEffortSelect('deepseek-v4-pro', 'high', 'switch', '', 'claude')
      expect(result.ok).toBe(true)
      expect(result.message).not.toContain('当前已是')
      expect(proc.killCalls).toBe(1)
      expect(proc.setModelSettingsCalls).toEqual([])
      expect(session.proc).toBeNull()
    } finally { session.dispose() }
  })

  test('reselecting the old model after an unconfirmed stop cannot report an unchanged healthy process', async () => {
    const session = new Session('model-blocked-selection', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-stopping', 'glm')
    session.proc = proc
    session.blockedProc = proc
    session.blockedProcReason = 'SDK close timeout'
    session.selectedProvider = 'claude'; session.selectedTokenSourceId = 'glm'
    session.selectedModel = 'GLM-5.2'; session.selectedEffort = 'max'
    session.modelPanels.set('switch', { models: [{ provider: 'claude', sourceId: 'glm',
      model: 'GLM-5.2', displayName: 'GLM', efforts: [{ effort: 'max' }] }] })
    proc.kill = async () => { throw new Error('SDK close timeout') }
    try {
      const result = await session.onModelEffortSelect('GLM-5.2', 'max', 'switch', '', 'claude')
      expect(result).toMatchObject({ ok: false, message: '模型切换失败: SDK close timeout' })
      expect(proc.setModelSettingsCalls).toEqual([])
    } finally { session.dispose() }
  })

  test('model selection write failure remains visible and does not change in-memory routing', async () => {
    const session = new Session('model-write-failure', 'chat_id') as any
    session.selectedProvider = 'claude'; session.selectedTokenSourceId = 'glm'
    session.selectedModel = 'GLM-5.2'; session.selectedEffort = 'max'
    session.modelPanels.set('switch', { models: [{ provider: 'claude', sourceId: 'deepseek',
      model: 'deepseek-v4-pro', displayName: 'DeepSeek', efforts: [{ effort: 'high' }] }] })
    const save = spyOn(feishu, 'bindSessionModelChecked').mockImplementation(() => { throw new Error('model map fsync failed') })
    try {
      const result = await session.onModelEffortSelect('deepseek-v4-pro', 'high', 'switch', '', 'claude')
      expect(result).toMatchObject({ ok: false, message: '模型切换失败: model map fsync failed' })
      expect(session.conversationRouting()).toMatchObject({ provider: 'claude', tokenSourceId: 'glm',
        model: 'GLM-5.2', effort: 'max' })
      expect(session.modelPanels.has('switch')).toBe(true)
    } finally {
      save.mockRestore()
      session.dispose()
    }
  })

  test.each([false, true])('provider switch preserves pending conversation state on write failure (restore failure: %s)', async restoreFails => {
    const session = new Session('model-pending-write-failure', 'chat_id') as any
    session.selectedProvider = 'claude'; session.selectedTokenSourceId = 'glm'
    session.selectedModel = 'GLM-5.2'; session.selectedEffort = 'max'
    const pending = { launch: { kind: 'fork' as const, source: {
      provider: 'claude' as const, sessionId: 'fork-source', cwd: session.workDir,
    } }, previousSessionId: 'previous-session' }
    session.pendingConversationMaterialization = pending
    pendingConversationLaunchBySession.set(session.sessionName, pending)
    branchBaseBySession.set(session.sessionName, { kind: 'fresh' })
    const save = spyOn(feishu, 'bindSessionModelChecked').mockImplementation(() => {
      if (restoreFails) setTurnAnchorWriteError(new Error('turn state restore failed'))
      throw new Error('model map fsync failed')
    })
    try {
      const switching = session.applyModelSelection('codex', 'gpt-6-astra', 'max', 'codex-sub')
      await expect(switching).rejects.toThrow(restoreFails
        ? 'model selection write failed: model map fsync failed; conversation state restore failed: turn state restore failed'
        : 'model map fsync failed')
      expect(session.selectedProvider).toBe('claude')
      expect(session.pendingConversationMaterialization).toBe(pending)
      if (!restoreFails) {
        expect(pendingConversationLaunchBySession.get(session.sessionName)).toEqual(pending)
        expect(branchBaseBySession.get(session.sessionName)).toEqual({ kind: 'fresh' })
      }
    } finally {
      setTurnAnchorWriteError(null)
      save.mockRestore()
      session.dispose()
    }
  })

  test('a confirmed process exit does not hide an SDK close error or commit the target model', async () => {
    const session = new Session('model-close-error', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-before-switch', 'glm')
    session.proc = proc
    session.selectedProvider = 'claude'; session.selectedTokenSourceId = 'glm'
    session.selectedModel = 'GLM-5.2'; session.selectedEffort = 'max'
    proc.kill = async () => { proc.alive = false; throw new Error('SDK close failed') }
    try {
      await expect(session.applyModelSelection('claude', 'deepseek-v4-pro', 'high', 'deepseek'))
        .rejects.toThrow('SDK close failed')
      expect(session.proc).toBeNull()
      expect(session.selectedTokenSourceId).toBe('glm')
      expect(session.selectedModel).toBe('GLM-5.2')
    } finally { session.dispose() }
  })

  test('reselecting the active GLM model and max effort is idempotent', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1', 'glm')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'glm'
    session.selectedModel = 'GLM-5.2'
    session.selectedEffort = 'max'
    session.modelPanels.set('panel-glm', { models: [{
      provider: 'claude', sourceId: 'glm', model: 'GLM-5.2', displayName: 'GLM-5.2',
      efforts: [{ effort: 'max', isDefault: true, selected: true }],
    }] })

    const result = await session.onModelEffortSelect('GLM-5.2', 'max', 'panel-glm', 'ou_user', 'claude')

    expect(result.ok).toBe(true)
    expect(result.message).toContain('当前已是')
    expect(proc.setModelSettingsCalls).toEqual([])
    expect(proc.killCalls).toBe(0)
    expect(session.proc).toBe(proc)
  })

  test('selecting a model opens the third-level effort card without applying settings', async () => {
    const session = new Session('probe', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'glm'
    session.selectedModel = 'GLM-5.2'
    session.selectedEffort = 'max'
    session.modelPanels.set('panel-glm', { models: [{
      provider: 'claude', sourceId: 'glm', model: 'GLM-5.2', displayName: 'GLM-5.2',
      efforts: [{ effort: 'high' }, { effort: 'max', isDefault: true }],
    }] })

    const result = await session.onModelSelect('GLM-5.2', 'panel-glm', 'ou_user', { provider: 'claude' })

    expect(result.ok).toBe(true)
    expect(result.card ? JSON.stringify(result.card) : '').toContain('选择 effort')
    expect(session.selectedModel).toBe('GLM-5.2')
    expect(session.selectedEffort).toBe('max')
  })

  test('one real effort applies directly, while an empty effort catalog cannot change the selection', async () => {
    const session = new Session('single-effort', 'chat_id') as any
    try {
      session.selectedProvider = 'codex'; session.selectedTokenSourceId = 'codex-sub'
      session.selectedModel = 'gpt-6-astra'; session.selectedEffort = 'max'
      session.modelPanels.set('single', { models: [{ provider: 'claude', sourceId: 'glm', model: 'GLM-5.2',
        displayName: 'GLM-5.2', efforts: [{ effort: 'max' }] }] })
      const selected = await session.onModelSelect('GLM-5.2', 'single', '', { provider: 'claude' })
      expect(selected.ok).toBe(true)
      expect(session.selectedEffort).toBe('max')
      expect(JSON.stringify(selected.card)).not.toContain('选择 effort')
      session.modelPanels.set('empty', { models: [{ provider: 'claude', sourceId: 'glm', model: 'GLM-unknown',
        displayName: 'GLM-unknown', efforts: [] }] })
      const missing = await session.onModelSelect('GLM-unknown', 'empty', '', { provider: 'claude' })
      expect(missing).toMatchObject({ ok: false, message: '模型未返回 effort' })
      expect(session.selectedModel).toBe('GLM-5.2')
      expect(session.selectedEffort).toBe('max')
    } finally { session.dispose() }
  })

  test('preserves a persisted GLM-5.2 slug instead of rewriting it to a legacy profile key', () => {
    modelSelections.set('persisted-glm', {
      provider: 'claude', model: 'GLM-5.2', effort: 'max', tokenSourceId: 'glm',
    })

    const session = new Session('persisted-glm', 'chat_id') as any

    expect(session.selectedProvider).toBe('claude')
    expect(session.selectedTokenSourceId).toBe('glm')
    expect(session.selectedModel).toBe('GLM-5.2')
    expect(session.selectedEffort).toBe('max')
  })

  test('keeps an explicit unavailable source and fails closed instead of switching accounts', () => {
    modelSelections.set('missing-source', {
      provider: 'claude', model: 'model-x', effort: 'high', tokenSourceId: 'removed-account',
    })
    const session = new Session('missing-source', 'chat_id') as any

    expect(session.selectedTokenSourceId).toBe('removed-account')
    expect(() => session.spawnAgent()).toThrow('token source "removed-account" 不可用')
  })

  test('replaces an idle process when the same source id gets new spawn credentials', async () => {
    const source = getTokenSource('glm')!
    const prevEnabled = source.enabled
    const prevRevision = source.spawnRevision
    source.enabled = true
    source.spawnRevision = 'new-credentials'
    try {
      const session = new Session('probe', 'chat_id') as any
      const proc = new FakeAgentProc('claude', 'claude-session-1', 'glm')
      session.proc = proc
      session.selectedProvider = 'claude'
      session.selectedTokenSourceId = 'glm'
      session.procSourceRevisions.set(proc, 'old-credentials')

      await session.stopIdleMismatchedProcess()

      expect(proc.killCalls).toBe(1)
      expect(session.proc).toBeNull()
    } finally {
      source.enabled = prevEnabled
      source.spawnRevision = prevRevision
    }
  })

  test('idle provider switch settles Codex materialization and deferred checkpoint before kill', async () => {
    const session = new Session('idle-switch-materialize', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'fresh-thread')
    proc.launchKind = 'fresh'
    proc.conversationResumable = false
    session.selectedProvider = 'codex'
    session.proc = proc
    session.wireProc(proc)
    const checkpoint = {
      provider: 'codex' as const,
      kind: 'turn' as const,
      id: 'turn-fast',
      source: { provider: 'codex' as const, sessionId: 'fresh-thread', cwd: session.workDir },
    }
    proc.emit('result', { is_error: false, checkpoint })
    expect(session.pendingCodexTurnAnchors).toHaveLength(1)
    let releaseVerification: () => void = () => {}
    proc.materializationBarrier = new Promise<void>(resolve => { releaseVerification = resolve })
    session.selectedProvider = 'claude'

    const stopping = session.stopIdleMismatchedProcess()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(proc.killCalls).toBe(0)
    proc.conversationResumable = true
    releaseVerification()
    await stopping

    expect(proc.killCalls).toBe(1)
    expect(session.pendingCodexTurnAnchors).toHaveLength(0)
    expect(resumeRefs.get(`${session.sessionName}:codex`)?.sessionId).toBe('fresh-thread')
    expect(turnAnchorsBySession.get(session.sessionName)?.[0]?.checkpoint).toEqual(checkpoint)
  })

  test('rejects non-fixed Claude model outside the two fixed choices', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.selectedModel = 'claude:default'

    const result = await session.onModelEffortSelect('claude:deepseek', 'high', '', 'ou_user', 'claude')

    expect(result.ok).toBe(false)
    expect(result.message).toContain('不在选项中')
    expect(session.selectedModel).toBe('claude:default')
    expect(proc.killCalls).toBe(0)
  })

  test('catches synchronous Claude init failure before reporting ready', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', null)
    const statuses: string[] = []
    session.selectedProvider = 'claude'
    session.spawnAgent = () => proc
    proc.sendInitialize = () => {
      proc.emit('error', new Error('Claude auth failed'))
    }

    const ok = await session.start({
      announce: false,
      onStatus: (status: string) => statuses.push(status),
    })

    expect(ok).toBe(false)
    expect(statuses).toContain('❌ Claude 启动失败: Claude auth failed')
    expect(proc.killCalls).toBe(1)
    expect(session.proc).toBeNull()
    expect(session.status).toBe('stopped')
  })

  test('does not require Claude stream init before reporting ready', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', null)
    const statuses: string[] = []
    let initializeCalls = 0
    session.selectedProvider = 'claude'
    session.spawnAgent = () => proc
    proc.sendInitialize = () => {
      initializeCalls++
    }

    const ok = await session.start({
      announce: false,
      onStatus: (status: string) => statuses.push(status),
    })

    expect(ok).toBe(true)
    expect(initializeCalls).toBe(1)
    expect(statuses.some(s => s.includes('✅ Claude 已就绪'))).toBe(true)
    expect(proc.killCalls).toBe(0)
    expect(session.proc).toBe(proc)
    expect(session.status).toBe('idle')
  })

  test('sends cold-start Claude user text before stream init exists', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', null)
    session.selectedProvider = 'claude'
    session.spawnAgent = () => proc

    try {
      await session.startColdUserTurn('hello', 'hello', 'ou_user')

      expect(proc.sentTexts).toEqual(["hello"])
      expect(session.currentTurn).not.toBeNull()
      expect(session.status).toBe('working')
    } finally {
      session.stopFooterStatus(session.currentTurn)
      if (session.currentTurn) await cardkit.dispose(session.currentTurn.cardId)
    }
  })

  for (const provider of ['dsh', 'codex', 'claude'] as const) {
    test(`${provider} cold start never submits a message stopped by a direct call while the backend was starting`, async () => {
      const session = new Session('probe', 'chat_id') as any
      const proc = new FakeAgentProc(provider, null) as any
      let releaseInit!: () => void
      proc.initialization = new Promise<void>(resolve => { releaseInit = resolve })
      session.selectedProvider = provider
      session.spawnAgent = () => proc
      const cold = session.startColdUserTurn('删掉构建目录', '删掉构建目录', 'ou_user')
      try {
        // 防御性用例：直接调用 Session，在卡片显示 🚀 启动、后端还在初始化时 stop。生产里群里的 stop
        // 经同群队列排在这条消息送入之后，按正常打断处理，到不了这个窗口。
        await waitUntil(() => session.currentTurn !== null && session.proc === proc && session.status === 'starting')
        expect(await session.runCommand('stop', 'ou_user')).toBe(true)
        expect(session.currentTurn).toBeNull()
        proc.sessionId = `${provider}-session`
        releaseInit()
        await cold
        // 被停止的消息不能在启动完成后照样送进后端执行。
        expect(proc.sentTexts).toEqual([])
        expect(session.currentTurn).toBeNull()
        // 不再等被打断轮的 result，否则下一轮的 result 会被当成它吞掉。
        expect(session.userInterrupted).toBe(false)
        // 进程保持就绪，留给下一条消息。
        expect(session.proc).toBe(proc)
        expect(proc.isAlive()).toBe(true)
        expect(proc.killCalls).toBe(0)
        expect(session.status).toBe('idle')
      } finally {
        if (session.currentTurn) {
          session.stopFooterStatus(session.currentTurn)
          await cardkit.dispose(session.currentTurn.cardId)
        }
        await session.stop('test cleanup', { announce: false }).catch(() => {})
      }
    })
  }

  for (const provider of ['dsh', 'codex', 'claude'] as const) {
    test(`${provider} cold start stopped by a direct call before its card lands sends nothing and still starts the process`, async () => {
      const session = new Session('probe', 'chat_id') as any
      const proc = new FakeAgentProc(provider, `${provider}-session`) as any
      let spawned = 0
      session.selectedProvider = provider
      session.spawnAgent = () => { spawned++; return proc }
      let releaseCard!: () => void
      const cardGate = new Promise<void>(resolve => { releaseCard = resolve })
      const originalConvert = cardkit.convertMessageToCard
      let converting = false
      const convert = spyOn(cardkit, 'convertMessageToCard').mockImplementation(async (messageId: string) => {
        converting = true
        await cardGate
        return originalConvert(messageId)
      })
      const cold = session.startColdUserTurn('删掉构建目录', '删掉构建目录', 'ou_user')
      try {
        // 防御性用例：直接调用 Session，在卡片还没落地（openTurnCard 在途、currentTurn 为空）时 stop。
        // 生产里群里的 stop 经同群队列排在这条消息送入之后，按正常打断处理，到不了这个窗口。
        await waitUntil(() => converting)
        expect(session.currentTurn).toBeNull()
        expect(session.openingTurn).toBe(true)
        expect(await session.runCommand('stop', 'ou_user')).toBe(true)
        // stop 生效，不回「当前没有正在执行的 turn」。
        expect(JSON.stringify(sentCards)).not.toContain('当前没有正在执行的 turn')
        expect(sentTexts.join('\n')).not.toContain('当前没有正在执行的 turn')
        releaseCard()
        await cold
        // 卡片落地后以「🛑 打断」收尾，这条消息没有送进后端。
        expect(calls.some(call => JSON.stringify(call.body ?? '').includes('🛑 打断'))).toBe(true)
        expect(proc.sentTexts).toEqual([])
        expect(session.currentTurn).toBeNull()
        expect(session.userInterrupted).toBe(false)
        // 冷启动照常完成，进程保持就绪，留给下一条消息。
        expect(spawned).toBe(1)
        expect(session.proc).toBe(proc)
        expect(proc.isAlive()).toBe(true)
        expect(proc.killCalls).toBe(0)
        expect(session.status).toBe('idle')
      } finally {
        convert.mockRestore()
        releaseCard()
        if (session.currentTurn) {
          session.stopFooterStatus(session.currentTurn)
          await cardkit.dispose(session.currentTurn.cardId)
        }
        await session.stop('test cleanup', { announce: false }).catch(() => {})
      }
    })
  }

  for (const entry of ['cold start', 'idle eager open'] as const) {
    test(`${entry}: a card whose input the backend rejects ends with the failure instead of holding later messages`, async () => {
      const session = new Session('probe', 'chat_id') as any
      const proc = new FakeAgentProc('codex', 'rejected-input') as any
      session.selectedProvider = 'codex'
      session.selectedTokenSourceId = null
      if (entry === 'cold start') session.spawnAgent = () => proc
      else {
        session.proc = proc
        session.initCount = 1
        session.status = 'idle'
      }
      const send = proc.sendUserText.bind(proc)
      proc.sendUserText = () => { throw new Error('input pipe closed') }
      try {
        await session.onUserMessage('第一条', [], 'ou_user', 'om_first')
        // 卡片已落地、输入没送进后端：卡片以失败收尾，原因明确告诉用户，currentTurn 不悬空。
        expect(session.currentTurn).toBeNull()
        expect(session.pendingUserMessageCount).toBe(0)
        expect(session.status).toBe('idle')
        expect(sentRawTexts.some(text => text.includes('接收消息失败') && text.includes('input pipe closed'))).toBe(true)
        expect(calls.some(call => call.method === 'PUT' && call.path.endsWith('/elements/footer')
          && String(call.body?.element ?? '').includes('接收消息失败'))).toBe(true)
        // 下一条消息照常开卡送入，不会排在一张等不到 result 的卡后面。
        proc.sendUserText = send
        session.initCount = 1
        await session.onUserMessage('第二条', [], 'ou_user', 'om_second')
        expect(proc.sentTexts).toEqual(['第二条'])
        expect(session.pendingMidTurnMsgs).toEqual([])
        expect(session.currentTurn).not.toBeNull()
      } finally {
        if (session.currentTurn) {
          session.stopFooterStatus(session.currentTurn)
          await cardkit.dispose(session.currentTurn.cardId)
        }
        await session.stop('test cleanup', { announce: false }).catch(() => {})
      }
    })
  }

})

describe('Session starts from cached model catalogs', () => {
  for (const resume of [false, true]) {
    test(`${resume ? 'resume' : 'fresh start'} uses cached models without waiting for unrelated refresh and keeps its selection`, async () => {
      const previousSources = listTokenSources()
      resetTokenSourceRegistry()
      let releaseModels!: () => void
      const modelsGate = new Promise<void>(resolve => { releaseModels = resolve })
      const source: import('./token-source').TokenSource = {
        id: 'catalog-test', kind: 'test', agent: 'codex', display: 'Test Codex', enabled: true,
        models: [{ model: 'gpt-6-astra', display: 'Astra', efforts: ['max', 'ultra'], defaultEffort: 'max' }],
        defaultModel: 'gpt-6-astra', modelCatalogState: { status: 'ready', updatedAt: 1 },
        async refreshModels() {
          await modelsGate
          source.models = [{ model: 'gpt-6-astra', display: 'Astra', efforts: ['max', 'ultra'], defaultEffort: 'max' }]
          source.defaultModel = 'gpt-6-astra'
          source.modelCatalogState = { status: 'ready', updatedAt: Date.now() }
        },
        spawnEnv: env => env,
        resolveSpawnModel: model => model,
        readUsage: async () => ({ state: 'not_applicable', windows: [] }),
      }
      registerTokenSource(source)
      const refresh = refreshAllTokenSourceModels()
      const name = resume ? 'catalog-resume' : 'catalog-start'
      modelSelections.set(name, { provider: 'codex', model: 'gpt-6-astra', effort: 'ultra', tokenSourceId: source.id })
      const savedRef = { provider: 'codex' as const, sessionId: 'original-session', cwd: `/tmp/lodestar-projects/${name}` }
      if (resume) resumeRefs.set(`${name}:codex`, savedRef)
      const session = new Session(name, 'chat_id') as any
      const proc = new FakeAgentProc('codex', resume ? savedRef.sessionId : 'new-session', source.id)
      let spawns = 0
      session.spawnAgent = (ref?: typeof savedRef) => {
        spawns++
        expect(source.modelCatalogState?.status).toBe('ready')
        expect(session.selectedModel).toBe('gpt-6-astra')
        expect(session.selectedEffort).toBe('ultra')
        expect(ref).toEqual(resume ? savedRef : undefined)
        return proc
      }
      const opts = { announce: false, onStatus: () => {} }
      const starting = resume ? session.restart(true, opts) : session.start(opts)
      try {
        expect(await starting).toBe(true)
        expect(spawns).toBe(1)
        expect(session.proc).toBe(proc)
        if (resume) expect(session.lastSessionId).toBe(savedRef.sessionId)
      } finally {
        releaseModels()
        await refresh
        await starting
        await session.stop('test cleanup', { announce: false })
        resetTokenSourceRegistry()
        for (const item of previousSources) registerTokenSource(item)
      }
    })
  }
})

describe('Session turn close vs mid-turn rotation race', () => {
  const renderedFormula = {
    blocks: [
      { type: 'markdown' as const, text: '前文' },
      {
        type: 'image' as const,
        tex: 'x^2',
        index: 0,
        element: {
          tag: 'img', img_key: 'img_rotation_formula',
          alt: { tag: 'plain_text', content: 'x^2' },
          scale_type: 'crop_center', size: '48px 24px', preview: false,
        },
      },
      { type: 'markdown' as const, text: '后文' },
    ],
    formulaCount: 1,
    renderedImageCount: 1,
  }

  test('closeTurnCard awaits in-flight rotation so the swap-restarted footer interval is cleared (no orphan timer)', async () => {
    const session = new Session('probe', 'chat_id') as any
    session.proc = new FakeAgentProc('claude', 'claude-session-1')
    const turn = turnState('card_old')
    turn.userOpenId = '' // 跳过 closeTurnCard 末尾 urgentApp(feishu mock 无此方法)
    session.currentTurn = turn
    cardkit.recordCardCreated('card_old', 1)

    // 复现竞态:result 在 startMidTurnRotate 的 sendCard/id_convert await 窗口
    // 里抢先到达 → closeTurnCard 先跑;swap 随后才落定,切 turn.cardId 到新卡
    // 并 startWritingFooter 重启一个 footer 计时 interval。修复前这个 interval
    // 再没有路径会 stop(closeTurnCard 只跑一次;stop/kill/exit 的
    // stopFooterStatus(this.currentTurn) 拿到 null),新卡 footer 一直计时
    // (2026-06-26 turn=1 计时不止)。
    let swapRan = false
    let releaseSwap: () => void = () => {}
    turn.rotating = new Promise<void>(r => { releaseSwap = r }).then(() => {
      // swap 同步块(真实代码 startMidTurnRotate 1927/1932/1949)
      cardkit.recordCardCreated('card_new', 2)
      turn.cardId = 'card_new'
      session.startWritingFooter(turn)
      swapRan = true
    })

    try {
      const closed = session.closeTurnCard(undefined, { hasFreshResult: false })
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      releaseSwap() // rotation 的 swap 现在落定
      await closed

      expect(swapRan).toBe(true)
      // swap 重启的 interval 必须被清掉,否则新卡 footer 一直计时
      expect(turn.footerStatusHandle).toBeNull()
      // 终态 footer 写到 swap 切换后的新卡,不是旧卡
      const newCardFooter = calls.filter(c => c.method === 'PUT' && c.path === '/cards/card_new/elements/footer')
      expect(newCardFooter.length).toBeGreaterThan(0)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test('drains a pending old-card raw write before deciding which failed formula segment to migrate', async () => {
    const session = new Session('rotate-raw-failure', 'chat_id') as any
    const turn = turnState('card_rotate_raw_old')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)

    let signalOldPostStarted: () => void = () => {}
    const oldPostStarted = new Promise<void>(resolve => { signalOldPostStarted = resolve })
    let releaseOldPost: () => void = () => {}
    const oldPostGate = new Promise<void>(resolve => { releaseOldPost = resolve })
    const renderSpy = spyOn(mathRender, 'renderMathInText').mockResolvedValue(renderedFormula as any)
    let rotation: Promise<void> | null = null

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      if (path === '/cards/id_convert') {
        return new Response(JSON.stringify({ code: 0, data: { card_id: 'card_rotate_raw_new' } }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (method === 'POST' && path === '/cards/card_rotate_raw_old/elements') {
        signalOldPostStarted()
        await oldPostGate
        return new Response(JSON.stringify({ code: 300121, msg: 'old raw rejected' }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    try {
      session.appendAssistant('前文 $$x^2$$ 后文')
      session.finalizeCurrentAssistantSegment()
      await oldPostStarted

      session.startMidTurnRotate(turn)
      rotation = turn.rotating
      expect(rotation).not.toBeNull()
      releaseOldPost()
      await rotation

      const newInflight = turn.mathRenderInflight?.get('card_rotate_raw_new')
      if (newInflight?.size) await Promise.allSettled([...newInflight])
      await cardkit.flush('card_rotate_raw_new')

      const migratedAdd = calls.find(call =>
        call.method === 'POST' && call.path === '/cards/card_rotate_raw_new/elements',
      )
      expect(migratedAdd).toBeDefined()
      const migrated = JSON.parse(migratedAdd!.body.elements)[0]
      expect(migrated.tag).toBe('column_set')
      expect(JSON.stringify(migrated)).toContain('前文')
      expect(JSON.stringify(migrated)).toContain('x^2')
      expect(JSON.stringify(migrated)).toContain('后文')
      expect(turn.cardId).toBe('card_rotate_raw_new')
      expect(cardkit.isDeadElement('card_rotate_raw_new', 'assistant_0')).toBe(false)
    } finally {
      releaseOldPost()
      if (rotation) await rotation.catch(() => {})
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
      renderSpy.mockRestore()
    }
  })

  test('rechecks completed tools after the old-card add queue settles', async () => {
    const session = new Session('rotate-late-tool-add', 'chat_id') as any
    const turn = turnState('card_tool_old')
    turn.userOpenId = ''
    turn.toolByUseId.set('tool_use_1', {
      i: 0,
      name: 'Read',
      input: { file_path: '/tmp/a.txt' },
      output: 'done',
      isError: false,
    })
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1, (code, failure) => {
      session.onCardWriteFailure(turn, 'card_tool_old', code, failure)
    })

    let signalOldAddStarted: () => void = () => {}
    const oldAddStarted = new Promise<void>(resolve => { signalOldAddStarted = resolve })
    let releaseOldAdd: () => void = () => {}
    const oldAddGate = new Promise<void>(resolve => { releaseOldAdd = resolve })
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      if (path === '/cards/id_convert') {
        return new Response(JSON.stringify({ code: 0, data: { card_id: 'card_tool_new' } }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (method === 'POST' && path === '/cards/card_tool_old/elements') {
        signalOldAddStarted()
        await oldAddGate
        return new Response(JSON.stringify({ code: 300305, msg: 'component count exceeds limit' }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    const oldAdd = cardkit.addElement(turn.cardId, {
      tag: 'collapsible_panel',
      element_id: 'tool_0',
      header: { title: { tag: 'plain_text', content: 'done' } },
      elements: [{ tag: 'markdown', content: 'done' }],
    })
    await oldAddStarted
    let rotation: Promise<void> | null = null
    try {
      session.startMidTurnRotate(turn)
      rotation = turn.rotating
      await waitUntil(() => turn.cardId === 'card_tool_new')
      expect(turn.toolByUseId.has('tool_use_1')).toBe(false)

      releaseOldAdd()
      await oldAdd
      await rotation
      await cardkit.flush('card_tool_new')

      expect(turn.toolByUseId.has('tool_use_1')).toBe(true)
      expect(calls.some(call =>
        call.method === 'POST' &&
        call.path === '/cards/card_tool_new/elements' &&
        JSON.parse(call.body.elements)[0]?.element_id === 'tool_0'
      )).toBe(true)
      expect(turn.rotateCount).toBe(1)
      expect(turn.failureRotateCount).toBe(0)
    } finally {
      releaseOldAdd()
      if (rotation) await rotation.catch(() => {})
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test('the second tool rebuild pass is idempotent for unfinished regular and batch tools', async () => {
    for (const kind of ['regular', 'batch'] as const) {
      calls = []
      resetFeishuMock()
      const session = new Session(`rotate-idempotent-${kind}`, 'chat_id') as any
      const turn = turnState(`card_${kind}_old`)
      turn.userOpenId = ''
      const useId = `tool_${kind}_use`
      const input = { file_path: `/tmp/${kind}.txt` }
      turn.toolByUseId.set(useId, {
        i: 0,
        name: 'Read',
        input,
        ...(kind === 'batch' ? { batchSlot: 0 } : {}),
      })
      if (kind === 'batch') {
        turn.toolBatches.set(0, {
          kind: 'read',
          items: [{ toolUseId: useId, input, output: null, isError: false }],
        })
      }
      session.currentTurn = turn
      cardkit.recordCardCreated(turn.cardId, 1)
      const newCardId = `card_${kind}_new`
      globalThis.fetch = (async (inputArg: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(inputArg))
        const path = url.pathname.replace('/open-apis/cardkit/v1', '')
        const method = String(init?.method ?? 'GET')
        calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
        const data = path === '/cards/id_convert' ? { card_id: newCardId } : {}
        return new Response(JSON.stringify({ code: 0, data }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }) as typeof fetch

      try {
        session.startMidTurnRotate(turn)
        await turn.rotating
        await cardkit.flush(newCardId)

        const newToolAdds = calls.filter(call =>
          call.method === 'POST' &&
          call.path === `/cards/${newCardId}/elements` &&
          JSON.parse(call.body.elements)[0]?.element_id?.startsWith('tool_')
        )
        expect(newToolAdds).toHaveLength(1)
        expect(turn.toolByUseId.size).toBe(1)
        expect(turn.toolCount).toBe(1)
      } finally {
        session.stopFooterStatus(turn)
        await cardkit.dispose(turn.cardId)
      }
    }
  })

  test('a pending question and approval keep their buttons on the next card and the Task panel restarts there', async () => {
    // 换卡常常正是提问/审批这一项撞上容量上限，旧卡上根本没有它：新卡必须带按钮重建，否则两张卡都无从作答。
    const session = new Session('rotate-interactions', 'chat_id') as any
    session.proc = new FakeAgentProc('codex', 'rotate-interactions')
    const turn = turnState('card_interactions_old')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const newCardId = 'card_interactions_new'
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      return new Response(JSON.stringify({ code: 0, data: path === '/cards/id_convert' ? { card_id: newCardId } : {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch
    const added = () => calls.filter(call => call.method === 'POST' && call.path === `/cards/${newCardId}/elements`)
      .map(call => JSON.parse(call.body.elements)[0])
    try {
      // 已完成的工具留在旧卡，所以新卡的编号与旧卡错开。
      sessionTools.addTool(session, 'done-1', 'Bash', { command: '# desc: 查看状态\ngit status' })
      sessionTools.completeTool(session, 'done-1', 'clean', false)
      sessionTools.addTool(session, 'ask-1', 'AskUserQuestion', { questions: [
        { question: '用哪个方案？', header: '方案', options: [{ label: '方案甲' }, { label: '方案乙' }] },
      ] })
      session.pendingPermissions.set('req-ask', { toolUseId: 'ask-1' })
      sessionTools.addTool(session, 'bash-1', 'Bash', { command: '# desc: 删除构建目录\nrm -rf dist' })
      session.pendingPermissions.set('req-bash', { toolUseId: 'bash-1' })
      // 换卡时 TaskCreate 的合并面板还开着。
      sessionTools.addTool(session, 'task-1', 'TaskCreate', { subject: '整理', description: '整理目录' })
      sessionTools.completeTool(session, 'task-1', 'Task #1 created successfully: 整理', false)
      await cardkit.flush(turn.cardId)

      session.startMidTurnRotate(turn)
      await turn.rotating
      await cardkit.flush(newCardId)
      const ask = added().find(element => JSON.stringify(element).includes('用哪个方案'))
      expect(JSON.stringify(ask)).toContain('"kind":"ask"')
      expect(JSON.stringify(ask)).toContain('方案乙')
      const approval = added().find(element => JSON.stringify(element).includes('删除构建目录'))
      expect(JSON.stringify(approval)).toContain('"kind":"permission"')
      expect(JSON.stringify(approval)).toContain('"request_id":"req-bash"')
      expect(turn.toolByUseId.get('ask-1').i).toBe(Number(ask.element_id.slice('tool_'.length)))

      // 换卡后的下一次 TaskCreate 在新卡上新建面板（tool_2），不去改写新卡上并不存在的旧编号（tool_3）。
      sessionTools.addTool(session, 'task-2', 'TaskCreate', { subject: '验证', description: '跑测试' })
      await cardkit.flush(newCardId)
      expect(turn.taskCreateI).toBe(2)
      expect(turn.toolByUseId.get('task-2').i).toBe(2)
      expect(added().some(element => element.element_id === 'tool_2')).toBe(true)
      expect(calls.some(call => call.method === 'PUT' && /^\/cards\/card_interactions_new\/elements\/tool_\d+$/.test(call.path))).toBe(false)
    } finally {
      if (turn.rotating) await turn.rotating
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test('waits for formula rendering registered by a successful pending raw write before closing the old card', async () => {
    const session = new Session('rotate-slow-formula', 'chat_id') as any
    const turn = turnState('card_rotate_formula_old')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)

    let signalOldPostStarted: () => void = () => {}
    const oldPostStarted = new Promise<void>(resolve => { signalOldPostStarted = resolve })
    let releaseOldPost: () => void = () => {}
    const oldPostGate = new Promise<void>(resolve => { releaseOldPost = resolve })
    let signalRenderStarted: () => void = () => {}
    const renderStarted = new Promise<void>(resolve => { signalRenderStarted = resolve })
    let releaseRender: () => void = () => {}
    const renderGate = new Promise<typeof renderedFormula>(resolve => {
      releaseRender = () => resolve(renderedFormula)
    })
    const renderSpy = spyOn(mathRender, 'renderMathInText').mockImplementation(async () => {
      signalRenderStarted()
      return renderGate as any
    })
    let rotation: Promise<void> | null = null

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      if (path === '/cards/id_convert') {
        return new Response(JSON.stringify({ code: 0, data: { card_id: 'card_rotate_formula_new' } }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (method === 'POST' && path === '/cards/card_rotate_formula_old/elements') {
        signalOldPostStarted()
        await oldPostGate
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    try {
      session.appendAssistant('前文 $$x^2$$ 后文')
      session.finalizeCurrentAssistantSegment()
      await oldPostStarted

      session.startMidTurnRotate(turn)
      rotation = turn.rotating
      expect(rotation).not.toBeNull()
      let rotationDone = false
      void rotation!.then(() => { rotationDone = true })
      releaseOldPost()
      await renderStarted
      await new Promise(resolve => setTimeout(resolve, 10))

      expect(rotationDone).toBe(false)
      expect(cardkit.isDisposed('card_rotate_formula_old')).toBe(false)

      releaseRender()
      await rotation

      const formulaPutIndex = calls.findIndex(call =>
        call.method === 'PUT' && call.path === '/cards/card_rotate_formula_old/elements/assistant_0',
      )
      const closePatchIndex = calls.findIndex(call =>
        call.method === 'PATCH' && call.path === '/cards/card_rotate_formula_old/settings',
      )
      expect(formulaPutIndex).toBeGreaterThanOrEqual(0)
      expect(closePatchIndex).toBeGreaterThan(formulaPutIndex)
      expect(cardkit.isDisposed('card_rotate_formula_old')).toBe(true)
      expect(turn.cardId).toBe('card_rotate_formula_new')
    } finally {
      releaseOldPost()
      releaseRender()
      if (rotation) await rotation.catch(() => {})
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
      renderSpy.mockRestore()
    }
  })

  test('does not replay a deterministic migration failure onto a third card', async () => {
    const session = new Session('rotate-deferred-retry', 'chat_id') as any
    const turn = turnState('card_deferred_old')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1, (code, failure) => {
      session.onCardWriteFailure(turn, 'card_deferred_old', code, failure)
    })

    let signalFirstConvert: () => void = () => {}
    const firstConvertStarted = new Promise<void>(resolve => { signalFirstConvert = resolve })
    let convertCount = 0
    const renderSpy = spyOn(mathRender, 'renderMathInText').mockResolvedValue(renderedFormula as any)

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      if (path === '/cards/id_convert') {
        convertCount++
        if (convertCount === 1) {
          signalFirstConvert()
          return new Response(JSON.stringify({ code: 0, data: { card_id: 'card_deferred_second' } }), {
            headers: { 'Content-Type': 'application/json' },
          })
        }
        throw new Error('a deterministic payload failure must not open a third card')
      }
      if (method === 'POST' && path === '/cards/card_deferred_old/elements') {
        return new Response(JSON.stringify({
          code: 300305,
          msg: 'The number of card components exceeds 200',
        }), { headers: { 'Content-Type': 'application/json' } })
      }
      if (method === 'POST' && path === '/cards/card_deferred_second/elements') {
        return new Response(JSON.stringify({
          code: 300315,
          msg: 'Duplicate ID; inner code: 300301',
        }), { headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    let firstRotation: Promise<void> | null = null
    try {
      session.appendAssistant('前文 $$x^2$$ 后文')
      session.finalizeCurrentAssistantSegment()
      await firstConvertStarted
      firstRotation = turn.rotating
      expect(firstRotation).not.toBeNull()
      await firstRotation

      expect(convertCount).toBe(1)
      expect(turn.rotateCount).toBe(1)
      expect(turn.failureRotateCount).toBe(1)
      expect(turn.cardId).toBe('card_deferred_second')
      expect(turn.rotating).toBeNull()
      expect(sentRawTexts).toHaveLength(1)
      expect(sentRawTexts[0]).toContain('未识别为卡片容量超限')
      expect(sentTexts).toEqual([])
    } finally {
      if (firstRotation) await firstRotation.catch(() => {})
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
      renderSpy.mockRestore()
    }
  })

  test('does not start a deferred retry when close captures the turn during migration failure', async () => {
    const session = new Session('rotate-deferred-close', 'chat_id') as any
    const turn = turnState('card_deferred_close_old')
    const rawReply = '前文 $$x^2$$ 后文'
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1, (code, failure) => {
      session.onCardWriteFailure(turn, 'card_deferred_close_old', code, failure)
    })

    let signalMigrationPost: () => void = () => {}
    const migrationPostStarted = new Promise<void>(resolve => { signalMigrationPost = resolve })
    let releaseMigrationPost: () => void = () => {}
    const migrationPostGate = new Promise<void>(resolve => { releaseMigrationPost = resolve })
    let convertCount = 0
    const renderSpy = spyOn(mathRender, 'renderMathInText').mockResolvedValue(renderedFormula as any)

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      if (path === '/cards/id_convert') {
        convertCount++
        return new Response(JSON.stringify({ code: 0, data: { card_id: 'card_deferred_close_new' } }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (method === 'POST' && path === '/cards/card_deferred_close_old/elements') {
        return new Response(JSON.stringify({ code: 300305, msg: 'component count exceeds limit' }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (method === 'POST' && path === '/cards/card_deferred_close_new/elements') {
        signalMigrationPost()
        await migrationPostGate
        return new Response(JSON.stringify({ code: 300315, msg: 'Duplicate ID; inner code: 300301' }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    let close: Promise<void> | null = null
    try {
      session.appendAssistant(rawReply)
      session.finalizeCurrentAssistantSegment()
      await migrationPostStarted
      expect(turn.rotating).not.toBeNull()
      expect(turn.cardId).toBe('card_deferred_close_new')

      close = session.closeTurnCard(undefined, { hasFreshResult: false })
      expect(session.currentTurn).toBeNull()
      releaseMigrationPost()
      await close

      expect(convertCount).toBe(1)
      expect(turn.rotateCount).toBe(1)
      expect(turn.failureRotateCount).toBe(1)
      expect(turn.rotating).toBeNull()
      expect(session.currentTurn).toBeNull()
      expect(renderSpy).not.toHaveBeenCalled()
      expect(sentTexts).toHaveLength(1)
      expect(sentTexts[0]).toContain(rawReply)
    } finally {
      releaseMigrationPost()
      if (close) await close.catch(() => {})
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
      renderSpy.mockRestore()
    }
  })
})

describe('Session card size capacity', () => {
  test('long scripts stay on one page with their results and full execution inputs', async () => {
    const session = new Session('command-previews', 'chat_id') as any
    const owner = session.beginTurnOpen(null, 0, true)
    const turn = await session.openTurnCard(owner, '', 'user_message')
    session.releaseTurnOpen(owner)
    try {
      const command = '# desc: 生成样本\n' + '中'.repeat(11_000) + 'END_OF_SCRIPT'
      for (let i = 0; i < 9; i++) {
        const id = `command-${i}`
        sessionTools.addTool(session, id, 'Bash', { command })
        sessionTools.completeTool(session, id, `结果 ${i}`, false)
        expect(turn.toolByUseId.get(id).input.command).toBe(command)
      }
      await session.closeTurnCard()
      expect(turn.rotateCount).toBe(0)
      expect(JSON.stringify(calls)).not.toContain('END_OF_SCRIPT')
      const updates = calls.filter(c => c.method === 'PUT' && c.path.includes('/elements/tool_'))
      expect(updates).toHaveLength(9)
      updates.forEach((c, i) => expect(c.body.element).toContain(`结果 ${i}`))
      expect(sentRawTexts).toEqual([])
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test('drains a synchronous burst across several pages before closing, keeping every finished tool once', async () => {
    const session = new Session('size-burst', 'chat_id') as any
    const owner = session.beginTurnOpen(null, 0, true)
    const turn = await session.openTurnCard(owner, '', 'user_message')
    session.releaseTurnOpen(owner)
    try {
      for (let i = 0; i < 9; i++) {
        // Use full-length prompts to exercise pagination even with short command previews.
        const prompt = '中'.repeat(i === 3 ? 10 : 3_000)
        sessionTools.addTool(session, `burst-${i}`, 'ImageGeneration', { prompt })
        sessionTools.completeTool(session, `burst-${i}`, `完成批次 ${i}`, false)
      }
      // No block-stop event. The final paragraph won't fit beside even one
      // of the migrated tools. It must be delivered in full on a fresh page.
      const answer = '最终回复' + '终'.repeat(7_000)
      session.appendAssistant(answer)
      await session.closeTurnCard()
      const pages = new Map<string, Map<string, any>>()
      for (const { method, path, body } of calls) {
        const id = path.match(/^\/cards\/([^/]+)\/elements/)?.[1]
        if (!id) continue
        const element = method === 'POST' ? JSON.parse(body.elements)[0] : JSON.parse(body.element)
        const elements = pages.get(id) ?? new Map()
        pages.set(id, elements)
        elements.set(element.element_id, element)
      }
      const results: string[] = []
      for (const [id, elements] of pages) {
        const json = JSON.stringify([...elements.values()])
        expect(Buffer.byteLength(json)).toBeLessThan(27_000)
        expect(cardkit.isDisposed(id)).toBe(true)
        results.push(...json.match(/完成批次 \d+/g) ?? [])
      }
      expect(results).toEqual(Array.from({ length: 9 }, (_, i) => `完成批次 ${i}`))
      expect([...pages.values()].flatMap(page => [...page.values()]).filter(el => el.content === answer)).toHaveLength(1)
      expect(turn.failureRotateCount).toBe(0)
      expect(sentTexts).toEqual([])
      expect(sentRawTexts).toEqual([])
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  for (const operation of ['add', 'replace', 'assistant'] as const) {
    test(`preflights a growing ${operation} below the count limit and migrates it even if the turn closes immediately`, async () => {
      const session = new Session('size-preflight', 'chat_id') as any
      session.pendingTurnInputs = ['原始输入' + '中'.repeat(4_000)]
      const owner = session.beginTurnOpen(null, 0, true)
      const turn = await session.openTurnCard(owner, '', 'user_message')
      session.releaseTurnOpen(owner)
      const oldId = turn.cardId
      try {
        const large = '大段内容' + '🌕'.repeat(4_000)
        if (operation === 'assistant') {
          session.appendAssistant(large)
          session.finalizeCurrentAssistantSegment()
        } else {
          sessionTools.addTool(session, 'large', 'ImageGeneration', { prompt: operation === 'add' ? large : '初稿' })
          sessionTools.completeTool(session, 'large', '保留结果', false, { prompt: large })
        }
        expect(turn.rotating).not.toBeNull()
        await session.closeTurnCard()
        expect(turn.cardId).not.toBe(oldId)
        expect(turn.rotateCount).toBe(1)
        expect(turn.failureRotateCount).toBe(0)
        expect(sentCards).toHaveLength(2)
        const writes = (id: string) => calls.filter(c => c.path.startsWith(`/cards/${id}/`))
        expect(JSON.stringify(writes(oldId))).not.toContain('大段内容')
        const migrated = writes(turn.cardId).filter(c => c.method === 'POST' && String(c.body.elements).includes('大段内容'))
        expect(migrated).toHaveLength(1)
        if (operation !== 'assistant') expect(migrated[0]!.body.elements).toContain('保留结果')
        for (const id of [oldId, turn.cardId]) {
          const last = writes(id).at(-1)!
          expect(last.path).toBe(`/cards/${id}/settings`)
          expect(JSON.parse(last.body.settings).config.streaming_mode).toBe(false)
          expect(cardkit.isDisposed(id)).toBe(true)
        }
        expect(sentTexts).toEqual([])
        expect(sentRawTexts).toEqual([])
      } finally {
        if (turn.rotating) await turn.rotating
        session.stopFooterStatus(turn)
        await cardkit.dispose(oldId)
        await cardkit.dispose(turn.cardId)
      }
    })
  }

  for (const failure of ['recover', 'persistent', 'validation'] as const) {
    test(`only a 200860 old-page close gets one smaller receipt per operation (${failure})`, async () => {
      const session = new Session('size-close', 'chat_id') as any
      const oldId = 'card_size_close_old'
      const turn = turnState(oldId)
      session.currentTurn = turn
      cardkit.recordCardCreated(oldId, 2)
      const attempts: Record<string, any[]> = { PUT: [], PATCH: [] }
      const goodFetch = globalThis.fetch
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname
        const method = init?.method ?? 'GET'
        if (!path.includes(`/cards/${oldId}/`)) return goodFetch(input, init)
        const body = JSON.parse(String(init?.body))
        attempts[method]!.push(JSON.parse(body.element ?? body.settings))
        return Response.json(failure === 'recover' && attempts[method]!.length === 2 ? { code: 0 }
          : failure === 'validation' ? { code: 300121, msg: 'invalid' }
          : { code: 200860, msg: 'card over max size' }, { headers: { 'x-tt-logid': 'close-diagnostic' } })
      }) as typeof fetch
      try {
        session.startMidTurnRotate(turn)
        await turn.rotating
        for (const values of Object.values(attempts)) {
          expect(values).toHaveLength(failure === 'validation' ? 1 : 2)
          if (values.length > 1) expect(Buffer.byteLength(JSON.stringify(values[1]))).toBeLessThan(Buffer.byteLength(JSON.stringify(values[0])))
        }
        expect(attempts.PATCH!.at(-1).config.streaming_mode).toBe(false)
        expect(cardkit.isDisposed(oldId)).toBe(failure === 'recover')
        if (failure === 'recover') expect(sentRawTexts).toEqual([])
        else {
          expect(sentRawTexts).toHaveLength(1)
          expect(sentRawTexts[0]).toContain('footer=MISS, settings=MISS')
          expect(sentRawTexts[0]).toContain('log_id=close-diagnostic')
        }
      } finally {
        session.stopFooterStatus(turn)
        await cardkit.dispose(oldId)
        await cardkit.dispose(turn.cardId)
      }
    })
  }

  test('a tool result returning while an earlier paragraph moves still finishes its panel, and shown text is not written again', async () => {
    const session = new Session('rotate-tool-window', 'chat_id') as any
    const oldId = 'card_tool_window_old'
    const newId = 'card_tool_window_new'
    const turn = turnState(oldId)
    turn.provider = 'claude'
    turn.userOpenId = ''
    session.proc = new FakeAgentProc('claude', 'window-session')
    session.currentTurn = turn
    let migrationStarted!: () => void
    let releaseMigration!: () => void
    const started = new Promise<void>(resolve => { migrationStarted = resolve })
    const gate = new Promise<void>(resolve => { releaseMigration = resolve })
    cardkit.recordCardCreated(oldId, 1)
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      const body = init?.body ? JSON.parse(String(init.body)) : null
      calls.push({ method, path, body })
      const moving = method === 'POST' && String(body?.elements).includes('rejected paragraph')
      if (moving && path === `/cards/${newId}/elements`) {
        migrationStarted()
        await gate
      }
      return Response.json(moving && path === `/cards/${oldId}/elements` ? { code: 300121, msg: 'rejected' }
        : path === '/cards/id_convert' ? { code: 0, data: { card_id: newId } } : { code: 0, data: {} })
    }) as typeof fetch
    try {
      session.appendAssistant('shown paragraph')
      session.finalizeCurrentAssistantSegment()
      session.appendAssistant('rejected paragraph')
      session.finalizeCurrentAssistantSegment()
      sessionTools.addTool(session, 'bash-1', 'Bash', { command: '# desc: 跑测试\nbun test' })
      await cardkit.flush(oldId)
      session.startMidTurnRotate(turn)
      await started
      sessionTools.completeTool(session, 'bash-1', 'all green', false)
      releaseMigration()
      await turn.rotating
      await cardkit.flush(newId)
      const written = (cardId: string, elementId: string) => calls.filter(call =>
        call.path === `/cards/${cardId}/elements/${elementId}`
        || call.path === `/cards/${cardId}/elements` && String(call.body?.elements).includes(`"${elementId}"`))
      const panel = JSON.stringify(written(newId, 'tool_0').at(-1)?.body)
      expect(panel).toContain('all green')
      expect(panel).toContain('✅')
      // The old card already shows this paragraph: closing the page must not send it once more.
      expect(written(oldId, 'assistant_0').map(call => call.method)).toEqual(['POST'])
    } finally {
      releaseMigration()
      if (turn.rotating) await turn.rotating
      session.stopFooterStatus(turn)
      await cardkit.dispose(oldId)
      await cardkit.dispose(newId)
    }
  })

  test('the file changes kept with a checkpoint cover every card of the turn and leave out failed edits', () => {
    const session = new Session('rotate-file-writes', 'chat_id') as any
    session.selectedProvider = 'claude'
    const proc = new FakeAgentProc('claude', 'writes-session')
    session.proc = proc
    session.wireProc(proc)
    const turn = turnState('card_writes_first')
    turn.provider = 'claude'
    turn.userOpenId = ''
    session.currentTurn = turn
    const edit = (id: string, path: string, isError = false) => {
      sessionTools.addTool(session, id, 'Edit', { file_path: path, old_string: 'a', new_string: `new ${id}` })
      sessionTools.completeTool(session, id, isError ? 'String to replace not found' : 'ok', isError)
    }
    edit('e1', '/repo/first-card.ts')
    edit('e2', '/repo/failed.ts', true)
    // A page switch starts a new set of tool panels.
    turn.cardId = 'card_writes_second'
    turn.toolByUseId = new Map()
    turn.toolBatches = new Map()
    edit('e3', '/repo/second-card.ts')
    proc.emit('result', { is_error: false, checkpoint: { provider: 'claude', kind: 'message', id: 'uuid-1',
      source: { provider: 'claude', sessionId: 'writes-session', cwd: session.workDir } } })
    expect(turnAnchorsBySession.get(session.sessionName)!.at(-1)!.writes).toEqual([
      { tool: 'Edit', path: '/repo/first-card.ts', body: 'new e1' },
      { tool: 'Edit', path: '/repo/second-card.ts', body: 'new e3' },
    ])
  })

  for (const provider of ['codex', 'claude'] as const) {
    test(`${provider} preserves live deltas and whitespace while earlier paragraphs migrate`, async () => {
      const session = new Session('rotate-live-buffer', 'chat_id') as any
      const turn = turnState('card_live_buffer_old')
      turn.provider = provider
      turn.userOpenId = ''
      session.proc = new FakeAgentProc(provider, 'buffer-session')
      session.currentTurn = turn
      let migrationStarted!: () => void
      let releaseMigration!: () => void
      const started = new Promise<void>(resolve => { migrationStarted = resolve })
      const gate = new Promise<void>(resolve => { releaseMigration = resolve })
      cardkit.recordCardCreated(turn.cardId, 1, (code, failure) => {
        session.onCardWriteFailure(turn, 'card_live_buffer_old', code, failure)
      })
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
        const method = String(init?.method ?? 'GET')
        const body = init?.body ? JSON.parse(String(init.body)) : null
        calls.push({ method, path, body })
        if (method === 'POST' && path === '/cards/card_live_buffer_new/elements'
          && String(body.elements).includes('earlier paragraph')) {
          migrationStarted()
          await gate
        }
        const response = method === 'POST' && path === '/cards/card_live_buffer_old/elements'
          ? { code: 200860, msg: 'card over max size' }
          : { code: 0, data: path === '/cards/id_convert' ? { card_id: 'card_live_buffer_new' } : {} }
        return new Response(JSON.stringify(response), { headers: { 'Content-Type': 'application/json' } })
      }) as typeof fetch
      try {
        session.appendAssistant('earlier paragraph')
        session.finalizeCurrentAssistantSegment()
        session.appendAssistant('hello ')
        await started
        session.appendAssistant('world')
        session.finalizeCurrentAssistantSegment()
        releaseMigration()
        await turn.rotating
        await session.closeTurnCard(undefined, { hasFreshResult: false })
        const paragraphs = calls.filter(call => call.method === 'POST' && call.path === '/cards/card_live_buffer_new/elements')
          .map(call => JSON.parse(call.body.elements)[0].content)
        expect(paragraphs).toEqual(['earlier paragraph', 'hello world'])
        expect(sentTexts).toEqual([])
      } finally {
        releaseMigration()
        if (turn.rotating) await turn.rotating
        session.stopFooterStatus(turn)
        await cardkit.dispose('card_live_buffer_old')
        await cardkit.dispose(turn.cardId)
      }
    })
  }

  for (const provider of ['codex', 'claude'] as const) {
    for (const operation of ['addElement', 'replaceElement', 'footer'] as const) {
      test(`${provider} preserves tool output when ${operation} exceeds card size below the element count limit`, async () => {
        const session = new Session('card-size', 'chat_id') as any
        const oldCardId = `card_size_${provider}_${operation}_old`
        const newCardId = `card_size_${provider}_${operation}_new`
        const turn = turnState(oldCardId)
        turn.provider = provider
        turn.userOpenId = ''
        turn.toolByUseId.set('tool_use_size', {
          i: 0, name: 'Bash', input: { command: '# desc: 查看结果\nprintf result' },
          ...(operation !== 'footer' ? { output: 'retained tool result', isError: false } : {}),
        })
        session.proc = new FakeAgentProc(provider, 'native-session')
        session.currentTurn = turn
        let rotation: Promise<void> | null = null
        cardkit.recordCardCreated(oldCardId, 2, (code, failure) => {
          session.onCardWriteFailure(turn, oldCardId, code, failure)
          rotation = turn.rotating
        })
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
          const method = String(init?.method ?? 'GET')
          calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
          const rejected = operation === 'addElement'
            ? method === 'POST' && path === `/cards/${oldCardId}/elements`
            : method === 'PUT' && path === `/cards/${oldCardId}/elements/${operation === 'footer' ? 'footer' : 'tool_0'}`
          return new Response(JSON.stringify(rejected
            ? { code: 200860, msg: 'ErrMsg: card over max size;' }
            : { code: 0, data: path === '/cards/id_convert' ? { card_id: newCardId } : {} }), {
            headers: { 'Content-Type': 'application/json' },
          })
        }) as typeof fetch

        try {
          const landed = operation === 'addElement'
            ? await cardkit.addElementChecked(oldCardId, {
                tag: 'markdown', element_id: 'tool_0', content: 'retained tool result',
              }, { type: 'insert_before', targetElementId: 'footer' })
            : await cardkit.replaceElementChecked(oldCardId, operation === 'footer' ? 'footer' : 'tool_0', {
                tag: 'markdown', element_id: operation === 'footer' ? 'footer' : 'tool_0', content: 'retained tool result',
              })
          expect(landed).toBe(false)
          expect(rotation).not.toBeNull()
          await rotation
          if (operation === 'footer') sessionTools.completeTool(session, 'tool_use_size', 'retained tool result', false)
          await cardkit.flush(newCardId)

          expect(turn.cardId).toBe(newCardId)
          expect(turn.rotateCount).toBe(1)
          expect(turn.failureRotateCount).toBe(1)
          expect(turn.cardRotationFailed).toBe(false)
          expect(sentCards).toHaveLength(1)
          const migrated = calls.filter(call => call.path.startsWith(`/cards/${newCardId}/elements`))
          expect(JSON.stringify(migrated)).toContain('retained tool result')
          expect(turn.toolByUseId.has('tool_use_size')).toBe(true)
          expect(sentRawTexts.join('\n')).not.toContain('未识别为卡片容量超限')
          expect(calls.filter(call => call.method === 'POST' && call.path === `/cards/${newCardId}/elements`)).toHaveLength(1)
        } finally {
          if (rotation) await rotation
          session.stopFooterStatus(turn)
          await cardkit.dispose(oldCardId)
          await cardkit.dispose(newCardId)
        }
      })
    }
  }

  test('an unchanged oversized tool reports its failure while later output stays writable', async () => {
    const session = new Session('card-size-persistent', 'chat_id') as any
    const turn = turnState('card_size_persistent_0')
    turn.userOpenId = ''
    session.currentTurn = turn
    let replacementCount = 0
    cardkit.recordCardCreated(turn.cardId, 2, (code, failure) => {
      session.onCardWriteFailure(turn, 'card_size_persistent_0', code, failure)
    })
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      const response = path === '/cards/id_convert'
        ? { code: 0, data: { card_id: `card_size_persistent_${++replacementCount}` } }
        : method === 'POST' && path.endsWith('/elements') && String(init?.body).includes('超大工具结果')
          ? { code: 200860, msg: 'ErrMsg: card over max size;' }
          : { code: 0, data: {} }
      return new Response(JSON.stringify(response), { headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch

    try {
      sessionTools.addTool(session, 'oversized-tool', 'Bash', { command: '# desc: 超大工具结果\nprintf result' })
      await cardkit.flush('card_size_persistent_0')
      await waitUntil(() => replacementCount > 0 && !turn.rotating)
      expect(replacementCount).toBe(1)
      expect(turn.cardRotationFailed).toBe(false)
      expect(turn.failureRotateCount).toBe(1)
      expect(turn.footerStatusHandle).not.toBeNull()
      expect(sentRawTexts).toHaveLength(1)
      expect(sentRawTexts[0]).toContain('换卡后仍超出飞书容量，写入失败')
      expect(sentRawTexts[0]).toContain('其余输出继续处理')
      expect(await cardkit.addElementChecked(turn.cardId, {
        tag: 'markdown', element_id: 'after_failure', content: '后续正文',
      })).toBe(true)
      sessionTools.addTool(session, 'later-tool', 'Bash', { command: '# desc: 后续工具\nprintf ok' })
      await cardkit.flush(turn.cardId)
      sessionTools.completeTool(session, 'later-tool', '后续工具结果', false)
      await cardkit.flush(turn.cardId)
      expect(JSON.stringify(calls.filter(call => call.path.startsWith(`/cards/${turn.cardId}/elements`))))
        .toContain('后续工具结果')
      expect(replacementCount).toBe(1)
    } finally {
      if (turn.rotating) await turn.rotating
      session.stopFooterStatus(turn)
      for (let i = 0; i <= replacementCount; i++) await cardkit.dispose(`card_size_persistent_${i}`)
    }
  })
})

describe('Session workDir project profile override', () => {
  test('uses profile cwd when present', () => {
    projectProfiles.set('withoverride', { cwd: '/abs/custom/dir' })
    const session = new Session('withoverride', 'oc_test_override')
    expect(session.workDir).toBe('/abs/custom/dir')
  })

  test('derives a worktree child session beside the profiled project root', () => {
    projectProfiles.set('withoverride', { cwd: '/abs/custom/dir' })
    const session = new Session('withoverride[feature-x]', 'oc_test_worktree_override')
    expect(session.workDir).toBe('/abs/custom/withoverride[feature-x]')
  })

  test('keeps a temporary session created from a worktree in that worktree cwd', () => {
    projectProfiles.set('withoverride', { cwd: '/abs/custom/dir' })
    const session = new Session('withoverride[feature-x]*0821-1337', 'oc_test_temp_worktree')
    expect(session.workDir).toBe('/abs/custom/withoverride[feature-x]')
  })

  test('refuses a persisted resume ref after the project profile cwd changes', () => {
    modelSelections.set('moved-project', { provider: 'codex', model: null, effort: null })
    resumeRefs.set('moved-project:codex', {
      provider: 'codex', sessionId: 'thread-from-old-cwd', cwd: '/abs/old/project',
    })
    projectProfiles.set('moved-project', { cwd: '/abs/new/project' })
    const session = new Session('moved-project', 'oc_moved_project') as any

    expect(() => session.spawnAgent(session.lastSessionRef)).toThrow('conversation launch cwd mismatch')
  })

  test('falls back to PROJECTS_ROOT/<name> without profile', () => {
    const session = new Session('plainproject', 'oc_test_plain')
    expect(session.workDir).toBe('/tmp/lodestar-projects/plainproject')
  })

  test('ignores a blank cwd override', () => {
    projectProfiles.set('blankcwd', { cwd: '   ' })
    const session = new Session('blankcwd', 'oc_test_blank')
    expect(session.workDir).toBe('/tmp/lodestar-projects/blankcwd')
  })
})

describe('Session card pagination', () => {
  for (const provider of ['codex', 'claude'] as const) {
    for (const code of [200860, 300305]) {
      test(`${provider} keeps identical tool results and the final reply visible after more than five capacity rotations (${code})`, async () => {
        const session = new Session('unlimited-pagination', 'chat_id') as any
        const turn = turnState('card_unlimited_0')
        turn.provider = provider
        turn.userOpenId = ''
        session.proc = new FakeAgentProc(provider, 'native-session')
        session.currentTurn = turn
        let replacementCount = 0
        const accepted = new Map<string, Set<string>>()
        cardkit.recordCardCreated(turn.cardId, 1, (failureCode, failure) => {
          session.onCardWriteFailure(turn, 'card_unlimited_0', failureCode, failure)
        })
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const path = new URL(String(input)).pathname.replace('/open-apis/cardkit/v1', '')
          const method = String(init?.method ?? 'GET')
          const body = init?.body ? JSON.parse(String(init.body)) : null
          calls.push({ method, path, body })
          let response: any = { code: 0, data: {} }
          if (path === '/cards/id_convert') {
            response.data = { card_id: `card_unlimited_${++replacementCount}` }
          } else if (method === 'POST' && path.endsWith('/elements')) {
            const ids = accepted.get(path) ?? new Set<string>()
            if (ids.size >= 1) response = { code, msg: 'card capacity exceeded' }
            else {
              ids.add(JSON.parse(body.elements)[0].element_id)
              accepted.set(path, ids)
            }
          }
          return new Response(JSON.stringify(response), { headers: { 'Content-Type': 'application/json' } })
        }) as typeof fetch

        try {
          // Every page contains the same text; successful pagination must not
          // mistake a later, distinct tool call for a failed migration loop.
          for (let i = 0; i < 10; i++) {
            sessionTools.addTool(session, `tool_use_${i}`, 'Bash', { command: '# desc: 查看结果\nprintf result' })
            await cardkit.flush(turn.cardId)
            await waitUntil(() => !turn.rotating)
            sessionTools.completeTool(session, `tool_use_${i}`, '相同的工具结果', false)
            await cardkit.flush(turn.cardId)
          }
          expect(replacementCount).toBe(9)
          expect(turn.failureRotateCount).toBe(9)
          expect(turn.cardRotationFailed).toBe(false)
          session.appendAssistant('完整的最终回复')
          session.finalizeCurrentAssistantSegment()
          await cardkit.flush(turn.cardId)
          await waitUntil(() => !turn.rotating)
          await session.closeTurnCard(undefined, { hasFreshResult: false })
          expect(replacementCount).toBe(10)
          expect(sentRawTexts).toEqual([])
          expect(JSON.stringify(calls.filter(call => call.path === '/cards/card_unlimited_10/elements')))
            .toContain('完整的最终回复')
          const toolResults = calls.filter(call => call.method === 'PUT' && call.path.endsWith('/tool_0'))
          expect(toolResults).toHaveLength(10)
          expect(toolResults.every(call => call.body.element.includes('相同的工具结果'))).toBe(true)
        } finally {
          if (turn.rotating) await turn.rotating
          session.stopFooterStatus(turn)
          for (let i = 0; i <= replacementCount; i++) await cardkit.dispose(`card_unlimited_${i}`)
        }
      })
    }
  }

  test('proactive full-card rotations do not count as capacity failures', async () => {
    const session = new Session('probe', 'chat_id') as any
    session.proc = new FakeAgentProc('claude', 'claude-session-1')
    const turn = turnState('card_old')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated('card_old', 1)
    turn.rotateCount = 5 // 5 次主动满卡轮转已发生,但从未因写失败换过卡

    try {
      session.onCardWriteFailure(turn, 'card_old', 300305, {
        cardId: 'card_old',
        operation: 'addElement',
        code: 300305,
        message: 'component count exceeds limit',
      })

      expect(turn.cardRotationFailed).toBe(false)
      expect(turn.rotating).not.toBeNull()
      await turn.rotating
      expect(turn.cardId).not.toBe('card_old') // 真的换到了新卡
      expect(turn.failureRotateCount).toBe(1)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test('a failed continuation sends only paragraphs missing from the previous card as text', async () => {
    const session = new Session('rotate-no-duplicate', 'chat_id') as any
    const turn = turnState('card_rotate_no_duplicate')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const send = spyOn(feishu, 'sendCard').mockResolvedValue(null)
    const baseFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST' && String(init.body).includes('没有写入')) {
        return Response.json({ code: 300121, msg: 'rejected' })
      }
      return baseFetch(input, init)
    }) as typeof fetch
    try {
      for (const text of ['已经写入', '没有写入']) {
        session.appendAssistant(text)
        session.finalizeCurrentAssistantSegment()
      }
      await cardkit.flush(turn.cardId)
      session.startMidTurnRotate(turn)
      await turn.rotating
      expect(turn.cardRotationFailed).toBe(true)
      await session.closeTurnCard('测试收尾')
      expect(sentTexts).toHaveLength(1)
      expect(sentTexts[0]).toContain('没有写入')
    } finally {
      send.mockRestore()
      globalThis.fetch = baseFetch
      await cardkit.dispose(turn.cardId)
    }
  })

  test('replacement-card send failure pauses the footer without poisoning the current card', async () => {
    const session = new Session('probe', 'chat_id') as any
    session.proc = new FakeAgentProc('claude', 'claude-session-1')
    const turn = turnState('card_dead')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated('card_dead', 50)
    const sendSpy = spyOn(feishu, 'sendCard').mockResolvedValue(null)

    try {
      session.startWritingFooter(turn)
      expect(turn.footerStatusHandle).not.toBeNull()

      session.onCardWriteFailure(turn, 'card_dead', 300305, {
        cardId: 'card_dead',
        operation: 'addElement',
        code: 300305,
        message: 'component count exceeds limit',
      })
      await turn.rotating

      expect(turn.cardRotationFailed).toBe(true)
      expect(turn.rotating).toBeNull() // 不再尝试换卡
      // 续卡失败时暂停 footer 定时刷新，真实输出到达后再恢复。
      expect(turn.footerStatusHandle).toBeNull()
      session.startWorkingFooter(turn)
      expect(turn.footerStatusHandle).toBeNull()
      // 续卡发送失败不证明旧卡全部不可写；新内容仍按实际写入结果处理。
      // 网络路由解析是异步的，先等待 startWritingFooter 已排入的写入完成。
      await cardkit.flush('card_dead')
      const before = calls.length
      await cardkit.replaceElement('card_dead', 'footer', { tag: 'markdown', element_id: 'footer', content: 'x' })
      await cardkit.addElement('card_dead', { tag: 'markdown', element_id: 'e_new', content: 'x' })
      expect(calls.length).toBe(before + 2)
      expect(sentRawTexts.length).toBe(1)
      expect(sentRawTexts[0]).toContain('续卡发送失败')
      expect(sentRawTexts[0]).toContain('后续内容到达时会再次尝试')
      expect(sentRawTexts[0]).not.toContain('连续 5 次写入失败')
    } finally {
      sendSpy.mockRestore()
      session.stopFooterStatus(turn)
      await cardkit.dispose('card_dead')
    }
  })

  for (const provider of ['codex', 'claude'] as const) {
    for (const trigger of ['tool_result', 'turn_close'] as const) {
      test(`${provider} recovers a failed replacement card on ${trigger}`, async () => {
        const session = new Session('rotate-send-retry', 'chat_id') as any
        const turn = turnState('card_rotate_send_retry')
        turn.provider = provider
        turn.userOpenId = ''
        session.proc = new FakeAgentProc(provider, 'native-session')
        session.currentTurn = turn
        turn.toolByUseId.set('running-tool', {
          i: 0, name: 'Bash', input: { command: '# desc: 运行任务\nprintf work' },
        })
        cardkit.recordCardCreated(turn.cardId, 50)
        const sendSpy = spyOn(feishu, 'sendCard').mockResolvedValueOnce(null).mockResolvedValue('om_retry')
        try {
          session.maybeMidTurnRotate()
          await turn.rotating
          expect(turn.cardRotationFailed).toBe(true)
          expect(turn.footerStatusHandle).toBeNull()
          expect(sentRawTexts).toHaveLength(1)
          if (trigger === 'tool_result') {
            sessionTools.completeTool(session, 'running-tool', '恢复后完整的工具结果', false)
            await turn.rotating
            await cardkit.flush(turn.cardId)
            expect(turn.cardRotationFailed).toBe(false)
            expect(JSON.stringify(calls)).toContain('恢复后完整的工具结果')
          } else {
            turn.currentAssistantSegmentId = 'assistant_0'
            turn.currentAssistantText = '完整的最终回复'
            turn.segmentTexts.set('assistant_0', '完整的最终回复')
            await session.closeTurnCard(undefined, { hasFreshResult: false })
            expect(turn.cardRotationFailed).toBe(false)
            expect(JSON.stringify(calls.filter(call => call.path.startsWith(`/cards/${turn.cardId}/elements`))))
              .toContain('完整的最终回复')
            expect(sentTexts).toEqual([])
          }
          expect(sendSpy).toHaveBeenCalledTimes(2)
          expect(sentRawTexts).toHaveLength(1)
        } finally {
          if (turn.rotating) await turn.rotating
          sendSpy.mockRestore()
          session.stopFooterStatus(turn)
          await cardkit.dispose('card_rotate_send_retry')
          await cardkit.dispose(turn.cardId)
        }
      })
    }
  }

  for (const diagnostic of [
    { headers: { 'x-tt-logid': 'replace-header-id' }, error: undefined, logId: 'replace-header-id' },
    { headers: {}, error: { log_id: 'replace-body-id' }, logId: 'replace-body-id' },
    { headers: {}, error: undefined, logId: 'MISS' },
  ]) {
    test(`tool replacement warning includes upstream message and log_id=${diagnostic.logId}`, async () => {
      const session = new Session('replace-diagnostics', 'chat_id') as any
      const turn = turnState('card_replace_diagnostics')
      session.currentTurn = turn
      cardkit.recordCardCreated(turn.cardId, 2, (code, failure) => {
        session.onCardWriteFailure(turn, turn.cardId, code, failure)
      })
      let attempts = 0
      globalThis.fetch = (async () => {
        attempts++
        return Response.json({ code: 300121, msg: 'Failed to replace element: invalid nested component', error: diagnostic.error }, {
          status: 400, headers: diagnostic.headers as Record<string, string>,
        })
      }) as unknown as typeof fetch
      try {
        expect(await cardkit.replaceElementChecked(turn.cardId, 'tool_28', {
          tag: 'markdown', element_id: 'tool_28', content: 'tool output',
        })).toBe(false)
        expect(attempts).toBe(1)
        expect(turn.rotating).toBeNull()
        expect(sentRawTexts).toHaveLength(1)
        expect(sentRawTexts[0]).toContain('replaceElement tool_28')
        expect(sentRawTexts[0]).toContain('code=300121')
        expect(sentRawTexts[0]).toContain('message=Failed to replace element: invalid nested component')
        expect(sentRawTexts[0]).toContain(`log_id=${diagnostic.logId}`)
        expect(sentRawTexts[0]?.match(/log_id=/g)).toHaveLength(1)
      } finally {
        await cardkit.dispose(turn.cardId)
      }
    })
  }

  test('distinct validation/content failures stay on the current card and are each reported', async () => {
    const session = new Session('validation-no-rotate', 'chat_id') as any
    const turn = turnState('card_validation')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 2, (code, failure) => {
      session.onCardWriteFailure(turn, turn.cardId, code, failure)
    })
    let attempt = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      attempt++
      return new Response(JSON.stringify(attempt === 1
        ? {
            code: 300315,
            msg: 'elementID format error. It must start with an alphabet and not exceed 20 characters; code: 300301',
          }
        : { code: 200570, msg: 'invalid image keys; ErrorValue: image key img_key' }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    try {
      await cardkit.addElement(turn.cardId, {
        tag: 'markdown', element_id: 'bad_element_1', content: 'x',
      })
      await cardkit.addElement(turn.cardId, {
        tag: 'markdown', element_id: 'bad_element_2', content: 'x',
      })

      expect(attempt).toBe(2)
      expect(turn.rotating).toBeNull()
      expect(turn.rotateCount).toBe(0)
      expect(turn.failureRotateCount).toBe(0)
      expect(turn.cardRotationFailed).toBe(false)
      expect(sentCards).toHaveLength(0)
      expect(calls.some(call => call.path === '/cards/id_convert')).toBe(false)
      expect(sentRawTexts).toHaveLength(2)
      expect(sentRawTexts[0]).toContain('未识别为卡片容量超限')
    } finally {
      await cardkit.dispose(turn.cardId)
    }
  })

  test('one upstream outage is reported once across tools and pages while distinct causes remain visible', async () => {
    const session = new Session('card-outage-notices', 'chat_id') as any
    const turn = turnState('card_outage_first')
    session.currentTurn = turn
    for (let i = 0; i < 20; i++) {
      if (i === 10) turn.cardId = 'card_outage_next'
      session.onCardWriteFailure(turn, turn.cardId, 300308, {
        cardId: turn.cardId,
        operation: i % 2 ? `replaceElement tool_${i}` : 'addElement',
        elementId: `tool_${i}`,
        code: 300308,
        httpStatus: 200,
        message: `cardkit request ${i} failed`,
        apiMessage: 'Server Internal Error',
        logId: `request-${i}`,
      })
    }
    expect(sentRawTexts).toHaveLength(1)
    expect(sentRawTexts[0]).toContain('code=300308')
    expect(sentRawTexts[0]).toContain('log_id=request-0')
    expect(sentRawTexts[0]).toContain('同类错误本轮合并提示')
    for (const message of ['invalid image key', 'invalid nested component']) {
      session.onCardWriteFailure(turn, turn.cardId, 300121, {
        cardId: turn.cardId, operation: 'addElement', elementId: 'tool_21',
        code: 300121, message, apiMessage: message,
      })
    }
    expect(sentRawTexts).toHaveLength(3)
    expect(turn.rotating).toBeNull()
    // A new task must still surface a recurring outage.
    const next = turnState('card_outage_new_turn')
    session.currentTurn = next
    session.onCardWriteFailure(next, next.cardId, 300308, {
      cardId: next.cardId, operation: 'addElement', code: 300308,
      httpStatus: 200, message: 'Server Internal Error', apiMessage: 'Server Internal Error',
    })
    expect(sentRawTexts).toHaveLength(4)
  })

  test('a late failure owned by an old turn cannot rotate the current turn', () => {
    const session = new Session('stale-card-owner', 'chat_id') as any
    const oldTurn = turnState('card_old_owner')
    const currentTurn = turnState('card_current_owner')
    session.currentTurn = currentTurn
    cardkit.recordCardCreated(currentTurn.cardId, 2)

    session.onCardWriteFailure(oldTurn, oldTurn.cardId, 300305, {
      cardId: oldTurn.cardId,
      operation: 'addElement',
      code: 300305,
      message: 'component count exceeds limit',
    })

    expect(session.currentTurn).toBe(currentTurn)
    expect(currentTurn.cardId).toBe('card_current_owner')
    expect(currentTurn.rotateCount).toBe(0)
    expect(currentTurn.failureRotateCount).toBe(0)
    expect(sentCards).toHaveLength(0)
    expect(sentRawTexts).toHaveLength(0)
  })
})

describe('Session SDK-initiated bg-task resume turns', () => {
  // 2026-07-04 事故:reviewer 后台 agent 完成 → SDK 自发恢复轮(init 无用户
  // 消息)合并出终报告,但 init handler 因 pendingUserMessageCount=0 不开卡,
  // appendAssistant 无 currentTurn 直接丢字 —— 6.6KB 终报告只存在于
  // transcript,飞书全程无痕。恢复轮必须开卡;开不了卡也必须纯文本兜底。
  async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
    const t0 = Date.now()
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error('waitFor timeout')
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }

  function emitClaudeResult(proc: any): void {
    proc.lastResult = {
      cost_usd: null,
      cost_delta_usd: null,
      duration_ms: 1000,
      num_turns: 1,
      usage: null,
      subtype: 'success',
      is_error: false,
    }
    proc.emit('result', {})
  }

  function wiredClaudeSession(): { session: any; proc: any } {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.selectedProvider = 'claude'
    // Keep the fake process and the session on the same source even if another suite registered a default.
    session.selectedTokenSourceId = proc.tokenSourceId
    session.lastUserOpenId = 'ou_user'
    session.wireProc(proc)
    proc.emit('init', { session_id: 'claude-session-1' }) // boot init,无用户批次,不开卡
    return { session, proc }
  }

  test('an init already owned by an eager-open card consumes its SDK input claim without creating a later empty user turn', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.lastUserOpenId = 'ou_user'
    session.wireProc(proc)
    session.currentTurn = turnState('card_eager_user')
    session.pendingUserMessageCount = 1
    session.pendingReactionIds = new Map([['om_later_buffered', 'reaction_later']])

    proc.emit('init', { session_id: 'claude-session-1' })

    expect(session.pendingUserMessageCount).toBe(0)
    expect(session.pendingReactionIds).toEqual(new Map([['om_later_buffered', 'reaction_later']]))
    expect(session.currentBatchReactionIds.size).toBe(0)

    session.currentTurn = null
    proc.emit('bg_task_settled', { task_id: 't1', status: 'completed' })
    proc.emit('init', { session_id: 'claude-session-1' })
    await waitFor(() => session.currentTurn !== null)

    try {
      expect(session.currentTurn.trigger).toBe('bg_task_resume')
      expect(session.currentTurn.trigger).not.toBe('user_message')
    } finally {
      if (session.currentTurn) await session.closeTurnCard('测试收尾')
    }
  })

  test('defensive init owner conflict stays inside the Session and preserves the unclaimed input', () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.wireProc(proc)
    session.pendingUserMessageCount = 1
    session.pendingTurnInputs = ['still pending']
    session.beginTurnOpen = () => { throw new Error('forced owner conflict') }

    expect(() => proc.emit('init', { session_id: 'claude-session-1' })).not.toThrow()
    expect(proc.isAlive()).toBe(true)
    expect(session.pendingUserMessageCount).toBe(1)
    expect(session.pendingTurnInputs).toEqual(['still pending'])
    expect(sentCards).toHaveLength(0)
  })

  test('defensive drain owner conflict leaves the user batch and reactions queued', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.pendingMidTurnMsgs = [{
      text: 'must survive', wireText: 'must survive', userOpenId: 'ou_user', msgId: 'om_survive',
    }]
    session.pendingReactionIds = new Map([['om_survive', 'reaction_survive']])
    session.beginTurnOpen = () => { throw new Error('forced owner conflict') }

    await session.drainMidTurnAndOpen()

    expect(session.pendingMidTurnMsgs.map((msg: any) => msg.text)).toEqual(['must survive'])
    expect(session.pendingReactionIds).toEqual(new Map([['om_survive', 'reaction_survive']]))
    expect(proc.sentTexts).toEqual([])
  })

  test('settle 后的自发 init 开 bg_task_resume 卡,终报告落卡、正常收尾,按通知标签加急', async () => {
    const { session, proc } = wiredClaudeSession()
    expect(session.currentTurn).toBeNull()

    proc.emit('bg_task_settled', { task_id: 't1', status: 'completed' })
    proc.emit('init', { session_id: 'claude-session-1' }) // SDK 自发恢复轮
    await waitFor(() => session.currentTurn !== null)

    try {
      expect(session.currentTurn.trigger).toBe('bg_task_resume')
      expect(session.status).toBe('working')

      proc.emit('assistant_text', { text: '双盲 review 合并终报告\n[[notice: 已完成]]', parentToolUseId: null })
      proc.emit('assistant_block_stop', { parentToolUseId: null })
      emitClaudeResult(proc)
      await waitFor(() => session.currentTurn === null)
      // closeTurnCard 是 fire-and-forget:等收尾末尾的推送发出再断言
      await waitFor(() => urgentPushes.length > 0)

      const wroteReport = calls.some(c =>
        c.method === 'POST' &&
        /\/cards\/[^/]+\/elements$/.test(c.path) &&
        String(c.body?.elements ?? '').includes('终报告'),
      )
      expect(wroteReport).toBe(true)
      expect(session.status).toBe('idle')
      expect(urgentPushes.length).toBe(1)
      expect(sentTexts).toEqual([]) // 走了卡,不该触发纯文本兜底
    } finally {
      if (session.currentTurn) {
        session.stopFooterStatus(session.currentTurn)
        await cardkit.dispose(session.currentTurn.cardId)
      }
    }
  })

  test('Cron scheduled input arriving after an empty init opens its own card and renders the report', async () => {
    const { session, proc } = wiredClaudeSession()

    proc.emit('init', { session_id: 'claude-session-1' })
    expect(session.currentTurn).toBeNull()
    proc.emit('scheduled_turn_input', {
      text: '【CrossEX 半小时运行巡检】检查服务并汇报。',
      promptId: 'cron-prompt-1',
    })
    await waitFor(() => session.currentTurn !== null)

    try {
      expect(session.currentTurn.trigger).toBe('scheduled_wakeup')
      expect(JSON.stringify(sentCards.at(-1))).toContain('定时任务触发')
      expect(JSON.stringify(sentCards.at(-1))).not.toContain('CrossEX 半小时运行巡检')

      proc.emit('assistant_text', { text: '**巡检 10:13**：服务正常，零异常。', parentToolUseId: null })
      proc.emit('assistant_block_stop', { index: 'assistant-cron-1', parentToolUseId: null })
      emitClaudeResult(proc)
      await waitFor(() => session.currentTurn === null)
      await cardkit.flush('card_status_1')

      expect(calls.some(call =>
        call.method === 'POST' &&
        /\/cards\/[^/]+\/elements$/.test(call.path) &&
        String(call.body?.elements ?? '').includes('巡检 10:13')
      )).toBe(true)
      expect(sentTexts.some(text => text.includes('后台轮输出'))).toBe(false)
    } finally {
      if (session.currentTurn) await session.closeTurnCard('测试收尾')
    }
  })

  test('开卡窗口期先到的 assistant 文本并入新卡,不丢', async () => {
    const { session, proc } = wiredClaudeSession()

    proc.emit('bg_task_settled', { task_id: 't1', status: 'completed' })
    proc.emit('init', { session_id: 'claude-session-1' })
    // openTurnCard 还在 await sendCard/id_convert,文本已经开始流 —— 事故里
    // 55ms 后模型就开写。这些字必须并入随后落地的卡。
    proc.emit('assistant_text', { text: '窗口期先到的段落', parentToolUseId: null })
    proc.emit('assistant_block_stop', { parentToolUseId: null })
    await waitFor(() => session.currentTurn !== null)

    try {
      emitClaudeResult(proc)
      await waitFor(() => session.currentTurn === null)
      await waitFor(() => calls.some(c => c.method === 'PATCH' && c.path.includes('/settings')))

      const wrote = calls.some(c =>
        c.method === 'POST' &&
        /\/cards\/[^/]+\/elements$/.test(c.path) &&
        String(c.body?.elements ?? '').includes('窗口期先到的段落'),
      )
      expect(wrote).toBe(true)
    } finally {
      if (session.currentTurn) {
        session.stopFooterStatus(session.currentTurn)
        await cardkit.dispose(session.currentTurn.cardId)
      }
    }
  })

  test('没有 settle 的空 init 不开卡(probe/模型切换等场景不受影响)', async () => {
    const { session, proc } = wiredClaudeSession()

    proc.emit('init', { session_id: 'claude-session-1' }) // 无 settle、无用户批次
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(session.currentTurn).toBeNull()
    expect(sentCards.length).toBe(0)
  })

  test('恢复轮开卡失败(id_convert 报错)时,输出纯文本兜底不丢', async () => {
    const { session, proc } = wiredClaudeSession()
    // 让本轮 id_convert 报错 → openTurnCard 拿不到 cardId → 开卡失败。
    const base = globalThis.fetch
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/cards/id_convert')) {
        return new Response(JSON.stringify({ code: 99, msg: 'boom' }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return base(input, init)
    }) as typeof fetch

    try {
      proc.emit('bg_task_settled', { task_id: 't1', status: 'completed' })
      proc.emit('init', { session_id: 'claude-session-1' })
      // 开卡在 await 中就会失败;这些字必须仍被兜住(开卡窗口 + cardless 续窗)。
      proc.emit('assistant_text', { text: '孤儿终报告内容', parentToolUseId: null })
      proc.emit('assistant_block_stop', { parentToolUseId: null })
      await waitFor(() => session.bgResumeCardless === true || session.currentTurn !== null)
      emitClaudeResult(proc)
      await waitFor(() => sentTexts.length > 0)

      expect(sentTexts.join('\n')).toContain('孤儿终报告内容')
      expect(session.currentTurn).toBeNull()
    } finally {
      globalThis.fetch = base
    }
  })

  /** SDK 自发恢复轮开卡失败，后端这一轮继续无卡续写（bgResumeCardless）。 */
  async function cardlessResumeTurn(): Promise<{ session: any; proc: any }> {
    const { session, proc } = wiredClaudeSession()
    const convert = spyOn(cardkit, 'convertMessageToCard').mockImplementationOnce(async () => { throw new Error('id_convert failed') })
    try {
      proc.emit('bg_task_settled', { task_id: 't1', status: 'completed' })
      proc.emit('init', { session_id: 'claude-session-1' })
      await waitFor(() => session.bgResumeCardless === true && !session.openingTurn)
    } finally {
      convert.mockRestore()
    }
    return { session, proc }
  }

  test('a resume turn continuing without a card still holds new messages and cm until its result', async () => {
    const { session, proc } = await cardlessResumeTurn()
    const compact = spyOn(proc, 'compactThread')
    try {
      proc.emit('assistant_text', { text: '恢复轮正文', parentToolUseId: null })
      // cm 把它当作正在执行的 turn，不发 /compact（Claude 的 /compact 会以 priority now 打断这一轮）。
      expect(await session.runCommand('cm', 'ou_user')).toBe(true)
      expect(compact).not.toHaveBeenCalled()
      // 新消息排在这一轮后面：不另开卡、不送进后端，否则这一轮的输出混进新卡，它的 result 还会提前收掉新卡。
      await session.onUserMessage('新问题', [], 'ou_user', 'om_new')
      expect(proc.sentTexts).toEqual([])
      expect(session.currentTurn).toBeNull()
      expect(session.pendingMidTurnMsgs.map((msg: any) => msg.text)).toEqual(['新问题'])
      // 这一轮结束：正文纯文本兜底，排队的消息再开自己的卡送入。
      emitClaudeResult(proc)
      await waitFor(() => proc.sentTexts.length === 1 && session.currentTurn !== null && !session.openingTurn)
      expect(proc.sentTexts).toEqual(['新问题'])
      expect(session.currentTurn.trigger).toBe('user_message')
      expect(sentTexts.join('\n')).toContain('恢复轮正文')
    } finally {
      compact.mockRestore()
      if (session.currentTurn) await session.closeTurnCard('测试收尾')
    }
  })

  test('stop interrupts a resume turn that continues without a card', async () => {
    const { session, proc } = await cardlessResumeTurn()
    let interrupts = 0
    proc.sendInterrupt = () => { interrupts++ }
    proc.emit('assistant_text', { text: '打断前的正文', parentToolUseId: null })
    expect(await session.runCommand('stop', 'ou_user')).toBe(true)
    // 不回「当前没有正在执行的 turn」：后端这一轮确实被打断。
    expect(interrupts).toBe(1)
    expect(session.userInterrupted).toBe(true)
    expect(session.bgResumeCardless).toBe(false)
    expect(JSON.stringify(sentCards)).not.toContain('当前没有正在执行的 turn')
    expect(sentTexts.join('\n')).not.toContain('当前没有正在执行的 turn')
    expect(sentTexts.some(text => text.startsWith('🛑 已打断'))).toBe(true)
    // 打断后的尾巴与这一轮的 result 按打断丢弃，不再纯文本兜底。
    proc.emit('assistant_text', { text: '打断后的尾巴', parentToolUseId: null })
    emitClaudeResult(proc)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(sentTexts.join('\n')).not.toContain('打断前的正文')
    expect(sentTexts.join('\n')).not.toContain('打断后的尾巴')
    expect(session.userInterrupted).toBe(false)
    expect(session.status).toBe('idle')
  })

  test('用户打断后,残留的 post-interrupt 正文被丢弃,不推送 📄 兜底消息', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.wireProc(proc)
    const turn = turnState('card_live')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated('card_live', 1)

    try {
      // 模拟软停止:置 userInterrupted、封口卡片(currentTurn 置空)。
      session.userInterrupted = true
      await session.closeTurnCard('🛑 打断')
      expect(session.currentTurn).toBeNull()

      // interrupt 落地前 SDK 仍在流式:这些 delta 到达时已无卡。旧行为是
      // 静默丢弃 —— 修复后必须仍然丢弃,不能变成 📄 纯文本兜底。
      proc.emit('assistant_text', { text: '被取消的轮次尾巴', parentToolUseId: null })
      proc.emit('assistant_block_stop', { parentToolUseId: null })
      emitClaudeResult(proc)
      await new Promise(resolve => setTimeout(resolve, 30))

      expect(sentTexts.join('\n')).not.toContain('被取消的轮次尾巴')
      expect(sentTexts.some(t => t.includes('📄'))).toBe(false)
      expect(session.status).toBe('idle')
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose('card_live')
    }
  })

  test('a stop whose post-interrupt result never arrives cannot swallow the next process\'s first result', async () => {
    const session = new Session('probe-stale-interrupt', 'chat_id') as any
    const hung = new FakeAgentProc('claude', 'claude-session-hung')
    session.proc = hung
    session.selectedProvider = 'claude'
    session.wireProc(hung)
    session.initCount = 1
    session.currentTurn = turnState('card_hung')
    cardkit.recordCardCreated('card_hung', 1)

    // `stop` interrupts the turn; the hung backend never reports the interrupted result,
    // so the user escalates to `kill`.
    expect(await session.runCommand('stop', 'ou_user')).toBe(true)
    expect(session.userInterrupted).toBe(true)
    await session.stop('已终止', { announce: false })
    expect(session.userInterrupted).toBe(false)

    const next = new FakeAgentProc('claude', 'claude-session-next')
    session.proc = next
    session.wireProc(next)
    session.initCount = 1
    const turn = turnState('card_next')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated('card_next', 1)
    session.status = 'working'
    try {
      emitClaudeResult(next)
      await new Promise(resolve => setTimeout(resolve, 30))
      // The completed turn is settled instead of being left open in streaming mode.
      expect(session.currentTurn).toBeNull()
      expect(cardkit.isDisposed('card_next')).toBe(true)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose('card_next')
      session.dispose()
    }
  })

  test('an interrupt with no backend leaves no pending post-interrupt result to skip', () => {
    const session = new Session('probe-interrupt-no-proc', 'chat_id') as any
    session.userInterrupted = true
    session.interrupt()
    expect(session.userInterrupted).toBe(false)
    session.dispose()
  })

  test('result 抢在 bg-resume 开卡 await 窗口内到达:不重复兜底,卡片正常收尾,不卡在 working', async () => {
    const { session, proc } = wiredClaudeSession()

    proc.emit('bg_task_settled', { task_id: 't1', status: 'completed' })
    proc.emit('init', { session_id: 'claude-session-1' }) // 开始开卡(await sendCard/id_convert)
    proc.emit('assistant_text', { text: '短恢复轮输出', parentToolUseId: null })
    proc.emit('assistant_block_stop', { parentToolUseId: null })
    // 开卡还没落地(openingTurn 仍 true)就来 result —— 竞态窗口。
    emitClaudeResult(proc)

    await waitFor(() => session.currentTurn === null && session.openingTurn === false)
    await waitFor(() => calls.some(c => c.method === 'PATCH' && c.path.includes('/settings')))

    // 文本进了卡(不是纯文本兜底),且只出现一次。
    expect(sentTexts.some(t => t.includes('📄'))).toBe(false)
    const inCard = calls.some(c =>
      c.method === 'POST' &&
      /\/cards\/[^/]+\/elements$/.test(c.path) &&
      String(c.body?.elements ?? '').includes('短恢复轮输出'),
    )
    expect(inCard).toBe(true)
    // 卡片已收尾(有终态 settings patch),session 不卡在 working。
    expect(session.status).toBe('idle')
  })

  test('用户消息撞上 bg-resume 开卡时排队等待,不抢 owner、不重复开卡、不把后台正文塞进用户卡', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.lastUserOpenId = 'ou_user'
    session.wireProc(proc)
    proc.emit('init', { session_id: 'claude-session-1' })

    let releaseOpen!: () => void
    const gate = new Promise<void>(resolve => { releaseOpen = resolve })
    const originalConvert = cardkit.convertMessageToCard
    let openCalls = 0
    const convert = spyOn(cardkit, 'convertMessageToCard').mockImplementation(async (messageId: string) => {
      openCalls++
      if (openCalls === 1) await gate
      return originalConvert(messageId)
    })

    try {
      session.bgResumePending = 'completed'
      proc.emit('init', { session_id: 'claude-session-1' })
      await waitFor(() => openCalls === 1 && session.openingTurn)

      proc.emit('assistant_text', { text: '上一轮后台结果', parentToolUseId: null })
      proc.emit('assistant_block_stop', { index: 'assistant_bg', parentToolUseId: null })
      await session.onUserMessage('请只讲直接结论', [], 'ou_user', '')
      expect(session.pendingMidTurnMsgs.map((msg: any) => msg.text)).toEqual(['请只讲直接结论'])

      emitClaudeResult(proc)
      await new Promise(resolve => setTimeout(resolve, 10))
      // result handler 只能等待既有 bg-resume owner；不能 beginTurnOpen 覆盖它，
      // 更不能让两条 openTurnCard 协程同时创建主卡。
      expect(openCalls).toBe(1)

      releaseOpen()
      await waitFor(() => session.currentTurn?.trigger === 'user_message' && !session.openingTurn)
      const userCardId = session.currentTurn.cardId
      await cardkit.flush(userCardId)

      expect(proc.sentTexts).toEqual(["请只讲直接结论"])
      expect(sentTexts.some(text => text.includes('后台轮输出'))).toBe(false)
      expect(calls.some(call =>
        call.path === `/cards/${userCardId}/elements` &&
        String(call.body?.elements ?? '').includes('上一轮后台结果')
      )).toBe(false)
      expect(calls.some(call =>
        call.method === 'POST' &&
        /\/cards\/[^/]+\/elements$/.test(call.path) &&
        String(call.body?.elements ?? '').includes('上一轮后台结果')
      )).toBe(true)
    } finally {
      releaseOpen()
      if (session.currentTurn) await session.closeTurnCard('测试收尾')
      convert.mockRestore()
    }
  })

  test('切换 provider 停旧进程时清掉 bgResumePending,新进程 boot init 不误开恢复卡', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.selectedProvider = 'codex' // 与 proc.provider 不一致 → 视为 idle mismatched
    session.bgResumePending = 'completed'

    await session.stopIdleMismatchedProcess()

    expect(session.bgResumePending).toBe(false)
    expect(session.proc).toBeNull()
  })

  test('非开卡/非恢复窗口的游离正文被丢弃,不进孤儿缓冲', () => {
    const session = new Session('probe', 'chat_id') as any
    // 无 currentTurn、无 openingTurn、无 bgResumeCardless:任何游离 delta 都该丢。
    session.appendAssistant('进程 kill 窗口的残字')
    session.finalizeCurrentAssistantSegment()

    expect(session.orphanAssistantSegments).toEqual([])
    expect(session.orphanAssistantCurrent).toBe('')
  })

  function gateCardOpen(): { release: () => void; converting: () => boolean; restore: () => void } {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const originalConvert = cardkit.convertMessageToCard
    let converting = false
    const convert = spyOn(cardkit, 'convertMessageToCard').mockImplementation(async (messageId: string) => {
      converting = true
      await gate
      return originalConvert(messageId)
    })
    let restored = false
    const restore = (): void => {
      if (!restored) convert.mockRestore()
      restored = true
      release()
    }
    return { release, converting: () => converting, restore }
  }

  test('stop while a resume turn card is still opening interrupts that turn and closes the card as 打断', async () => {
    const { session, proc } = wiredClaudeSession()
    let interrupts = 0
    proc.sendInterrupt = () => { interrupts++ }
    const open = gateCardOpen()
    try {
      proc.emit('bg_task_settled', { task_id: 't1', status: 'completed' })
      proc.emit('init', { session_id: 'claude-session-1' }) // SDK 自发恢复轮，开始开卡
      await waitFor(() => open.converting() && session.openingTurn)
      expect(session.currentTurn).toBeNull()
      expect(await session.runCommand('stop', 'ou_user')).toBe(true)
      // 后端已开始的这一轮被中断，不回「当前没有正在执行的 turn」。
      expect(interrupts).toBe(1)
      expect(session.userInterrupted).toBe(true)
      expect(JSON.stringify(sentCards)).not.toContain('当前没有正在执行的 turn')
      open.release()
      await waitFor(() => !session.openingTurn && session.currentTurn === null)
      expect(calls.some(call => JSON.stringify(call.body ?? '').includes('🛑 打断'))).toBe(true)
      // 打断后的 result 按打断丢弃，不会再收尾成 ✅，也不推送。
      emitClaudeResult(proc)
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(session.userInterrupted).toBe(false)
      expect(session.status).toBe('idle')
      expect(urgentPushes).toEqual([])
    } finally {
      open.restore()
      session.dispose()
    }
  })

  test('stop while a queued batch card is still opening keeps that batch from reaching the backend', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'codex-thread') as any
    session.proc = proc
    session.selectedProvider = 'codex'
    session.wireProc(proc)
    session.initCount = 1
    session.status = 'idle'
    session.pendingMidTurnMsgs = [{ text: '排队的消息', wireText: '排队的消息', userOpenId: 'ou_user', msgId: 'om_queued' }]
    session.pendingReactionIds = new Map([['om_queued', 'reaction_queued']])
    const open = gateCardOpen()
    const drain = session.drainMidTurnAndOpen()
    try {
      // 上一轮收尾后接着为排队消息开卡，卡片还没落地时用户发 stop。
      await waitFor(() => open.converting() && session.openingTurn)
      expect(await session.runCommand('stop', 'ou_user')).toBe(true)
      expect(JSON.stringify(sentCards)).not.toContain('当前没有正在执行的 turn')
      open.release()
      await drain
      // 这批消息没有送进后端，卡片以「🛑 打断」收尾，等待表情换成取消标记，进程保持就绪。
      expect(proc.sentTexts).toEqual([])
      expect(calls.some(call => JSON.stringify(call.body ?? '').includes('🛑 打断'))).toBe(true)
      expect(deletedReactions).toContainEqual(['om_queued', 'reaction_queued'])
      expect(session.currentTurn).toBeNull()
      expect(session.userInterrupted).toBe(false)
      expect(session.status).toBe('idle')
      expect(proc.isAlive()).toBe(true)
    } finally {
      open.restore()
      session.dispose()
    }
  })

  test('stop while a ⏰ wake-up card is still opening interrupts that turn and the next turn still closes', async () => {
    const { session, proc } = wiredClaudeSession()
    let interrupts = 0
    proc.sendInterrupt = () => { interrupts++ }
    const open = gateCardOpen()
    try {
      proc.emit('scheduled_turn_input', { text: 'cron tick', promptId: 'p1' }) // ⏰ 唤醒，开始开卡
      await waitFor(() => open.converting() && session.openingTurn)
      expect(await session.runCommand('stop', 'ou_user')).toBe(true)
      expect(interrupts).toBe(1)
      expect(JSON.stringify(sentCards)).not.toContain('当前没有正在执行的 turn')
      open.release()
      await waitFor(() => !session.openingTurn && session.currentTurn === null)
      expect(calls.some(call => JSON.stringify(call.body ?? '').includes('🛑 打断'))).toBe(true)
      emitClaudeResult(proc) // 打断后的 result 按打断丢弃
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(session.userInterrupted).toBe(false)
      expect(urgentPushes).toEqual([])
      // 下一条消息照常开卡、收尾并按标签推送：打断标记没有吞掉它的 result。
      open.restore()
      await session.onUserMessage('下一条', [], 'ou_user', 'om_next')
      expect(session.proc).toBe(proc)
      await waitFor(() => session.currentTurn !== null)
      proc.emit('assistant_text', { text: '[[notice: 已完成]]', parentToolUseId: null })
      emitClaudeResult(proc)
      await waitFor(() => session.currentTurn === null && urgentPushes.length === 1)
      expect(urgentPushes).toHaveLength(1)
    } finally {
      open.restore()
      session.dispose()
    }
  })

  test('stop while an init-opened queued batch card is still opening cancels its reaction and drops the interrupted result', async () => {
    const { session, proc } = wiredClaudeSession()
    let interrupts = 0
    proc.sendInterrupt = () => { interrupts++ }
    session.pendingUserMessageCount = 1
    session.pendingReactionIds = new Map([['om_queued', 'reaction_queued']])
    const open = gateCardOpen()
    try {
      proc.emit('init', { session_id: 'claude-session-1' }) // SDK 取走排队消息开新一轮，开始开卡
      await waitFor(() => open.converting() && session.openingTurn)
      expect(await session.runCommand('stop', 'ou_user')).toBe(true)
      expect(interrupts).toBe(1)
      emitClaudeResult(proc) // 打断后的 result 抢在卡片落地前到达
      open.release()
      await waitFor(() => !session.openingTurn && session.currentTurn === null)
      await new Promise(resolve => setTimeout(resolve, 20))
      // 等待表情换成取消标记，卡片以「🛑 打断」收尾，result 按打断丢弃、不推送。
      expect(deletedReactions).toContainEqual(['om_queued', 'reaction_queued'])
      expect(addedReactions).toContainEqual(['om_queued', 'CrossMark'])
      expect(calls.some(call => JSON.stringify(call.body ?? '').includes('🛑 打断'))).toBe(true)
      expect(session.userInterrupted).toBe(false)
      expect(session.status).toBe('idle')
      expect(urgentPushes).toEqual([])
    } finally {
      open.restore()
      session.dispose()
    }
  })

  /** 真的 ClaudeAgentProcess，已跑完过一轮、处于空闲；之后的原生消息由用例按真实 Claude Code 的顺序喂入。 */
  function idleNativeClaude() {
    const session = new Session('self-started', 'chat_id') as any
    const proc = new ClaudeAgentProcess({ workDir: session.workDir, effort: 'high' }) as any
    proc.started = true
    proc.requestNativeInterrupt = () => { native.interrupts++ }
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = null
    session.lastUserOpenId = 'ou_user'
    session.wireProc(proc)
    const feed = (message: object): void => proc.handleMessage({ session_id: 'claude-self-started', ...message })
    const native = {
      interrupts: 0,
      init: () => feed({ type: 'system', subtype: 'init' }),
      say: (text: string) => feed({ type: 'assistant', uuid: text, message: { content: [{ type: 'text', text }] } }),
      tool: (id: string) => {
        feed({ type: 'assistant', uuid: id, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: `# desc: 核对结果 ${id}\nls` } }] } })
        feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })
      },
      lifecycle: (state: string, uuid: string, extra: object = {}) => feed({ type: 'command_lifecycle', state, command_uuid: uuid, ...extra }),
      result: (extra: object = {}) => feed({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 }, ...extra }),
      /** 原生读到这条输入。`now` 当场中断正在跑的一轮，那一轮以出错的 result 结束；`next` 等它让出空隙。 */
      take: async () => {
        const { value } = await proc.input.next()
        if (value.priority === 'now' && proc.sdkTurnOpen) {
          native.result({ subtype: 'error_during_execution', is_error: true, origin: WAKE, errors: ['[ede_diagnostic] aborted'] })
        }
        return value
      },
    }
    native.init()
    native.result()
    return { session, proc, native, settled: () => waitFor(() => !session.currentTurn && !session.openingTurn && !session.turnCloseInflight.size) }
  }
  const WAKE = { kind: 'task-notification' }

  test('a user message in a turn Claude started by itself waits for it and both replies stay on the message card', async () => {
    const { session, native, settled } = idleNativeClaude()
    native.init() // 另一个会话的消息、后台通知等让 Claude 自己开始一轮，还没有输出
    expect(sentCards).toEqual([])
    await session.onUserMessage('还没发完吗？', [], 'ou_user', 'om_ask')
    const input = await native.take()
    native.say('另一个会话的消息已处理。') // 这一轮没有工具空隙，结束后原生为用户的消息另起一轮
    native.result({ origin: WAKE })
    native.lifecycle('started', input.uuid)
    native.init()
    native.say('已经发完了。')
    native.result({ user_message_uuids: [input.uuid] })
    native.lifecycle('completed', input.uuid)
    await settled()
    expect(urgentPushes).toEqual([])
    expect(sentCards).toHaveLength(1)
    expect(JSON.stringify(sentCards[0])).toContain('📥 收到 (1) #1')
    const written = JSON.stringify(calls)
    expect(written).toContain('另一个会话的消息已处理。')
    expect(written).toContain('已经发完了。')
    expect(written).not.toContain('⚠️')
    expect(input.message.content).toEqual([{ type: 'text', text: noted('还没发完吗？') }])
  })

  test('a user message folded into a self-started turn leaves no claim for the next one', async () => {
    const { session, native, settled } = idleNativeClaude()
    native.init()
    await session.onUserMessage('还没发完吗？', [], 'ou_user', 'om_ask')
    const input = await native.take()
    native.tool('toolu_check') // 工具空隙：原生把消息并入这一轮，不再有新的 init
    native.lifecycle('started', input.uuid)
    native.say('已经发完了。')
    native.lifecycle('completed', input.uuid)
    native.result({ origin: WAKE, user_message_uuids: [input.uuid] })
    await settled()
    expect(sentCards).toHaveLength(1)
    expect(JSON.stringify(calls)).toContain('核对结果 toolu_check')
    expect(urgentPushes).toEqual([])
    native.init()
    native.say('又一条通知')
    await waitFor(() => !!session.currentTurn)
    expect(session.currentTurn.trigger).toBe('bg_task_resume')
    native.result({ origin: WAKE })
    await settled()
  })

  for (const wakeup of [false, true]) {
    test(`a ${wakeup ? 'scheduled' : 'background'} turn that starts while the message card is opening keeps its tools and question`, async () => {
      const { session, proc, native, settled } = idleNativeClaude()
      const open = gateCardOpen()
      try {
        const sending = session.onUserMessage('还没发完吗？', [], 'ou_user', 'om_ask')
        await waitFor(() => open.converting())
        if (wakeup) native.lifecycle('started', 'wakeup-1', { wakeup_source: 'schedule_wakeup' })
        native.init()
        native.tool('toolu_check')
        const decision = proc.canUseTool('AskUserQuestion', { questions: [
          { question: '要发布吗？', header: '发布', multiSelect: false, options: [{ label: '发', description: '' }, { label: '不发', description: '' }] },
        ] }, { signal: new AbortController().signal, toolUseID: 'toolu_ask' })
        open.release()
        await sending
        const input = await native.take()
        await waitFor(() => session.pendingAsks.size === 1) // 没有卡片时提问会被直接拒绝
        expect(await session.onAskAnswer('toolu_ask', 0, 0, 'ou_user')).toBe(true)
        expect((await decision).behavior).toBe('allow')
        native.lifecycle('started', input.uuid)
        native.say('已经发完了。')
        native.result({ origin: WAKE, user_message_uuids: [input.uuid] })
        await settled()
        expect(sentCards).toHaveLength(1)
        expect(JSON.stringify(sentCards[0])).toContain('📥 收到 (1) #1')
        expect(JSON.stringify(calls)).toContain('核对结果 toolu_check')
      } finally { open.restore() }
    })
  }

  test('a self-started turn that ends before the message card lands does not close it', async () => {
    const { session, native, settled } = idleNativeClaude()
    const open = gateCardOpen()
    try {
      native.init()
      const sending = session.onUserMessage('还没发完吗？', [], 'ou_user', 'om_ask')
      await waitFor(() => open.converting())
      native.tool('toolu_check')
      native.say('另一个会话的消息已处理。')
      native.result({ origin: WAKE })
      open.release()
      await sending
      expect((await native.take()).priority).toBe('now') // 原生已空闲，照常发送
      expect(session.currentTurn?.trigger).toBe('user_message')
      native.init()
      native.say('已经发完了。')
      native.result()
      await settled()
      expect(sentCards).toHaveLength(1)
      const written = JSON.stringify(calls)
      for (const text of ['核对结果 toolu_check', '另一个会话的消息已处理。', '已经发完了。']) expect(written).toContain(text)
      expect(urgentPushes).toEqual([])
    } finally { open.restore() }
  })

  test('a second message right behind the first one also reaches the self-started turn', async () => {
    const { session, proc, native, settled } = idleNativeClaude()
    native.init()
    await session.onUserMessage('还没发完吗？', [], 'ou_user', 'om_ask')
    await session.onUserMessage('日志也发我。', [], 'ou_user', 'om_log')
    await session.steeringSend
    expect(proc.input.size).toBe(2)
    const inputs = [await native.take(), await native.take()]
    native.tool('toolu_check')
    for (const input of inputs) native.lifecycle('started', input.uuid)
    native.say('已经发完了，日志在这里。')
    await waitFor(() => !session.steeringBoundary)
    native.result({ origin: WAKE, user_message_uuids: inputs.map(input => input.uuid) })
    await settled()
    expect(sentCards).toHaveLength(2)
    expect(JSON.stringify(sentCards[1])).toContain('📥 追加 (1) #1')
    expect(deletedReactions).toEqual([['om_log', 'reaction_1']])
    expect(sentRawTexts).toEqual([])
    expect(urgentPushes).toEqual([])
  })

  test('a self-started turn keeps its own card when the message card cannot be created', async () => {
    const { session, proc, native, settled } = idleNativeClaude()
    const convert = spyOn(cardkit, 'convertMessageToCard').mockRejectedValueOnce(new Error('id_convert failed'))
    try {
      native.init()
      await session.onUserMessage('还没发完吗？', [], 'ou_user', 'om_ask')
      expect(sentRawTexts.join()).toContain('你这条消息尚未送给 Claude，请稍后重发')
      expect(proc.input.size).toBe(0)
      native.say('另一个会话的消息已处理。')
      await waitFor(() => !!session.currentTurn)
      expect(session.currentTurn.trigger).toBe('bg_task_resume')
      native.result({ origin: WAKE })
      await settled()
      expect(JSON.stringify(calls)).toContain('另一个会话的消息已处理。')
    } finally { convert.mockRestore() }
  })

  test('stop after joining a self-started turn interrupts it, and the next message is not held back by its result', async () => {
    const { session, native, settled } = idleNativeClaude()
    native.init()
    await session.onUserMessage('还没发完吗？', [], 'ou_user', 'om_ask')
    await native.take()
    expect(await session.runCommand('stop', 'ou_user')).toBe(true)
    expect(native.interrupts).toBe(1)
    await settled()
    native.init() // 打断前已经发出的 init 晚到；被打断那一轮的 result 还没来
    await session.onUserMessage('换个问题', [], 'ou_user', 'om_next')
    expect((await native.take()).priority).toBe('now')
    expect(session.currentTurn?.trigger).toBe('user_message')
    native.init()
    native.say('新的回答')
    native.result()
    await settled()
    expect(sentCards).toHaveLength(2)
    expect(JSON.stringify(calls)).toContain('🛑 打断')
    expect(urgentPushes).toEqual([])
  })

  test('stop while a queued message card is opening also stops the turn Claude started meanwhile', async () => {
    const { session, proc, native, settled } = idleNativeClaude()
    session.pendingMidTurnMsgs = [{ text: '排队的消息', wireText: '排队的消息', userOpenId: 'ou_user', msgId: 'om_queued' }]
    const open = gateCardOpen()
    try {
      const drain = session.drainMidTurnAndOpen()
      await waitFor(() => open.converting())
      native.init()
      expect(await session.runCommand('stop', 'ou_user')).toBe(true)
      expect(native.interrupts).toBe(1)
      native.result({ subtype: 'error_during_execution', is_error: true, origin: WAKE })
      open.release()
      await drain
      await settled()
      expect(proc.input.size).toBe(0)
      expect(JSON.stringify(calls)).toContain('🛑 打断')
      expect(session.userInterrupted).toBe(false)
      expect(urgentPushes).toEqual([])
    } finally { open.restore() }
  })

  /** 续接后的进程：上个进程留下没跑完的后台命令，原生先用一个空轮（不调模型）报告它，再处理已经送入的消息。 */
  function resumedClaude() {
    const session = new Session('resumed', 'chat_id') as any
    const proc = new ClaudeAgentProcess({ workDir: session.workDir, effort: 'high' }) as any
    proc.started = true
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = null
    session.wireProc(proc)
    const native = (message: object) => proc.handleMessage({ session_id: 'claude-resumed', ...message })
    const finish = async (reply: string) => {
      native({ type: 'system', subtype: 'task_notification', task_id: 'lost', status: 'stopped', reason: 'unfinished_at_resume' })
      native({ type: 'system', subtype: 'init' })
      native({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, origin: WAKE })
      native({ type: 'system', subtype: 'init' })
      native({ type: 'assistant', uuid: 'reply', message: { content: [{ type: 'text', text: reply }] } })
      native({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 } })
      await waitFor(() => sentCards.length > 0 && !session.currentTurn && !session.openingTurn && !session.turnCloseInflight.size)
    }
    return { session, proc, finish }
  }

  test('the first message after a resume keeps its card when Claude reports tasks lost with the old process', async () => {
    const { session, proc, finish } = resumedClaude()
    await session.onUserMessage('继续', [], 'ou_user', 'om_continue')
    expect(proc.input.size).toBe(1)
    await finish('接着做完了。')
    expect(sentCards).toHaveLength(1)
    expect(JSON.stringify(sentCards[0])).toContain('📥 收到 (1) #1')
    expect(JSON.stringify(calls)).toContain('接着做完了。')
  })

  test('a message sent right after stopping the first one of a resume still ends its card', async () => {
    const { session, proc, finish } = resumedClaude()
    proc.requestNativeInterrupt = () => {}
    // 冷启动的第一条消息先开卡再送入；停止时它还在原生的队列里，取消后没有自己的 result。
    await session.openTurnCard(session.beginTurnOpen(), 'ou_user')
    await session.sendClaimedUserText(proc, '继续')
    session.releaseTurnOpen(session.openingTurnOwner)
    session.status = 'working'
    expect(await session.runCommand('stop', 'ou_user')).toBe(true)
    expect(session.userInterrupted).toBe(true)
    await session.onUserMessage('换个做法', [], 'ou_user', 'om_other')
    await finish('换好了。')
    expect(sentCards).toHaveLength(2)
    expect(JSON.stringify(calls)).toContain('换好了。')
    expect(session.userInterrupted).toBe(false)
  })

  test('a self-started turn that really fails still pushes on the message card', async () => {
    const { session, native, settled } = idleNativeClaude()
    native.init()
    await session.onUserMessage('还没发完吗？', [], 'ou_user', 'om_ask')
    const input = await native.take()
    const messageId = session.currentTurn.messageId
    native.result({ is_error: true, result: 'API Error: 500', origin: WAKE })
    native.lifecycle('started', input.uuid)
    native.init()
    native.say('已经发完了。')
    native.result({ user_message_uuids: [input.uuid] })
    await settled()
    expect(sentCards).toHaveLength(1)
    expect(JSON.stringify(calls)).toContain('⚠️ Claude API Error: 500')
    expect(urgentPushes).toEqual([[messageId, ['ou_user']]])
  })
})

describe('Session claude subagent tool calls stay off the main card', () => {
  // 2026-08-18 对齐 codex 侧 isSubagentThread 分流(cf41941):claude 子 agent 的
  // 工具调用按 parent_tool_use_id 归属后台 task,只累积 steps,不上主卡面板 ——
  // 主卡只承载主 agent,多 agent 时面板数不爆表。
  test('子 agent tool_use/tool_result 只进 bg steps,不 addTool/completeTool', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.wireProc(proc)
    session.currentTurn = turnState('card_subagent_iso')
    cardkit.recordCardCreated('card_subagent_iso', 1)

    try {
      // 主线程 Task tool_use 触发子 agent → bg task 建立(toolUseId 关联)
      proc.emit('tool_use', { id: 'task_main_1', name: 'Task', input: { description: 'review' }, parentToolUseId: null })
      proc.emit('bg_task_started', { task_id: 't1', tool_use_id: 'task_main_1', description: 'review' })
      // 子 agent 内的工具调用:parentToolUseId 指向主线程 Task
      proc.emit('tool_use', { id: 'sub_read_1', name: 'Read', input: { file_path: '/tmp/a.ts' }, parentToolUseId: 'task_main_1' })
      proc.emit('tool_result', { tool_use_id: 'sub_read_1', content: 'file body', is_error: false, parentToolUseId: 'task_main_1' })

      // steps 已累积(含结果回填)
      const t1 = session.backgroundTasks.concat(session.pendingBgTasks).find((t: any) => t.id === 't1')
      expect(t1).toBeDefined()
      expect(t1.steps.length).toBe(1)
      expect(t1.steps[0].tool).toBe('Read')
      expect(t1.steps[0].brief).toContain('→ 已读取')
      expect(t1.steps[0].brief).not.toContain('file body')
      // 主卡 toolByUseId 不含子 agent 工具 —— 没走 addTool/completeTool
      expect(session.currentTurn.toolByUseId.has('sub_read_1')).toBe(false)
      // 启动工具也归入后台面板，SDK task id 回填后仍然只有一项。
      expect(session.currentTurn.toolByUseId.has('task_main_1')).toBe(false)
      expect(session.backgroundTasks).toHaveLength(1)
      await cardkit.flush('card_subagent_iso')
    } finally {
      session.stopFooterStatus(session.currentTurn)
      await session.resetBackgroundTasks()
      await session.agentCards.closeChat('chat_id')
      await cardkit.dispose('card_subagent_iso')
    }
  })

  test('DSH 子工具返回内容块时不抛异常，也不写入主对话卡', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('dsh', 'dsh-session')
    session.proc = proc
    session.wireProc(proc)
    session.currentTurn = turnState('card_dsh_child_blocks')
    cardkit.recordCardCreated('card_dsh_child_blocks', 1)
    try {
      proc.emit('bg_task_started', { task_id: 'child', tool_use_id: 'child', description: 'DSH child', task_type: 'agent' })
      proc.emit('tool_use', { id: 'child-bash', name: 'Bash', input: { command: 'echo child' }, parentToolUseId: 'child' })
      expect(() => proc.emit('tool_result', { tool_use_id: 'child-bash', content: [{ type: 'text', text: 'started background job bash-1' }],
        is_error: false, parentToolUseId: 'child' })).not.toThrow()
      const child = [...session.backgroundTasks, ...session.pendingBgTasks].find((entry: any) => entry.id === 'child')
      expect(child.steps[0].brief).toContain('started background job bash-1')
      expect(session.currentTurn.toolByUseId.has('child-bash')).toBe(false)
      expect(proc.isAlive()).toBe(true)
    } finally {
      session.stopFooterStatus(session.currentTurn)
      await session.resetBackgroundTasks()
      await session.agentCards.closeChat('chat_id')
      await cardkit.dispose('card_dsh_child_blocks')
    }
  })

  test('子 agent assistant text/block_stop 不进入主卡,主 agent 正文仍正常渲染', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.wireProc(proc)
    session.currentTurn = turnState('card_subagent_text_iso')
    cardkit.recordCardCreated('card_subagent_text_iso', 1)

    try {
      proc.emit('assistant_text', {
        text: '我将并行开展多轮搜索来收集证据。',
        parentToolUseId: 'task_main_1',
      })
      proc.emit('assistant_block_stop', {
        index: 'assistant_child_1',
        parentToolUseId: 'task_main_1',
      })

      expect(session.currentTurn.assistantSegmentCount).toBe(0)
      expect(session.currentTurn.segmentTexts.size).toBe(0)

      proc.emit('assistant_text', { text: '这是主 Agent 的结论。', parentToolUseId: null })
      proc.emit('assistant_block_stop', { index: 'assistant_main_1', parentToolUseId: null })
      await cardkit.flush('card_subagent_text_iso')

      expect(session.currentTurn.assistantSegmentCount).toBe(1)
      expect([...session.currentTurn.segmentTexts.values()]).toEqual(['这是主 Agent 的结论。'])
      expect(calls.some(call =>
        call.method === 'POST' &&
        call.path === '/cards/card_subagent_text_iso/elements' &&
        String(call.body?.elements ?? '').includes('我将并行开展多轮搜索')
      )).toBe(false)
    } finally {
      session.stopFooterStatus(session.currentTurn)
      await cardkit.dispose('card_subagent_text_iso')
    }
  })

  test('parentToolUseId 无归属 task 的 tool_use(如合成 AskUserQuestion)仍走主卡', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.wireProc(proc)
    session.currentTurn = turnState('card_subagent_orphan')
    cardkit.recordCardCreated('card_subagent_orphan', 1)

    try {
      proc.emit('tool_use', { id: 'orphan_1', name: 'Bash', input: { command: 'echo hi' }, parentToolUseId: 'unknown_parent' })
      expect(session.currentTurn.toolByUseId.has('orphan_1')).toBe(true)
      await cardkit.flush('card_subagent_orphan')
    } finally {
      session.stopFooterStatus(session.currentTurn)
      await cardkit.dispose('card_subagent_orphan')
    }
  })
})

describe('Session usage cache cross-backend isolation', () => {
  test('a completed card retains the successful account cache when the latest query failed and the process exited', async () => {
    const { bindProcessCodexAccount } = await import('./codex-accounts')
    const accountId = 'closed-footer-cache'
    const session = new Session('closed-footer-cache', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'quota-session')
    bindProcessCodexAccount(proc, accountId)
    session.proc = proc
    session.selectedTokenSourceId = null
    const turn = { ...turnState('card_closed_footer_cache'), provider: 'codex', model: 'shared-model', effort: 'high', userOpenId: '' }
    session.currentTurn = turn
    session.lastTurnUsage = { input_tokens: 100, output_tokens: 10, total_tokens: 110 }
    cardkit.recordCardCreated(turn.cardId, 1)
    let quotaNow = Date.now()
    const quotaClock = spyOn(Date, 'now').mockImplementation(() => quotaNow)
    try {
      await refreshUsageFromConnection(async () => ({ rateLimits: {
        primary: { usedPercent: 12, windowDurationMins: 300 },
        secondary: { usedPercent: 34, windowDurationMins: 10080 },
        credits: { hasCredits: true, unlimited: false, balance: '62500' },
      } }), accountId)
      quotaNow += 60_000
      await refreshUsageFromConnection(async () => { throw new Error('quota read failed') }, accountId)
      expect(peekUsage(accountId)).toBeTruthy()
      proc.alive = false
      await session.closeTurnCard(undefined, { hasFreshResult: true })
      const footer = calls.find(call => call.method === 'PUT' && call.path === `/cards/${turn.cardId}/elements/footer`)
      const content = JSON.parse(footer?.body.element ?? '{}').content as string
      expect(content).toContain('12%·[34%]')
      expect(content).toContain('积分 62.5k')
      expect(content).not.toContain('缓存')
      expect(content).not.toContain('刷新失败')
      expect(content).not.toContain('MISS')
    } finally {
      quotaClock.mockRestore()
      invalidateCodexUsage(accountId)
      proc.emit('exit')
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test('claude 的 rate_limit_event payload 不触碰 codex 用量缓存', async () => {
    // 用 read 端点形状经真实 cache 写入路径(refresh)播种缓存(模块级单例)。
    const seeded = await refreshUsageFromConnection(async () => ({
      rateLimits: {
        limitId: 'codex', planType: 'plus',
        primary: { usedPercent: 42, resetsAt: 1_700_000_000, windowDurationMins: 300 },
        secondary: null,
      },
    }))
    expect(seeded?.state).toBe('ok')

    const session = new Session('probe', 'chat_id') as any
    const claudeProc = new FakeAgentProc('claude')
    session.wireProc(claudeProc)
    // claude 的 rate_limit_info 形状(无 planType/primary/secondary):truthy 但
    // 与 codex 完全不同。新架构下通知一律不写 cache(rolling limitId 不可信),
    // claude 事件更不能。
    claudeProc.emit('rate_limits_updated', { status: 'allowed', unified_status: 'allowed' })

    // 缓存对象必须原封不动(恒等,而非结构相等)。
    expect(peekUsage()).toBe(seeded)
  })

  test('codex 的 rate_limits_updated 不直接写缓存(权威在 read 端点)', () => {
    const session = new Session('probe', 'chat_id') as any
    const codexProc = new FakeAgentProc('codex')
    session.wireProc(codexProc)
    codexProc.emit('rate_limits_updated', {
      planType: 'pro',
      primary: { usedPercent: 7, resetsAt: 1_700_000_000, windowDurationMins: 300 },
    })

    // Rolling payloads are not authoritative; the live reader uses them only
    // as a signal to reread the complete account snapshot on its connection.
    const snap = peekUsage() as any
    expect(snap?.fiveHour?.percent).not.toBe(7)
  })

  for (const relogin of [false, true]) {
    test(`Codex final footer waits for live quota and preserves its captured login generation (relogin=${relogin})`, async () => {
      const liveUsage = await import('./codex-live-usage')
      const { bindProcessCodexAccount } = await import('./codex-accounts')
      const { captureCodexUsageCache } = await import('./usage')
      invalidateCodexUsage('default')
      const raw = (percent: number) => ({ rateLimits: { primary: {
        usedPercent: percent, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600,
      } } })
      await refreshUsageFromConnection(async () => raw(10))
      const captured = captureCodexUsageCache('default')
      const session = new Session('live-footer', 'chat_id') as any
      const proc = new FakeAgentProc('codex', 'live-footer', 'codex-sub')
      bindProcessCodexAccount(proc, 'default')
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const wait = spyOn(liveUsage, 'waitForLiveCodexUsage').mockImplementation(async account => {
        expect(account).toBe('default')
        await gate
        await refreshUsageFromConnection(async () => raw(27), account, { force: true })
      })
      try {
        let settled = false
        const pending = session.footerUsageSuffix('codex', proc, null, undefined, captured, 'model')
          .then((value: string) => { settled = true; return value })
        await Promise.resolve()
        expect(settled).toBe(false)
        expect(wait).toHaveBeenCalledTimes(1)
        if (relogin) invalidateCodexUsage('default')
        release()
        const suffix = await pending
        expect(suffix).toContain(relogin ? '额度 MISS' : '27%')
        expect(suffix).not.toContain('10%')
        await proc.kill()
        await session.footerUsageSuffix('codex', proc, null, undefined, captured, 'model')
        expect(wait).toHaveBeenCalledTimes(1)
      } finally {
        release(); wait.mockRestore(); await proc.kill(); session.dispose(); invalidateCodexUsage('default')
      }
    })
  }

  test('额度后缀保留原紧凑倒计时与百分比格式，缺失值显示 MISS', () => {
    const session = new Session('probe', 'chat_id') as any
    const h = (ms: number) => new Date(Date.now() + ms)
    // 5h 额度距重置 4.1h、已用 7%;周额度距重置 6.9d、已用 17%。
    const fiveHour = { percent: 7, resetsAt: h(4.1 * 3600_000) }
    const weekly = { percent: 17, resetsAt: h(6.9 * 24 * 3600_000) }
    expect(session.fmtDualWindowSuffix(fiveHour, weekly)).toBe('  |  4.1h·7%·[6.9d·17%]')
    expect(session.fmtDualWindowSuffix(fiveHour, null)).toBe('  |  4.1h·7%')
    expect(session.fmtDualWindowSuffix({ percent: null, resetsAt: h(3600_000) }, weekly)).toBe('  |  MISS·[6.9d·17%]')
    expect(session.fmtDualWindowSuffix(null, weekly)).toBe('  |  [6.9d·17%]')
    expect(session.fmtDualWindowSuffix({ percent: 7, resetsAt: new Date(Date.now() - 1000) }, weekly)).toBe('  |  7%·[6.9d·17%]')
    expect(session.fmtDualWindowSuffix(null, null)).toBe('  |  额度 MISS')
  })

  test('Claude 的 hi 展示本账号全部窗口，footer 按当前模型选择周额度并保留 5h', async () => {
    const { claudeUsageSnapshot } = await import('./claude-usage')
    const accountUsage = await import('./account-usage')
    const session = new Session('claude-quota', 'chat_id') as any
    let snapshot = claudeUsageSnapshot({ subscription_type: 'max', rate_limits_available: true, rate_limits: {
      five_hour: { utilization: 7, resets_at: new Date(Date.now() + 4.1 * 3600_000).toISOString() },
      seven_day: { utilization: 17, resets_at: new Date(Date.now() + 6.9 * 86400_000).toISOString() },
      model_scoped: [{ display_name: 'Fable', utilization: 42, resets_at: null }],
    } })
    const source: any = { id: 'claude-sub', kind: 'claude-subscription', agent: 'claude', enabled: true, models: [], defaultModel: 'opus',
      readUsage: async () => snapshot }
    // Each account is its own view; hi must pick the one the live process is bound to.
    const views: string[] = []
    source.forAccount = (account: string) => {
      views.push(account)
      return { ...source, usageAccount: { id: `claude:${account}`, label: `Claude·${account === 'default' ? '默认' : account}` } }
    }
    const previousSources = listTokenSources()
    resetTokenSourceRegistry()
    registerTokenSource(source)
    session.selectedTokenSourceId = source.id
    session.currentTokenSource = () => source
    // The live process runs on the default Claude account; hi reads only that account's view.
    const proc = { isAlive: () => true, provider: 'claude', tokenSourceId: source.id }
    const { bindProcessClaudeAccount } = await import('./claude-accounts')
    bindProcessClaudeAccount(proc as any, 'default')
    session.proc = proc
    session.status = 'idle'
    const replaceSpy = spyOn(cardkit, 'replaceElementChecked').mockResolvedValue(true)
    // The group panel never reads every account; that is the 1:1 panel's job.
    const readAllSpy = spyOn(accountUsage, 'readAllAccountUsage').mockImplementation(async () => { throw new Error('read all accounts') })
    const bar = (cells: number) => `<font color='green'>${'▰'.repeat(cells)}${'▱'.repeat(6 - cells)}</font>`
    const grey = (text: string) => `<font color='grey'>${text}</font>`
    const content = () => (replaceSpy.mock.calls.at(-1)?.[2] as any).elements[0].content
    try {
      expect((await session.buildConsoleOpts()).account).toEqual({ id: 'claude:default', label: 'Claude·默认', usage: snapshot })
      expect(views).toEqual(['default'])
      await session.patchConsoleUsage('quota-card')
      const panel = replaceSpy.mock.calls.at(-1)?.[2] as any
      expect(panel.element_id).toBe('console_usage')
      expect(panel.elements).toHaveLength(1)
      // 模型专属周额度只写模型名，总周额度收在最下面。
      expect(content().split('\n')).toEqual([
        `5h　${bar(0)} 7%　${grey('4.1h')}`,
        `Fable　${bar(3)} 42%　${grey('重置时间 MISS')}`,
        `周　${bar(1)} 17%　${grey('6.9d')}`,
      ])
      expect(readAllSpy).not.toHaveBeenCalled()
      expect(await session.footerUsageSuffix('claude', null, source.id, source, null, 'opus')).toBe('  |  4.1h·7%·[6.9d·17%]')
      expect(await session.footerUsageSuffix('claude', null, source.id, source, null, 'default')).toBe('  |  4.1h·7%·[6.9d·17%]')
      expect(await session.footerUsageSuffix('claude', null, source.id, source, null, 'claude-fable-5-1[1m]')).toBe('  |  4.1h·7%·[42%]')
      snapshot.windows.find(window => window.kind === 'modelWeekly:Fable')!.percent = null
      expect(await session.footerUsageSuffix('claude', null, source.id, source, null, 'fable')).toBe('  |  4.1h·7%·[MISS]')
      expect(await session.footerUsageSuffix('claude', null, source.id, source, null, null)).toBe('  |  4.1h·7%·[MISS]')
      // 账号取消 5 小时限额后只按周额度展示，不补 5h 的 MISS。
      snapshot = claudeUsageSnapshot({ subscription_type: 'max', rate_limits_available: true, rate_limits: {
        five_hour: null,
        seven_day: { utilization: 17, resets_at: new Date(Date.now() + 6.9 * 86400_000).toISOString() },
      } })
      await session.patchConsoleUsage('quota-card')
      expect(content()).toBe(`周　${bar(1)} 17%　${grey('6.9d')}`)
      expect(await session.footerUsageSuffix('claude', null, source.id, source, null, 'opus')).toBe('  |  [6.9d·17%]')
      expect(await session.footerUsageSuffix('claude', null, source.id, source, null, 'fable')).toBe('  |  [6.9d·17%]')
      snapshot = { state: 'network', windows: [], reason: 'query failed' }
      await session.patchConsoleUsage('quota-card')
      // 行内只留 MISS，完整原因在默认折叠的错误详情面板里。
      expect(content()).toBe("<font color='red'>MISS</font>")
      expect(JSON.stringify(replaceSpy.mock.calls.at(-1)?.[2])).toContain('query failed')
      expect(await session.footerUsageSuffix('claude', null, source.id, source, null)).toBe('  |  额度 MISS')
      expect(await session.footerUsageSuffix('codex', null, source.id, source, null)).toBe('  |  额度 MISS')
      expect(await session.footerUsageSuffix('claude', null, 'other-source', undefined, null)).toBe('  |  额度 MISS')
      // Only the bound account's view was ever read.
      expect(new Set(views)).toEqual(new Set(['default']))
      // A Claude subscription process whose account is not known yet reads no account and shows no other account's quota.
      const viewsRead = views.length
      session.proc = { isAlive: () => true, provider: 'claude', tokenSourceId: source.id }
      expect((await session.buildConsoleOpts()).account).toBeNull()
      await session.patchConsoleUsage('quota-card')
      expect(content()).toBe(grey('账号未确定'))
      expect(views).toHaveLength(viewsRead)
      // A failing account lookup is MISS on the card instead of a failed hi.
      session.proc = proc
      source.forAccount = () => { throw new Error('account store broke') }
      const failed = await session.buildConsoleOpts()
      expect(failed.account).toMatchObject({ label: 'MISS', usage: { state: 'network', reason: 'account store broke' } })
      // Without a live process there is no account either.
      session.proc = null
      expect((await session.buildConsoleOpts()).account).toBeNull()
      expect(readAllSpy).not.toHaveBeenCalled()
    } finally {
      replaceSpy.mockRestore(); readAllSpy.mockRestore()
      resetTokenSourceRegistry()
      for (const previous of previousSources) registerTokenSource(previous)
    }
  })

  test('hi uses only this group’s confirmed conversations and keeps the other panels when tps fails', async () => {
    const name = 'console-tpm'
    preferredChatForSession.set(name, 'chat_group')
    const initial = new Session(name, 'chat_group')
    const cwd = initial.workDir
    initial.dispose()
    resumeRefs.set(name + ':codex', { provider: 'codex', sessionId: 'mine', cwd })
    resumeRefs.set(name + ':dsh', { provider: 'dsh', sessionId: 'wrong-workspace', cwd: cwd + '-other' })
    resumeRefs.set(name + ':agy', { provider: 'agy', sessionId: 'ambiguous', cwd })
    resumeRefs.set('other:agy', { provider: 'agy', sessionId: 'ambiguous', cwd })
    const bound: Array<[string, string, number]> = []
    const groupTpm: import('./token-stats/group').GroupTpm = {
      remember: (...args) => { bound.push(args) },
      read: async () => ({
        asOf: Date.now(), total: [30, 5, 0.2, 0.03], partial: false,
        models: [{ model: 'gpt-5.4', rates: [30, 5, 0.2, 0.03] }],
        providers: [{ provider: 'codex', rates: [30, 5, 0.2, 0.03], partial: false }],
      }),
    }
    const session = new Session(name, 'chat_group', { groupTpm }) as any
    expect(bound).toEqual([['codex', 'mine', 0]])
    const proc = new FakeAgentProc('codex', 'fresh', 'codex-sub')
    proc.conversationResumable = false
    const before = Date.now()
    session.attachProc(proc)
    session.persistResumableSessionId()
    expect(bound).toHaveLength(1)
    proc.conversationResumable = true
    session.persistResumableSessionId()
    expect(bound.at(-1)?.slice(0, 2)).toEqual(['codex', 'fresh'])
    expect(bound.at(-1)![2]).toBeGreaterThanOrEqual(before)
    proc.emit('bg_task_started', { task_id: 'shell', task_type: 'local_bash', description: 'a command' })
    proc.emit('bg_task_started', { task_id: 'child', task_type: 'local_agent', description: 'review' })
    proc.emit('bg_task_settled', { task_id: 'child', status: 'completed' })
    expect(bound.map(([provider, id]) => [provider, id])).toEqual([
      ['codex', 'mine'], ['codex', 'fresh'], ['codex', 'child'],
    ])
    await session.showConsole()
    const card = JSON.stringify(sentCards.at(-1))
    expect(card).toContain('本群 tps 10m/1h/1d')
    expect(card).toContain('　· `gpt-5.4` 30 / 5 / 0.2')
    expect(card).toContain('按后端查看')
    expect(card).toContain('**Codex**　30 / 5 / 0.2')
    expect(card).not.toMatch(/本机 tps|console_host|wrong-workspace|ambiguous/)
    groupTpm.read = async () => { throw new Error('private path') }
    await session.showConsole()
    const failed = JSON.stringify(sentCards.at(-1))
    expect(failed).toContain('账号额度')
    expect(failed).toContain('未能读取用量')
    expect(failed).not.toContain('private path')
  })

  test('hi sends the same project snapshot as text when the console card is rejected', async () => {
    const session = new Session('console-text', 'chat_id') as any
    session.buildConsoleOpts = async () => ({
      sessionName: 'console-text', status: 'working', provider: 'claude', model: 'm', effort: 'high',
      tpm: { asOf: Date.now(), total: [1, 2, 3, 4], partial: false, models: [],
        providers: [{ provider: 'claude', rates: [1, 2, 3, 4], partial: false }] },
      account: { id: 'a', label: 'DeepSeek', usage: { state: 'ok', kind: 'balance', balance: { remaining: 12.34, currency: 'CNY' }, windows: [] } },
    })
    const send = spyOn(feishu, 'sendCard').mockImplementation(async (_chatId, _card, onFailure) => {
      onFailure?.({ code: 230001, msg: 'card rejected', log_id: 'console-log' })
      return null
    })
    try {
      await session.showConsole()
      expect(sentRawTexts).toHaveLength(1)
      expect(sentRawTexts[0]).toContain('工作中')
      expect(sentRawTexts[0]).toContain('m/high')
      expect(sentRawTexts[0]).toContain('DeepSeek')
      expect(sentRawTexts[0]).toContain('余额 ¥12.34')
      expect(sentRawTexts[0]).toContain('本群 tps 10m/1h/1d')
      expect(sentRawTexts[0]).toContain('总计　1 / 2 / 3')
      expect(sentRawTexts[0]).toContain('按后端\nClaude Code　1 / 2 / 3')
      expect(sentRawTexts[0]).not.toMatch(/1 \/ 2 \/ 3 \/ 4|\| ---|7天/)
      expect(sentRawTexts[0]).toContain('code=230001 message=card rejected log_id=console-log')
    } finally { send.mockRestore() }
  })

  test('hi that starts the session turns its status card into this project\'s panel, then refreshes only that account', async () => {
    const session = new Session('console-card', 'chat_id') as any
    const balance = (remaining: number) => ({ state: 'ok', kind: 'balance', balance: { remaining, currency: 'CNY' }, windows: [] })
    session.status = 'idle'
    session.buildConsoleOpts = async () => ({ sessionName: 'console-card', status: 'idle', provider: 'claude', model: 'm', effort: 'high',
      tpm: { asOf: Date.now(), total: [30, 20, 10, 1], partial: false, models: [] },
      account: { id: 'deepseek', label: 'DeepSeek', usage: balance(12.34) } })
    // The refresh after the card lands reads this account again and sees its newer cached balance.
    const reads: string[] = []
    session.consoleAccount = async () => { reads.push('deepseek'); return { id: 'deepseek', label: 'DeepSeek', usage: balance(10) } }
    const writes: any[] = []
    const spies = [
      spyOn(cardkit, 'flush').mockResolvedValue(undefined),
      spyOn(cardkit, 'replaceElementChecked').mockImplementation(async (_card: string, id: string, element: any) => { writes.push(['replace', id, element]); return true }),
      spyOn(cardkit, 'addElementChecked').mockImplementation(async (_card: string, element: any, position: any) => { writes.push(['add', element, position.type, position.targetElementId]); return true }),
      spyOn(cardkit, 'cancelSummary').mockImplementation(() => {}),
      spyOn(cardkit, 'patchSettingsChecked').mockResolvedValue(true),
      spyOn(cardkit, 'dispose').mockResolvedValue(undefined),
    ]
    const rawBefore = sentRawTexts.length
    try {
      await session.replaceStatusCardWithConsole({ cardId: 'status-card', timer: { stop() {}, elapsedSec: () => 3 } }, '✅ Claude 已就绪')
      for (let tick = 0; tick < 50 && writes.length < 4; tick++) await new Promise(resolve => setTimeout(resolve, 1))
      expect(writes).toHaveLength(4)
      expect(writes[0]).toEqual(['replace', 'footer', { tag: 'markdown', element_id: 'footer',
        content: '**状态**　🟢 空闲\n**模型**　Claude · `m/high`\n**账号**　DeepSeek' }])
      expect(writes[1][0]).toBe('add')
      expect(writes[1][1]).toMatchObject({ element_id: 'console_usage', elements: [{ content: '余额 ¥12.34' }] })
      expect(writes[1].slice(2)).toEqual(['insert_after', 'footer'])
      expect(writes[2][0]).toBe('add')
      expect(writes[2][1].element_id).toBe('console_tpm')
      expect(writes[2][1].header.title.content).toContain('本群 tps 10m/1h/1d')
      expect(writes[2][1].elements[0].content).toBe('**总计**　30 / 20 / 10')
      expect(writes[2].slice(2)).toEqual(['insert_after', 'console_usage'])
      expect(writes[3][0]).toBe('replace')
      expect(writes[3][1]).toBe('console_usage')
      expect(writes[3][2].elements[0].content).toBe('余额 ¥10.00')
      expect(reads).toEqual(['deepseek'])
      // Nothing about other projects or the host reaches a group card, and no write failed.
      expect(JSON.stringify(writes)).not.toMatch(/console_projects|console_host|活跃项目|主机/)
      expect(sentRawTexts.slice(rawBefore)).toEqual([])
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })

  test('Claude 收尾查询等待期间切换模型，不改变旧回复的专属周额度', async () => {
    const { claudeUsageSnapshot } = await import('./claude-usage')
    const snapshot = claudeUsageSnapshot({ subscription_type: 'max', rate_limits_available: true, rate_limits: {
      five_hour: { utilization: 7, resets_at: null },
      seven_day: { utilization: 17, resets_at: null },
      model_scoped: [{ display_name: 'Fable', utilization: 42, resets_at: null }],
    } })
    const session = new Session('claude-quota-snapshot', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'quota-session', 'claude-sub')
    proc.lastModel = 'claude:fable'
    session.proc = proc
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'claude-sub'
    session.selectedModel = 'fable'
    const turn = { ...turnState('card_quota_snapshot'), provider: 'claude', model: 'fable', effort: 'high', userOpenId: '' }
    session.currentTurn = turn
    session.lastTurnUsage = { input_tokens: 100, output_tokens: 10, total_tokens: 110 }
    let signalStarted!: () => void
    const started = new Promise<void>(resolve => { signalStarted = resolve })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const source = { id: 'claude-sub', kind: 'claude-subscription', agent: 'claude', enabled: true,
      readUsage: async () => { signalStarted(); await gate; return snapshot } }
    session.currentTokenSource = () => source
    cardkit.recordCardCreated(turn.cardId, 1)
    const closing = session.closeTurnCard(undefined, { hasFreshResult: true })
    try {
      await started
      session.selectedModel = 'sonnet'
      proc.lastModel = 'claude:sonnet'
      release()
      await closing
      const footer = calls.find(call => call.method === 'PUT' && call.path === `/cards/${turn.cardId}/elements/footer`)
      const content = JSON.parse(footer?.body.element ?? '{}').content as string
      expect(content).toContain('claude · fable/high')
      expect(content).toContain('7%·[42%]')
      expect(content).not.toContain('17%')
    } finally {
      release()
      await closing
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })
})

describe('Session startup account assignment labels', () => {
  let previousSources: ReturnType<typeof listTokenSources>
  beforeEach(() => { previousSources = listTokenSources() })
  afterEach(() => {
    resetTokenSourceRegistry()
    for (const source of previousSources) registerTokenSource(source)
  })

  function claudeSubscription(): any {
    resetTokenSourceRegistry()
    const source: any = {
      id: 'claude-sub', kind: 'claude-subscription', agent: 'claude', enabled: true,
      display: 'Claude Code 订阅', models: [], defaultModel: 'opus',
      usageAccount: { id: 'claude:default', label: 'Claude·默认' },
      modelCatalogState: { status: 'ready', updatedAt: 1 },
      readUsage: async () => ({ state: 'ok', windows: [] }),
    }
    registerTokenSource(source)
    return source
  }

  test('restore and ready lines name the Claude subscription account the live process runs on', async () => {
    claudeSubscription()
    const { bindProcessClaudeAccount } = await import('./claude-accounts')
    const session = new Session('startup-account-claude', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'claude-sub'
    session.selectedModel = 'opus'
    session.selectedEffort = 'max'
    const proc = new FakeAgentProc('claude', null, 'claude-sub') as any
    bindProcessClaudeAccount(proc, 'default')
    session.proc = proc
    try {
      expect(session.withModelAndAccount('✅ 已准备恢复上一会话 thread=…22e24c', proc))
        .toBe('✅ 已准备恢复上一会话 thread=…22e24c · claude · opus/max · 账号 Claude·默认')
      // A planned label from an earlier status is replaced, never stacked.
      expect(session.withModelAndAccount('🔁 恢复上一会话 thread=…22e24c · 账号 Claude·选号中', proc))
        .toBe('🔁 恢复上一会话 thread=…22e24c · claude · opus/max · 账号 Claude·默认')
      // Regular turn footers keep the documented `agent · 模型/effort` format.
      expect(session.withModel('Thinking(1s)')).toBe('Thinking(1s) · claude · opus/max')
    } finally { proc.alive = false }
  })

  test('start status lines switch from the planned label to the assigned account', async () => {
    claudeSubscription()
    const { bindProcessClaudeAccount } = await import('./claude-accounts')
    const session = new Session('startup-account-start', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'claude-sub'
    session.selectedModel = 'opus'
    session.selectedEffort = 'max'
    const proc = new FakeAgentProc('claude', null, 'claude-sub') as any
    bindProcessClaudeAccount(proc, 'default')
    session.spawnAgent = () => proc
    const statuses: string[] = []
    try {
      expect(await session.start({ announce: false, onStatus: (status: string) => statuses.push(status) })).toBe(true)
      expect(statuses).toContain('🚀 启动 Claude · claude · opus/max · 账号 Claude·选号中')
      expect(statuses).toContain('⏳ 检查 Claude 启动 · claude · opus/max · 账号 Claude·默认')
      expect(statuses.at(-1)).toBe('✅ Claude 已就绪 · claude · opus/max · 账号 Claude·默认')
    } finally {
      await session.stop('startup account test complete', { announce: false })
    }
  })

  test('restore status lines name the account the restored process was assigned', async () => {
    claudeSubscription()
    const { bindProcessClaudeAccount } = await import('./claude-accounts')
    const session = new Session('startup-account-restore', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'claude-sub'
    session.selectedModel = 'opus'
    session.selectedEffort = 'max'
    session.lastSessionRef = { provider: 'claude', sessionId: 'thread-abc123', cwd: session.workDir }
    session.lastSessionId = 'thread-abc123'
    const proc = new FakeAgentProc('claude', null, 'claude-sub') as any
    proc.resumedSessionId = 'thread-abc123'
    bindProcessClaudeAccount(proc, 'default')
    session.spawnAgent = () => proc
    const statuses: string[] = []
    try {
      expect(await session.restartUnlocked(true, { announce: false, onStatus: (status: string) => statuses.push(status) })).toBe(true)
      expect(statuses).toContain('🔁 恢复上一会话 thread=thread-abc123 · claude · opus/max · 账号 Claude·选号中')
      expect(statuses.at(-1)).toBe('✅ 已准备恢复上一会话 thread=thread-abc123 · claude · opus/max · 账号 Claude·默认')
    } finally {
      await session.stop('restore account test complete', { announce: false })
    }
  })

  test('an unstarted subscription shows the selection as pending, and an explicit account wins', () => {
    claudeSubscription()
    const session = new Session('startup-account-pending', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'claude-sub'
    session.selectedModel = 'opus'
    session.selectedEffort = 'max'
    expect(session.withModelAndAccount('🚀 启动 Claude', null))
      .toBe('🚀 启动 Claude · claude · opus/max · 账号 Claude·选号中')
    session.claudeStartAccountOverride = 'default'
    expect(session.withModelAndAccount('🚀 启动 Claude', null))
      .toBe('🚀 启动 Claude · claude · opus/max · 账号 Claude·默认')
  })

  test('fixed single-account sources and bound Codex accounts use their hi-panel labels', async () => {
    resetTokenSourceRegistry()
    registerTokenSource({ id: 'label-glm', kind: 'test', agent: 'claude', enabled: true,
      display: 'GLM', usageAccount: { id: 'glm', label: 'GLM' }, models: [], defaultModel: 'glm-5.3',
      modelCatalogState: { status: 'ready', updatedAt: 1 },
      readUsage: async () => ({ state: 'not_applicable', windows: [] }) } as any)
    const session = new Session('startup-account-fixed', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'label-glm'
    session.selectedModel = 'glm-5.3'
    session.selectedEffort = 'high'
    expect(session.withModelAndAccount('✅ Claude 已就绪', null))
      .toBe('✅ Claude 已就绪 · claude · glm-5.3/high · 账号 GLM')

    const { bindProcessCodexAccount } = await import('./codex-accounts')
    const proc = new FakeAgentProc('codex', 'thread', 'codex-sub') as any
    bindProcessCodexAccount(proc, 'default')
    session.selectedProvider = 'codex'
    session.selectedTokenSourceId = 'codex-sub'
    session.selectedModel = 'gpt-5.6-sol'
    session.selectedEffort = 'xhigh'
    session.proc = proc
    try {
      expect(session.withModelAndAccount('✅ 已恢复上一会话 thread=…22e24c', proc))
        .toBe('✅ 已恢复上一会话 thread=…22e24c · codex · gpt-5.6-sol/xhigh · 账号 Codex·默认')
    } finally { proc.alive = false }
  })

  test('the 1:1 panel snapshot names the live account for non-subscription sources too', () => {
    resetTokenSourceRegistry()
    registerTokenSource({ id: 'label-glm', kind: 'test', agent: 'claude', enabled: true,
      display: 'GLM', usageAccount: { id: 'glm', label: 'GLM' }, models: [], defaultModel: 'glm-5.3',
      modelCatalogState: { status: 'ready', updatedAt: 1 },
      readUsage: async () => ({ state: 'not_applicable', windows: [] }) } as any)
    const session = new Session('peer-account-glm', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'label-glm'
    session.selectedModel = 'glm-5.3'
    session.selectedEffort = 'high'
    // 没有活进程就没有实际账号。
    expect(session.peerSnapshot().accountLabel).toBeUndefined()
    const proc = new FakeAgentProc('claude', 'glm-session', 'label-glm') as any
    session.proc = proc
    try {
      // 与启动卡、群里 hi 同口径：GLM 会话的账号行写「GLM」，不再只有模型。
      expect(session.peerSnapshot()).toMatchObject({ accountLabel: 'GLM', model: 'glm-5.3', effort: 'high' })
      expect(session.peerSnapshot().claudeAccountName).toBeUndefined()
      // 订阅进程仍只写已定号的账号名：尚未定号时不写「选号中」。
      proc.alive = false
      const codex = new FakeAgentProc('codex', 'codex-thread', 'codex-sub') as any
      session.selectedProvider = 'codex'
      session.selectedTokenSourceId = 'codex-sub'
      session.proc = codex
      expect(session.peerSnapshot().accountLabel).toBeUndefined()
      expect(session.peerSnapshot().codexAccountName).toBeUndefined()
      codex.alive = false
    } finally {
      proc.alive = false
      session.dispose()
    }
  })

  test('cold-start turn 1 shows the planned account from Waiting onward', async () => {
    claudeSubscription()
    const session = new Session('startup-account-cold', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'claude-sub'
    session.selectedModel = 'opus'
    session.selectedEffort = 'max'
    let turn: any = null
    const owner = session.beginTurnOpen(null, 0, true)
    try {
      turn = await session.openTurnCard(owner, '', 'user_message', { startupAccount: true })
      expect(turn).not.toBeNull()
      expect(JSON.stringify(sentCards.at(-1))).toContain('Waiting...(0s) · claude · opus/max · 账号 Claude·选号中')
      session.releaseTurnOpen(owner)
      // Later turns keep the footer rule and add no account.
      const nextOwner = session.beginTurnOpen(null, 0, true)
      const next = await session.openTurnCard(nextOwner, '', 'user_message')
      expect(JSON.stringify(sentCards.at(-1))).not.toContain('账号')
      session.stopFooterStatus(next)
      session.releaseTurnOpen(nextOwner)
      await cardkit.dispose(next!.cardId)
    } finally {
      session.releaseTurnOpen(owner)
      if (turn) { session.stopFooterStatus(turn); await cardkit.dispose(turn.cardId) }
    }
  })

  test('cold-start turn 1 rewrites the 📥 收到 header to the assigned account', async () => {
    claudeSubscription()
    const { bindProcessClaudeAccount } = await import('./claude-accounts')
    const session = new Session('startup-account-header', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'claude-sub'
    session.selectedModel = 'opus'
    session.selectedEffort = 'max'
    const proc = new FakeAgentProc('claude', null, 'claude-sub') as any
    bindProcessClaudeAccount(proc, 'default')
    session.spawnAgent = () => proc
    try {
      await session.startColdUserTurn('直接做一下', '直接做一下', 'ou_user')
      const turn = session.currentTurn
      // 开卡时订阅池还没选出账号，标题先写「选号中」。
      const opened = sentCards.find((card: any) => card.body?.elements?.[0]?.element_id === 'user_input') as any
      expect(opened.body.elements[0].header.title.content).toBe('📥 收到 (1) 🚀 · 账号 Claude·选号中')
      // 进程就绪后用实际分配结果重绘同一块面板，不新开卡片。
      const writes = calls.filter(call => call.method === 'PUT' && call.path === `/cards/${turn.cardId}/elements/user_input`)
      expect(writes).toHaveLength(1)
      expect(JSON.parse(writes[0].body.element).header.title.content).toBe('📥 收到 (1) 🚀 · 账号 Claude·默认')
      expect(session.currentTurn).toBe(turn)
    } finally {
      session.stopFooterStatus(session.currentTurn)
      if (session.currentTurn) await cardkit.dispose(session.currentTurn.cardId)
    }
  })

  test('a Codex cold start that waits for quota names the account once picked and drops the wait footer when the turn starts', async () => {
    const { bindProcessCodexAccount } = await import('./codex-accounts')
    const session = new Session('startup-account-quota-wait', 'chat_id') as any
    session.selectedProvider = 'codex'
    session.selectedTokenSourceId = 'codex-sub'
    session.selectedModel = 'gpt-5.6-sol'
    session.selectedEffort = 'xhigh'
    const proc = new FakeAgentProc('codex', null, 'codex-sub') as any
    proc.initialization = new Promise<void>(() => {})
    proc.quotaWaitPromise = () => Promise.resolve()
    proc.turnRetry = { reason: 'quota', phase: 'waiting', message: '暂无可用账号 · 自动等待恢复', attempt: 0, delayMs: 60_000 }
    session.spawnAgent = () => proc
    try {
      await session.startColdUserTurn('直接做一下', '直接做一下', 'ou_user')
      const turn = session.currentTurn
      expect(turn).not.toBeNull()
      const writes = (element: string) => calls.filter(call => call.method === 'PUT' && call.path === `/cards/${turn.cardId}/elements/${element}`)
        .map(call => JSON.parse(call.body.element))
      await cardkit.flush(turn.cardId)
      // Every account waits for quota: the footer shows that wait, not a thinking clock.
      expect(writes('footer').at(-1).content).toContain('⏳ 暂无可用账号 · 自动等待恢复')
      expect(writes('user_input')).toHaveLength(0)
      // Quota returns and an account is picked: the 🚀 header stops saying 选号中.
      bindProcessCodexAccount(proc, 'default', false)
      proc.emit('codex_account_changed', { accountId: 'default', previousAccountId: null, diagnostics: [] })
      await waitUntil(() => writes('user_input').length === 1)
      expect(writes('user_input')[0].header.title.content).toBe('📥 收到 (1) 🚀 · 账号 Codex·默认')
      // The queued input starts the native turn; the wait label must not linger until the first output.
      proc.turnRetry = null
      proc.sessionId = 'picked-thread'
      proc.emit('init', { session_id: proc.sessionId })
      proc.emit('turn_started', { turn_id: 'first' })
      await cardkit.flush(turn.cardId)
      expect(writes('footer').at(-1).content).toContain('Thinking')
      expect(writes('footer').at(-1).content).not.toContain('自动等待恢复')
    } finally {
      proc.alive = false
      session.stopFooterStatus(session.currentTurn)
      if (session.currentTurn) await cardkit.dispose(session.currentTurn.cardId)
    }
  })
})

describe('Session background tasks after the main card footer', () => {
  function setup(name: string, start = true) {
    const session = new Session(name, 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1')
    session.proc = proc
    session.wireProc(proc)
    if (start) {
      session.currentTurn = { ...turnState(name), provider: 'claude' }
      cardkit.recordCardCreated(name, 1)
    }
    const launch = (id: string, type = 'local_bash') => proc.emit('bg_task_started', {
      task_id: id, task_type: type, description: `任务 ${id}`, is_backgrounded: true,
    })
    const finish = (id: string, summary = '完成结果') => proc.emit('bg_task_settled', {
      task_id: id, status: 'completed', summary,
    })
    const open = async () => {
      const owner = session.beginTurnOpen(proc, session.procEpoch, true)
      try { return await session.openTurnCard(owner, '', 'user_message') }
      finally { session.releaseTurnOpen(owner) }
    }
    return { session, proc, launch, finish, open }
  }

  function panelWrites(cardId: string) {
    return calls.filter(call => call.path === `/cards/${cardId}/elements/background_tasks`
      || call.path === `/cards/${cardId}/elements` && String(call.body?.elements).includes('"element_id":"background_tasks"'))
  }

  function latest(cardId: string) {
    const call = panelWrites(cardId).at(-1)!
    return call.method === 'PUT' ? JSON.parse(call.body.element) : JSON.parse(call.body.elements)[0]
  }

  const detailId = (panel: any, index = 0) =>
    panel.elements[index].columns[1].elements[0].behaviors[0].value.detail_id

  type TaskCounts = [running: number, completed: number, abnormal: number]
  function expectTaskCounts(panel: any, background: TaskCounts, subagents: TaskCounts, moved?: [background: number, subagents: number]) {
    expect(panel.tag).toBe('collapsible_panel')
    expect(panel.header.behaviors).toBeUndefined()
    const { tag, content } = panel.header.title
    expect(tag).toBe('markdown')
    expect(panel.header.background_color).toBe('grey-50')
    const colors: string[] = []
    const text = (content as string).replace(/<font color='(\w+)'>(\d+)<\/font>/g, (_, color, n) => {
      colors.push(color)
      return n
    })
    const order = ['blue', 'green', 'red']
    expect(colors).toEqual([...order, ...order])
    const group = ([running, completed, abnormal]: TaskCounts, count?: number) =>
      `${count ? '↪' + count : running} ${completed} ${abnormal}`
    expect(text).toBe(`⏳ 后台线程 ${group(background, moved?.[0])}　🤖 子代理 ${group(subagents, moved?.[1])}`)
  }

  function expectTransferOnly(cardId: string, background: number, subagents: number) {
    const note = latest(cardId)
    expect(note).toMatchObject({ tag: 'column_set', element_id: 'background_tasks', background_style: 'grey-50' })
    expect(JSON.stringify(note)).not.toMatch(/button|behaviors|detail_id|background_detail|查看其余|执行中|详情/)
    const text = note.columns[0].elements[0].content.replace(/<[^>]+>/g, '')
    const display = (count: number) => count ? '↪' + count : '0'
    expect(text).toBe(`⏳ 后台线程 ${display(background)} 0 0　🤖 子代理 ${display(subagents)} 0 0`)
  }

  test('a Claude progress message moves all ten live children without a button or live list on the old card', async () => {
    const { session, proc, launch, finish } = setup('bg_progress_only')
    session.selectedProvider = 'claude'
    for (let i = 0; i < 10; i++) launch(`worker-${i}`, 'local_agent')
    await session.closeTurnCard()
    const original = latest('bg_progress_only')
    const childId = detailId(original, 3)
    proc.emit('init', { session_id: proc.sessionId })
    proc.emit('assistant_text', { text: '还在复测', parentToolUseId: null })
    await waitUntil(() => !!session.currentTurn)
    await session.backgroundSync
    expect(JSON.stringify(sentCards.at(-1))).not.toContain('后台任务完成')
    expect(JSON.stringify(sentCards.at(-1))).toContain('Claude 继续处理后台消息')
    const next = session.currentTurn.cardId
    expectTaskCounts(latest(next), [0, 0, 0], [10, 0, 0])
    expect(detailId(latest(next), 3)).toBe(childId)
    expectTransferOnly('bg_progress_only', 0, 10)
    expect(session.backgroundPanel.more.size).toBe(0)
    expect(sentCards).toHaveLength(1)
    finish('worker-3', '首次复测通过')
    launch('worker-3', 'local_agent')
    await session.backgroundSync
    expectTransferOnly('bg_progress_only', 0, 10)
    expectTaskCounts(latest(next), [0, 0, 0], [10, 1, 0])
    await session.showBackgroundTaskDetail(childId)
    expect(JSON.stringify(sentCards.at(-1))).toContain('首次复测通过')
    await session.stop('测试结束', { announce: false })
  })

  test.each([0, 1, 2])('Claude merges reports while the previous card closes without exposing %i empty notification turns', async emptyTurns => {
    const session = new Session('bg_sdk_handoff', 'chat_id') as any
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    session.selectedProvider = 'claude'
    session.wireProc(proc)
    const send = (message: object) => proc.handleMessage({ session_id: 'replay', ...message })
    const system = (subtype: string, fields = {}) => send({ type: 'system', subtype, ...fields })
    const oldId = 'bg_sdk_handoff'
    session.turnCounter = 1
    session.currentTurn = { ...turnState(oldId), provider: 'claude' }
    cardkit.recordCardCreated(oldId, 1)
    system('init')
    const workers = Array.from({ length: 12 }, (_, i) => ({
      task_id: `child-${i}`, task_type: 'local_agent', description: `子任务 ${i}`, is_backgrounded: true,
    }))
    system('task_started', workers[0])
    system('task_started', { task_id: 'build', task_type: 'local_bash', description: '构建', is_backgrounded: true })
    for (const worker of workers.slice(1)) system('task_started', worker)
    await session.backgroundSync
    const original = latest(oldId)
    const ids = [detailId(original), detailId(original, 1)]
    send({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 2 } })
    for (const task_id of ['child-0', 'build']) {
      system('task_updated', { task_id, patch: { status: 'completed', end_time: Date.now() } })
      system('task_notification', { task_id, status: 'completed', summary: `完成报告 ${task_id}` })
    }
    system('background_tasks_changed', { tasks: workers.slice(1) })
    for (let i = 0; i < emptyTurns; i++) {
      system('init')
      send({ type: 'result', subtype: 'success', num_turns: 0, origin: { kind: 'task-notification' } })
      await new Promise(resolve => setTimeout(resolve, 2))
      expect(sentCards).toHaveLength(0)
      expect(session.turnCounter).toBe(1)
      expect(session.currentTurn).toBeNull()
    }
    system('init')
    send({ type: 'assistant', message: { content: [{ type: 'text', text: '两项均已验收' }] } })
    await waitUntil(() => !!session.currentTurn && !session.openingTurn)
    await session.backgroundSync
    await waitUntil(() => !session.turnCloseInflight.size)
    await cardkit.flush(session.currentTurn.cardId)
    expect(sentCards).toHaveLength(1)
    expect(calls.some(c => c.path === `/cards/${session.currentTurn.cardId}/elements`
      && String(c.body?.elements).includes('两项均已验收'))).toBe(true)
    expect(JSON.stringify(sentCards.at(-1))).toContain('后台任务完成')
    const retired = latest(oldId)
    expectTaskCounts(retired, [0, 1, 0], [0, 1, 0], [0, 11])
    expect(retired.elements).toHaveLength(2)
    expect(retired.expanded).toBe(false)
    expect(retired.header).toMatchObject({ background_color: 'grey-50' })
    expect(retired.header.title.content).toContain("↪<font color='blue'>11</font>")
    expect(JSON.stringify(retired)).not.toContain('查看其余')
    const next = latest(session.currentTurn.cardId)
    expectTaskCounts(next, [0, 0, 0], [11, 0, 0])
    expect(next.elements).toHaveLength(11)
    for (const [i, name] of ['child-0', 'build'].entries()) {
      expect(detailId(retired, i)).toBe(ids[i])
      expect(retired.elements[i].columns[0].elements[1].content).toContain('触发 #2')
      expect(JSON.stringify(next)).not.toContain(ids[i])
      await session.showBackgroundTaskDetail(ids[i])
      expect(JSON.stringify(sentCards.at(-1))).toContain(`完成报告 ${name}`)
    }
    system('background_tasks_changed', { tasks: [] })
    await session.closeTurnCard()
    expect(latest(oldId)).toEqual(retired)
  })

  test.each(['opening', 'replying', 'unrelated', 'fast result', 'matched launch'] as const)('a queued Claude notification belongs to the card active at native init (%s)', async phase => {
    const session = new Session('bg_queued_report', 'chat_id') as any
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    session.selectedProvider = 'claude'
    session.wireProc(proc)
    session.turnCounter = 1
    const first = 'bg_queued_report'
    session.currentTurn = { ...turnState(first), provider: 'claude' }
    cardkit.recordCardCreated(first, 1)
    const send = (message: object) => proc.handleMessage({ session_id: 'queued', ...message })
    const init = () => send({ type: 'system', subtype: 'init' })
    const done = (name: string) => send({ type: 'system', subtype: 'task_notification', task_id: name,
      tool_use_id: 'tool-' + name, status: 'completed', summary: '交付 ' + name,
      ...(phase === 'matched launch' ? {} : { run_id: 'private-run-' + name }) })
    const say = (text: string) => send({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
    const result = (name: string) => send({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 },
      origin: { kind: 'task-notification', runId: 'private-run-' + name } })
    init()
    for (const name of ['earlier', 'later', 'busy']) send({ type: 'system', subtype: 'task_started',
      task_id: name, tool_use_id: 'tool-' + name, run_id: 'private-run-' + name,
      task_type: 'local_agent', description: name, is_backgrounded: true })
    await session.closeTurnCard()
    const id = detailId(latest(first), 1)
    done('earlier')
    init()
    if (phase === 'opening') done('later')
    await waitUntil(() => !!session.currentTurn && !session.openingTurn)
    const second = session.currentTurn.cardId
    if (phase !== 'opening') done('later')
    say('第一份回报')
    result('earlier')
    await waitUntil(() => !session.currentTurn && !session.turnCloseInflight.size)
    expectTaskCounts(latest(first), [0, 0, 0], [0, 1, 0], [0, 2])
    expect(JSON.stringify(latest(first))).toContain('触发 #2')
    expect(JSON.stringify(latest(first))).not.toContain('later')
    init()
    say('下一份回报')
    if (phase !== 'fast result') {
      await waitUntil(() => !!session.currentTurn && !session.openingTurn)
      await session.backgroundSync
    }
    result(phase === 'unrelated' ? 'another' : 'later')
    await waitUntil(() => !session.openingTurn && !session.currentTurn && !session.turnCloseInflight.size && cardkit.isDisposed(second))
    const third = session.backgroundPanel.page.cardId
    const archived = latest(second)
    expectTaskCounts(archived, [0, 0, 0], [0, 1, 0], [0, 1])
    expect(detailId(archived)).toBe(id)
    expect(JSON.stringify(archived)).toContain('later')
    expect(JSON.stringify(archived).includes('触发 #3')).toBe(phase !== 'unrelated')
    expect(JSON.stringify(archived)).not.toMatch(/earlier|busy|private-run-/)
    expectTaskCounts(latest(third), [0, 0, 0], [1, 0, 0])
    await session.resetBackgroundTasks()
  })

  test.each(['merged', 'other thread', 'read failed'] as const)('only proven queued reports receive the same trigger label (%s)', async mode => {
    const { session, proc, launch } = setup('bg_merged_origin')
    session.selectedProvider = 'claude'
    session.turnCounter = 1
    for (const id of ['prior', 'sibling', 'anchor', 'busy']) launch(id, 'local_agent')
    for (const id of ['prior', 'sibling', 'anchor']) proc.emit('bg_task_settled', {
      task_id: id, run_id: 'internal-' + id, status: 'completed',
    })
    const read = async (id: string) => {
      await new Promise(resolve => setTimeout(resolve, 5))
      if (mode === 'read failed') throw new Error('synthetic read failure')
      return [mode === 'merged' ? id : 'wrong-anchor', 'internal-sibling']
    }
    Object.assign(proc, { notificationBatch: read })
    await session.closeTurnCard()
    proc.emit('init', { session_id: proc.sessionId })
    proc.emit('assistant_text', { text: '合并回复', parentToolUseId: null })
    proc.emit('result', { notificationRunId: 'internal-anchor' })
    await waitUntil(() => !session.currentTurn && !session.openingTurn && !session.turnCloseInflight.size
      && cardkit.isDisposed('bg_merged_origin'))
    const old = latest('bg_merged_origin')
    expectTaskCounts(old, [0, 0, 0], [0, 3, 0], [0, 1])
    const stamped = old.elements.filter((e: any) => JSON.stringify(e).includes('触发 #2'))
      .map((e: any) => e.columns[0].elements[0].text.content.split(' ').at(-1))
    expect(stamped).toEqual(mode === 'merged' ? ['sibling', 'anchor'] : ['anchor'])
    expect(JSON.stringify(old)).not.toMatch(/internal-|busy/)
    await session.resetBackgroundTasks()
  })

  test('the wake-up task is first in the original inline panel even behind an overflow of earlier results', async () => {
    const { session, proc, launch, finish, open } = setup('bg_trigger', false)
    session.selectedProvider = 'claude'
    for (let i = 0; i < 13; i++) {
      launch('older-' + i)
      finish('older-' + i)
    }
    launch('reporter', 'local_agent')
    launch('unrelated', 'local_agent')
    const first = await open()
    await session.closeTurnCard()
    const id = detailId(latest(first.cardId))
    finish('reporter', '首轮结果')
    await session.backgroundSync
    proc.emit('init', { session_id: proc.sessionId })
    await waitUntil(() => !!session.currentTurn)
    await session.backgroundSync
    const old = latest(first.cardId)
    expectTaskCounts(old, [0, 13, 0], [0, 1, 0], [0, 1])
    expect(old.expanded).toBe(false)
    expect(detailId(old)).toBe(id)
    expect(JSON.stringify(old.elements[0])).toContain('任务 reporter')
    expect(JSON.stringify(old.elements[0])).toContain('触发 #2')
    expect(JSON.stringify(old.elements.slice(1))).not.toContain('触发')
    expect(JSON.stringify(old)).not.toContain('unrelated')
    expect(sentCards).toHaveLength(2)
    expect(old.elements.at(-1).text.content).toBe('查看其余 2 项')
    await session.showBackgroundTaskDetail(old.elements.at(-1).behaviors[0].value.detail_id)
    const more = (sentCards.at(-1) as any).body.elements[0]
    expectTaskCounts(more, [0, 2, 0], [0, 0, 0])
    expect(JSON.stringify(more)).not.toContain('unrelated')
    expectTaskCounts(latest(session.currentTurn.cardId), [0, 0, 0], [1, 0, 0])
    await session.showBackgroundTaskDetail(id)
    expect(JSON.stringify(sentCards.at(-1))).toContain('首轮结果')
    finish('unrelated')
    await session.closeTurnCard()
  })

  test('an empty notification batch cannot claim the next user card or a later peer message', async () => {
    const { session, proc, launch, finish, open } = setup('bg_intervening_user', false)
    session.selectedProvider = 'claude'
    launch('first')
    launch('second')
    launch('live', 'local_agent')
    const first = await open()
    await session.closeTurnCard()
    finish('first')
    finish('second')
    proc.emit('init', { session_id: proc.sessionId })
    proc.emit('thinking_progress', { estimatedTokens: 5 })
    proc.emit('assistant_text', { text: '子代理还在跑', parentToolUseId: 'live' })
    proc.emit('result', {})
    await session.backgroundSync
    expect(session.currentTurn).toBeNull()
    expect(session.openingTurn).toBe(false)
    expect(session.bgResumePending).toBe(false)
    expect(sentCards).toHaveLength(1)
    const second = await open()
    await session.backgroundSync
    expect(second.turnNo).toBe(2)
    expectTaskCounts(latest(first.cardId), [0, 2, 0], [0, 0, 0], [0, 1])
    expect(JSON.stringify(latest(first.cardId))).not.toContain('触发 #')
    await session.closeTurnCard()
    proc.emit('init', { session_id: proc.sessionId })
    proc.emit('assistant_text', { text: '还在核对', parentToolUseId: null })
    await waitUntil(() => !!session.currentTurn)
    await session.backgroundSync
    expect(session.currentTurn.turnNo).toBe(3)
    expect(JSON.stringify(sentCards.at(-1))).toContain('Claude 继续处理后台消息')
    expectTransferOnly(second.cardId, 0, 1)
    finish('live')
    await session.closeTurnCard()
  })

  test('a tool can start a combined report without requiring an assistant text message', async () => {
    const { session, proc, launch, finish, open } = setup('bg_tool_report', false)
    session.selectedProvider = 'claude'
    launch('task-one')
    launch('task-two')
    const first = await open()
    await session.closeTurnCard()
    finish('task-one')
    finish('task-two')
    proc.emit('init', { session_id: proc.sessionId })
    proc.emit('tool_use', { id: 'verify', name: 'Bash', parentToolUseId: null,
      input: { command: '# desc: 验证合并结果\necho ok' } })
    proc.emit('tool_result', { tool_use_id: 'verify', parentToolUseId: null, content: '合并核对通过', is_error: false })
    proc.emit('result', {})
    await waitUntil(() => !session.openingTurn && !session.currentTurn && !session.turnCloseInflight.size)
    await session.backgroundSync
    expect(sentCards).toHaveLength(2)
    expect(JSON.stringify(latest(first.cardId)).match(/触发 #2/g)).toHaveLength(2)
    expect(calls.some(call => call.path.includes('/elements/') && String(call.body.element).includes('合并核对通过'))).toBe(true)
  })

  test.each([true, false])('a peer update identifies only the native sender on the receiving card (known sender %p)', async known => {
    const session = new Session('bg_peer_report', 'chat_id') as any
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    session.selectedProvider = 'claude'
    session.wireProc(proc)
    const send = (message: object) => proc.handleMessage({ session_id: 'replay', ...message })
    const oldId = 'bg_peer_report'
    session.turnCounter = 1
    session.currentTurn = { ...turnState(oldId), provider: 'claude' }
    cardkit.recordCardCreated(oldId, 1)
    send({ type: 'system', subtype: 'init' })
    for (let i = 0; i < 10; i++) send({ type: 'system', subtype: 'task_started', task_id: 'child-' + i,
      task_type: 'local_agent', description: '检查任务 ' + i, is_backgrounded: true })
    const result = { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 2 } }
    send(result)
    await waitUntil(() => !session.currentTurn && !session.turnCloseInflight.size)
    send({ type: 'system', subtype: 'init' })
    send({ type: 'assistant', message: { content: [{ type: 'text', text: '检查还在进行' }] } })
    send({ ...result, origin: { kind: 'peer', from: 'child-3', name: 'bad-name', body: 'bad-body',
      ...(known ? { senderTaskId: 'child-8' } : {}) } })
    await waitUntil(() => !session.openingTurn && !session.currentTurn && !session.turnCloseInflight.size)
    await session.backgroundSync
    expectTransferOnly(oldId, 0, 10)
    const current = latest(session.backgroundPanel.page.cardId)
    expectTaskCounts(current, [0, 0, 0], [10, 0, 0])
    expect(JSON.stringify(current)).not.toMatch(/bad-name|bad-body|child-|已完成|触发 #/)
    if (known) {
      expect(JSON.stringify(current.elements[0])).toContain('检查任务 8')
      expect(JSON.stringify(current.elements[0])).toContain('本轮消息来源')
      expect(JSON.stringify(current.elements.slice(1))).not.toContain('本轮消息来源')
    } else expect(JSON.stringify(current)).not.toContain('本轮消息来源')
    expect(sentCards).toHaveLength(1)
    await session.resetBackgroundTasks()
  })

  test.each(['missing start', 'foreground start'] as const)('Claude keeps a shell confirmed by its background receipt on the old card (%s)', async mode => {
    const { session, proc, launch, finish } = setup('bg_shell_receipt')
    session.selectedProvider = 'claude'
    launch('still-running', 'local_agent')
    proc.emit('tool_use', { id: 'shell-launch', name: 'Bash', parentToolUseId: null,
      input: { command: '# desc: 运行检查\necho checked' } })
    if (mode === 'foreground start') proc.emit('bg_task_started', {
      task_id: 'job', tool_use_id: 'shell-launch', task_type: 'local_bash', description: '运行检查', is_backgrounded: false,
    })
    proc.emit('tool_result', { tool_use_id: 'shell-launch', parentToolUseId: null, is_error: false,
      content: '已转入后台', structured: { backgroundTaskId: 'job' } })
    await session.closeTurnCard()
    const original = latest('bg_shell_receipt')
    expectTaskCounts(original, [1, 0, 0], [1, 0, 0])
    const id = detailId(original, 1)
    finish('job', '检查通过')
    proc.emit('init', { session_id: proc.sessionId })
    await waitUntil(() => !!session.currentTurn)
    await session.backgroundSync
    const old = latest('bg_shell_receipt')
    expectTaskCounts(old, [0, 1, 0], [0, 0, 0], [0, 1])
    expect(detailId(old)).toBe(id)
    expect(JSON.stringify(old)).toContain('运行检查')
    expect(JSON.stringify(sentCards.at(-1))).toContain('后台任务完成')
    expectTaskCounts(latest(session.currentTurn.cardId), [0, 0, 0], [1, 0, 0])
    await session.showBackgroundTaskDetail(id)
    expect(JSON.stringify(sentCards.at(-1))).toContain('检查通过')
    expect(JSON.stringify(sentCards.at(-1))).toContain('echo checked')
    await session.stop('测试结束', { announce: false })
  })

  test.each([false, true])('a completed Claude Agent receipt wins over an asynchronous launch request (native start %p)', async started => {
    const { session, proc, launch, open } = setup('bg_agent_receipt')
    launch('busy', 'local_agent')
    proc.emit('tool_use', { id: 'agent-launch', name: 'Agent', parentToolUseId: null,
      input: { description: '核对结果', run_in_background: true } })
    await session.backgroundSync
    const id = detailId(latest('bg_agent_receipt'), 1)
    if (started) proc.emit('bg_task_started', { task_id: 'worker', task_type: 'local_agent', tool_use_id: 'agent-launch',
      description: '核对结果', is_backgrounded: true })
    proc.emit('tool_result', { tool_use_id: 'agent-launch', parentToolUseId: null, is_error: false, content: '返回',
      structured: { status: 'completed', agentId: 'worker', content: [{ type: 'text', text: '核对通过' }] } })
    proc.emit('result', {})
    const next = await open()
    await session.backgroundSync
    const old = latest('bg_agent_receipt')
    expectTaskCounts(old, [0, 0, 0], [0, 1, 0], [0, 1])
    expect(detailId(old)).toBe(id)
    expectTaskCounts(latest(next.cardId), [0, 0, 0], [1, 0, 0])
    await session.showBackgroundTaskDetail(id)
    expect((sentCards.at(-1) as any).body.elements[1].content).toContain('**结果**\n核对通过')
    await session.stop('测试结束', { announce: false })
  })

  test('a late background receipt keeps the earlier shell result without promoting a foreground neighbour', async () => {
    const { session, proc, launch, open } = setup('bg_shell_early_end')
    launch('active', 'local_agent')
    for (const id of ['fast', 'foreground']) {
      proc.emit('tool_use', { id, name: 'Bash', parentToolUseId: null, input: { command: 'echo ok', description: id } })
      proc.emit('bg_task_started', { task_id: 'job-' + id, tool_use_id: id, task_type: 'local_bash',
        description: id, is_backgrounded: false })
      proc.emit('bg_task_settled', { task_id: 'job-' + id, status: 'completed', summary: '已结束 ' + id })
    }
    proc.emit('tool_result', { tool_use_id: 'foreground', content: 'ok', is_error: false, parentToolUseId: null })
    proc.emit('tool_result', { tool_use_id: 'fast', content: 'launch', is_error: false, parentToolUseId: null,
      structured: { backgroundTaskId: 'job-fast' } })
    await session.closeTurnCard()
    const next = await open()
    await session.backgroundSync
    const old = latest('bg_shell_early_end')
    expectTaskCounts(old, [0, 1, 0], [0, 0, 0], [0, 1])
    expectTaskCounts(latest(next.cardId), [0, 0, 0], [1, 0, 0])
    await session.showBackgroundTaskDetail(detailId(old))
    expect(JSON.stringify(sentCards.at(-1))).toContain('已结束 fast')
    expect(JSON.stringify(sentCards.at(-1))).not.toContain('foreground')
    await session.stop('测试结束', { announce: false })
  })

  test('a failed or unmatched notification can wake Claude without claiming a successful handoff', async () => {
    const { session, proc, launch, finish } = setup('bg_mixed_notifications')
    session.selectedProvider = 'claude'
    launch('failed', 'local_agent')
    launch('completed')
    launch('running')
    await session.closeTurnCard()
    proc.emit('bg_task_settled', { task_id: 'failed', status: 'failed', summary: '检查出错' })
    finish('completed')
    proc.emit('init', { session_id: proc.sessionId })
    proc.emit('assistant_text', { text: '检查返回了两项结果', parentToolUseId: null })
    await waitUntil(() => !!session.currentTurn)
    await session.backgroundSync
    expectTaskCounts(latest('bg_mixed_notifications'), [0, 1, 0], [0, 0, 1], [1, 0])
    expect(JSON.stringify(sentCards.at(-1))).toContain('Claude 继续处理后台消息')
    await session.closeTurnCard()
    finish('untracked')
    proc.emit('init', { session_id: proc.sessionId })
    await waitUntil(() => !!session.currentTurn)
    await session.backgroundSync
    expect(JSON.stringify(sentCards.at(-1))).toContain('Claude 继续处理后台消息')
    expectTaskCounts(latest(session.currentTurn.cardId), [1, 0, 0], [0, 0, 0])
    await session.stop('测试结束', { announce: false })
  })

  test('a waiting child stays live and its private shell receipt does not create a main background task', async () => {
    const { session, proc, finish, open } = setup('bg_receipt_wait')
    proc.emit('tool_use', { id: 'agent', name: 'Agent', parentToolUseId: null, input: { description: '验收' } })
    proc.emit('bg_task_started', { task_id: 'child', task_type: 'local_agent', description: '验收',
      tool_use_id: 'agent', is_backgrounded: true })
    proc.emit('tool_use', { id: 'inner', name: 'Bash', parentToolUseId: 'agent', input: { command: 'echo nested' } })
    proc.emit('tool_result', { tool_use_id: 'inner', parentToolUseId: 'agent', is_error: false,
      content: 'launch', structured: { backgroundTaskId: 'inner-job' } })
    proc.emit('bg_task_updated', { task_id: 'child', patch: { status: 'running', waiting: true } })
    proc.emit('tool_result', { tool_use_id: 'agent', parentToolUseId: null, is_error: false,
      content: '等命令完成', structured: { agentId: 'child', status: 'completed' } })
    await session.closeTurnCard()
    const next = await open()
    await session.backgroundSync
    expectTaskCounts(latest(next.cardId), [0, 0, 0], [1, 0, 0])
    expect(session.backgroundTasks).toMatchObject([{ id: 'child', status: 'running', waiting: true }])
    finish('child')
    await session.closeTurnCard()
  })

  test('the summary is inserted once after the clock, while tools, plans and replies stay above it', async () => {
    const { session, proc, launch, finish } = setup('bg_after_footer')
    try {
      proc.emit('bg_task_started', { task_id: 'fg', task_type: 'local_bash', description: '前台' })
      finish('fg')
      expect(panelWrites('bg_after_footer')).toHaveLength(0)
      launch('shell')
      launch('child', 'local_agent')
      proc.emit('turn_plan_updated', { plan: [{ step: '计划', status: 'inProgress' }] })
      proc.emit('assistant_text', { text: '主回复', parentToolUseId: null })
      proc.emit('assistant_block_stop', { parentToolUseId: null })
      await cardkit.flush('bg_after_footer')
      const writes = panelWrites('bg_after_footer')
      expect(writes.filter(call => call.method === 'POST')).toHaveLength(1)
      expect(writes[0]!.body).toMatchObject({ type: 'insert_after', target_element_id: 'footer' })
      const panel = latest('bg_after_footer')
      expect(panel.expanded).toBe(false)
      expectTaskCounts(panel, [1, 0, 0], [1, 0, 0])
      expect(panel.elements).toHaveLength(2)
      expect(JSON.stringify(panel)).not.toContain('前台')
      expect(calls.find(call => String(call.body?.elements).includes('主回复'))?.body.target_element_id).toBe('plan_live')
      expect(sentCards).toHaveLength(0)
      expect(session.currentTurn.toolByUseId.size).toBe(0)
    } finally { await session.stop('测试完成', { announce: false }) }
  })

  test('opening-window events land even when the child finishes before card conversion; finished rows do not carry to a new turn', async () => {
    const { session, proc, launch, finish, open } = setup('bg_open', false)
    const opening = open()
    launch('fast', 'local_agent')
    finish('fast')
    proc.emit('bg_task_started', { task_id: 'build', task_type: 'local_bash', description: '后台构建' })
    proc.emit('bg_task_updated', { task_id: 'build', patch: { is_backgrounded: true } })
    const first = await opening
    await session.backgroundSync
    const panel = latest(first.cardId)
    expect(panel.elements).toHaveLength(2)
    expect(JSON.stringify(panel)).toContain('>已完成</text_tag>')
    expect(sentCards).toHaveLength(1)
    await session.closeTurnCard()
    expect(session.backgroundRefreshTimer).toBeNull()
    const second = await open()
    await session.backgroundSync
    expect(cardkit.isDisposed(first.cardId)).toBe(true)
    const retired = latest(first.cardId)
    expectTaskCounts(retired, [0, 0, 0], [0, 1, 0], [1, 0])
    expect(retired.elements).toHaveLength(1)
    expect(JSON.stringify(retired)).toContain('任务 fast')
    expect(JSON.stringify(retired)).toContain('已完成')
    expect(JSON.stringify(retired)).not.toContain('后台构建')
    const oldWrites = calls.filter(call => call.path.startsWith(`/cards/${first.cardId}/`))
    expect(JSON.parse(oldWrites.at(-1)!.body.settings)).toEqual({ config: { streaming_mode: false } })
    expectTaskCounts(latest(second.cardId), [1, 0, 0], [0, 0, 0])
    expect(sentCards).toHaveLength(2)
    finish('build')
    await session.closeTurnCard()
    const third = await open()
    await session.backgroundSync
    expect(panelWrites(third.cardId)).toHaveLength(0)
    await session.closeTurnCard()
    await session.showBackgroundTaskDetail(detailId(panel, panel.elements.findIndex((row: any) => JSON.stringify(row).includes('fast'))))
    expect(JSON.stringify(sentCards.at(-1))).toContain('完成结果')
  })

  test('summary reflects work finishing during turn close but excludes jobs from the next turn', async () => {
    const { session, launch, finish } = setup('bg_close_summary')
    launch('finished')
    finish('finished')
    launch('child', 'local_agent')
    launch('build')
    launch('watch')
    session.lastTurnUsage = { output_tokens: 420, input_tokens: 10 }
    session.footerUsageSuffix = async () => ''
    const closing = session.closeTurnCard(undefined, { hasFreshResult: true })
    finish('child')
    launch('later')
    await closing
    const settings = calls.filter(call => call.path === '/cards/bg_close_summary/settings')
      .map(call => JSON.parse(call.body.settings).config).find(config => config.summary && config.streaming_mode === false)
    expect(settings.summary.content).toMatch(/^✅ · ⏱ .+ · 📶 420 · ⏳2$/)
    await session.stop('测试结束', { announce: false })
  })

  test('live child state changes refresh the preview, not progress, model or time alone', async () => {
    const { session, proc, launch, finish } = setup('bg_live_preview')
    const preview = spyOn(cardkit, 'patchSummaryThrottled')
    try {
      launch('worker', 'local_agent')
      await session.backgroundSync
      expect(preview.mock.calls.at(-1)?.[1]).toBe('🤖1')
      const count = preview.mock.calls.length
      proc.emit('bg_task_progress', { task_id: 'worker', summary: '工作细节' })
      proc.emit('bg_task_updated', { task_id: 'worker', patch: { effort: 'medium' } })
      await session.backgroundSync
      expect(preview.mock.calls).toHaveLength(count)
      proc.emit('bg_task_updated', { task_id: 'worker', patch: { waiting: true } })
      expect(preview.mock.calls).toHaveLength(count)
      launch('review', 'local_agent')
      launch('verify', 'local_agent')
      launch('build')
      proc.emit('bg_task_settled', { task_id: 'build', status: 'failed' })
      expect(preview.mock.calls.at(-1)?.[1]).toBe('🤖3 ❌1')
      await session.backgroundSync
      expectTaskCounts(latest('bg_live_preview'), [0, 0, 1], [3, 0, 0])
      finish('worker')
      finish('review')
      finish('verify')
      expect(preview.mock.calls.at(-1)?.[1]).toBe('❌1')
      for (const [, content] of preview.mock.calls) expect(content).not.toMatch(/<[^>]+>|\*\*|\n|\p{Script=Han}|[🔵🟠🟢🔴🟣⚪]/u)
    } finally {
      preview.mockRestore()
      await session.closeTurnCard()
    }
  })

  test('the running preview shows the total after the last successful task finishes', async () => {
    const { session, launch, finish } = setup('bg_live_all_done')
    const preview = spyOn(cardkit, 'patchSummaryThrottled')
    try {
      launch('worker', 'local_agent')
      launch('build')
      expect(preview.mock.calls.at(-1)?.[1]).toBe('🤖1·⏳1')
      finish('worker')
      expect(preview.mock.calls.at(-1)?.[1]).toBe('⏳1')
      finish('build')
      expect(preview.mock.calls.at(-1)?.[1]).toBe('✓2')
    } finally {
      preview.mockRestore()
      await session.closeTurnCard()
    }
  })

  test('a nested child launched after turn close stays with its parent, even if the parent finishes first', async () => {
    const { session, proc, launch, finish, open } = setup('bg_retained_parent')
    const summary = () => calls.filter(call => call.path === '/cards/bg_retained_parent/settings')
      .map(call => JSON.parse(call.body.settings).config)
      .filter(settings => settings.streaming_mode === false && settings.summary).at(-1)?.summary.content
    launch('parent', 'local_agent')
    await session.closeTurnCard()
    expect(summary()).toEndWith('🤖1')
    proc.emit('bg_task_started', {
      task_id: 'nested', tool_use_id: 'nested-tool', parent_task_id: 'parent',
      task_type: 'local_agent', description: '子代理继续派发的任务', is_backgrounded: true,
    })
    await session.backgroundSync
    const panel = latest('bg_retained_parent')
    expectTaskCounts(panel, [0, 0, 0], [2, 0, 0])
    expect(summary()).toEndWith('🤖2')
    const nestedId = detailId(panel, 1)
    finish('parent')
    await session.backgroundSync
    expect(cardkit.isDisposed('bg_retained_parent')).toBe(false)
    expectTaskCounts(latest('bg_retained_parent'), [0, 0, 0], [1, 1, 0])
    expect(detailId(latest('bg_retained_parent'))).toBe(nestedId)
    expect(summary()).toEndWith('🤖1')
    finish('nested', '嵌套任务已完成')
    await session.backgroundSync
    expectTaskCounts(latest('bg_retained_parent'), [0, 0, 0], [0, 2, 0])
    expect(summary()).not.toContain('🤖')
    const next = await open()
    await session.backgroundSync
    expect(cardkit.isDisposed('bg_retained_parent')).toBe(true)
    expect(JSON.stringify(latest('bg_retained_parent'))).not.toContain('触发 #')
    expect(panelWrites(next.cardId)).toHaveLength(0)
    await session.closeTurnCard()
    await session.showBackgroundTaskDetail(nestedId)
    expect(JSON.stringify(sentCards.at(-1))).toContain('嵌套任务已完成')
  })

  test('a closed card keeps duration and output tokens as children wait, resume, fail and finish', async () => {
    const { session, proc, launch, finish } = setup('bg_recount')
    launch('one', 'local_agent')
    launch('two', 'local_agent')
    launch('shell')
    session.lastTurnUsage = { output_tokens: 420, input_tokens: 10 }
    session.footerUsageSuffix = async () => ''
    await session.closeTurnCard(undefined, { hasFreshResult: true })
    const preview = () => calls.filter(c => c.path === '/cards/bg_recount/settings')
      .map(c => JSON.parse(c.body.settings).config)
      .filter(c => c.streaming_mode === false && c.summary).at(-1)?.summary.content
    expect(preview()).toMatch(/^✅ · ⏱ .+ · 📶 420 · 🤖2·⏳1$/)
    const fixed = preview().split(' · 🤖')[0]
    proc.emit('bg_task_updated', { task_id: 'one', patch: { status: 'running', waiting: true } })
    await session.backgroundSync
    expect(preview()).toBe(fixed + ' · 🤖2·⏳1')
    proc.emit('bg_task_updated', { task_id: 'one', patch: { status: 'paused', waiting: false } })
    await session.backgroundSync
    expect(preview()).toBe(fixed + ' · 🤖1·⏳1 · ❌1')
    expectTaskCounts(latest('bg_recount'), [1, 0, 0], [1, 0, 1])
    proc.emit('bg_task_updated', { task_id: 'one', patch: { status: 'running' } })
    await session.backgroundSync
    expect(preview()).toBe(fixed + ' · 🤖2·⏳1')
    finish('two')
    await session.backgroundSync
    expect(preview()).toBe(fixed + ' · 🤖1·⏳1')
    proc.emit('bg_task_settled', { task_id: 'one', status: 'failed' })
    await session.backgroundSync
    expect(preview()).toBe(fixed + ' · ⏳1 · ❌1')
    proc.emit('bg_task_settled', { task_id: 'shell', status: 'stopped' })
    await session.backgroundSync
    expect(preview()).toBe(fixed + ' · ❌2')
    expectTaskCounts(latest('bg_recount'), [0, 0, 1], [0, 1, 1])
    await session.resetBackgroundTasks()
    expect(cardkit.isDisposed('bg_recount')).toBe(true)
  })

  test('summary uses the native process count once, and urgent notices keep their original preview', async () => {
    const { session, proc, launch, finish, open } = setup('bg_close_native')
    let reads = 0
    ;(proc as any).backgroundProcessCount = async () => { reads++; return 4 }
    launch('child', 'local_agent')
    await session.closeTurnCard()
    const summary = (cardId: string) => calls.filter(call => call.path === `/cards/${cardId}/settings`)
      .map(call => JSON.parse(call.body.settings).config).find(config => config.summary && config.streaming_mode === false)
      .summary.content
    expect(summary('bg_close_native')).toEndWith('🤖1·⏳4')
    const next = await open()
    next.agentNotice = '请查看检查结果'
    await session.closeTurnCard()
    expect(summary(next.cardId)).toBe('请查看检查结果（bg_close_native）')
    expect(reads).toBe(1)
    finish('child')
    await session.backgroundSync
    const seals = calls.filter(call => call.path === `/cards/${next.cardId}/settings`)
      .map(call => JSON.parse(call.body.settings).config).filter(value => value.streaming_mode === false && value.summary)
    expect(seals.map(item => item.summary.content)).toEqual(['请查看检查结果（bg_close_native）'])
  })

  test('retiring a long list counts moved work but paginates only finished rows', async () => {
    const { session, launch, finish, open } = setup('bg_transfer_many', false)
    launch('carry-A')
    for (let i = 0; i < 13; i++) {
      launch(`done-${i}`)
      finish(`done-${i}`)
    }
    launch('carry-B', 'local_agent')
    launch('carry-C', 'local_agent')
    const first = await open()
    await session.closeTurnCard()
    const opening = open()
    launch('new')
    const second = await opening
    await session.backgroundSync
    const old = latest(first.cardId)
    expectTaskCounts(old, [0, 13, 0], [0, 0, 0], [1, 2])
    expect(JSON.stringify(old)).not.toContain('carry-')
    expect(JSON.stringify(old)).not.toContain('任务 new')
    expect(old.elements.at(-1).text.content).toBe('查看其余 1 项')
    await session.showBackgroundTaskDetail(old.elements.at(-1).behaviors[0].value.detail_id)
    expect(JSON.stringify(sentCards.at(-1))).toContain('done-12')
    expect(JSON.stringify(sentCards.at(-1))).not.toContain('carry-')
    expectTaskCounts(latest(second.cardId), [2, 0, 0], [2, 0, 0])
    expect(latest(second.cardId).elements).toHaveLength(4)
    for (const id of ['carry-A', 'carry-B', 'carry-C', 'new']) finish(id)
    await session.closeTurnCard()
    expect(latest(first.cardId)).toEqual(old)
  })

  test('a resumed child does not re-enter the old overflow or change the recorded transfer count', async () => {
    const { session, proc, launch, finish, open } = setup('bg_retired_overflow', false)
    for (let i = 0; i < 12; i++) {
      launch('failed-' + i)
      proc.emit('bg_task_settled', { task_id: 'failed-' + i, status: 'failed' })
    }
    launch('paused', 'local_agent')
    proc.emit('bg_task_updated', { task_id: 'paused', patch: { status: 'paused' } })
    launch('done')
    finish('done')
    launch('running', 'local_agent')
    const first = await open()
    await session.closeTurnCard()
    const next = await open()
    await session.backgroundSync
    const old = latest(first.cardId)
    expectTaskCounts(old, [0, 1, 12], [0, 0, 1], [0, 1])
    const button = old.elements.at(-1).behaviors[0].value.detail_id
    proc.emit('bg_task_updated', { task_id: 'paused', patch: { status: 'running' } })
    await session.backgroundSync
    expectTaskCounts(latest(next.cardId), [0, 0, 0], [2, 0, 0])
    await session.showBackgroundTaskDetail(button)
    const overflow = (sentCards.at(-1) as any).body.elements[0]
    expectTaskCounts(overflow, [0, 1, 0], [0, 0, 0])
    expect(JSON.stringify(overflow)).toContain('任务 done')
    expect(JSON.stringify(overflow)).not.toMatch(/paused|执行中|↪/)
    finish('running')
    finish('paused')
    await session.closeTurnCard()
    expect(latest(first.cardId)).toEqual(old)
  })

  test('command details use the matching script across promotion, reversed events and missing tool ids', async () => {
    const { session, proc, finish } = setup('bg_script')
    const tool = (id: string, command: string) => proc.emit('tool_use', {
      id, name: 'Bash', input: { command }, parentToolUseId: null,
    })
    const start = (id: string, tool_use_id?: string) => proc.emit('bg_task_started', {
      task_id: id, tool_use_id, task_type: 'local_bash', description: '检查环境', is_backgrounded: false,
    })
    tool('A', '# desc: 检查环境\necho first\n  echo second')
    start('one', 'A')
    start('two', 'B')
    tool('B', 'echo other')
    tool('C', 'echo receipt')
    start('three')
    tool('D', 'echo early-receipt')
    proc.emit('tool_result', { tool_use_id: 'D', content: 'launch', is_error: false,
      parentToolUseId: null, structured: { backgroundTaskId: 'four' } })
    // Only D has been confirmed in the background. Its later start must
    // fill in this same row, even when the other commands are promoted.
    await session.backgroundSync
    const first = latest('bg_script')
    expectTaskCounts(first, [1, 0, 0], [0, 0, 0])
    start('four')
    for (const id of ['one', 'two', 'three', 'four']) {
      proc.emit('bg_task_updated', { task_id: id, patch: { is_backgrounded: true } })
    }
    proc.emit('tool_result', { tool_use_id: 'C', content: 'launch', is_error: false,
      parentToolUseId: null, structured: { backgroundTaskId: 'three' } })
    await session.backgroundSync
    const panel = latest('bg_script')
    expectTaskCounts(panel, [4, 0, 0], [0, 0, 0])
    expect(detailId(panel)).toBe(detailId(first))
    expect(JSON.stringify(panel)).not.toContain('echo')
    for (const [index, command] of ['echo early-receipt', 'echo first\n  echo second', 'echo other', 'echo receipt'].entries()) {
      await session.showBackgroundTaskDetail(detailId(panel, index))
      const body = (sentCards.at(-1) as any).body.elements[1].content
      expect(body).toContain('执行脚本')
      expect(body).toContain(command)
    }
    for (const id of ['one', 'two', 'three', 'four']) finish(id)
    await session.closeTurnCard()
  })

  test('a child identified only by its task id keeps tools, replies and nested assignments off the main card', async () => {
    const { session, proc, finish, launch } = setup('bg_child_only')
    launch('child', 'local_agent')
    proc.emit('tool_use', { id: 'step', name: 'Bash', input: { command: 'echo example' }, parentToolUseId: 'child' })
    proc.emit('tool_result', { tool_use_id: 'step', content: 'example output', is_error: false, parentToolUseId: 'child' })
    proc.emit('assistant_text', { text: '检查中', parentToolUseId: 'child' })
    proc.emit('tool_use', { id: 'nested', name: 'Agent', input: { prompt: '单独检查变更' }, parentToolUseId: 'child' })
    proc.emit('bg_task_started', { task_id: 'grandchild', tool_use_id: 'nested', parent_task_id: 'child',
      task_type: 'local_agent', description: '复核', model: 'sonnet' })
    await session.backgroundSync
    const panel = latest('bg_child_only')
    expect(session.currentTurn.toolByUseId.size).toBe(0)
    expect(JSON.stringify(calls)).not.toContain('example output')
    await session.showBackgroundTaskDetail(detailId(panel))
    const parent = JSON.stringify(sentCards.at(-1))
    for (const text of ['检查中', 'echo example', 'example output']) expect(parent).toContain(text)
    await session.showBackgroundTaskDetail(detailId(panel, 1))
    const child = JSON.stringify(sentCards.at(-1))
    expect(child).not.toMatch(/未指定|MISS/)
    expect(child).toContain('单独检查变更')
    expect(child).not.toContain('example output')
    finish('grandchild')
    finish('child')
    await session.closeTurnCard()
  })

  test('Claude distinguishes omitted, requested and applied effort and keeps child text outside the main answer', async () => {
    const { session, proc, finish } = setup('bg_launch_effort')
    for (const id of ['auto', 'explicit']) {
      proc.emit('tool_use', { id, name: 'Agent', parentToolUseId: null, input: {
        model: 'sonnet', description: id, ...(id === 'explicit' ? { effort: 'max' } : {}),
      } })
      proc.emit('bg_task_started', { task_id: `task-${id}`, tool_use_id: id, task_type: 'local_agent', description: id })
    }
    await session.backgroundSync
    const panel = latest('bg_launch_effort')
    expect(JSON.stringify(panel.elements[0])).not.toMatch(/未指定|MISS/)
    expect(JSON.stringify(panel.elements[1])).toContain('sonnet/请求 max')
    await session.showBackgroundTaskDetail(detailId(panel))
    expect(JSON.stringify(sentCards.at(-1))).not.toMatch(/未指定|MISS/)
    proc.emit('assistant_text', { text: '子代理公开进展', parentToolUseId: 'auto' })
    proc.emit('bg_task_updated', { task_id: 'task-auto', patch: { effort: 'high' } })
    proc.emit('bg_task_updated', { task_id: 'task-explicit', patch: { effort: 'low' } })
    await session.backgroundSync
    const active = JSON.stringify(latest('bg_launch_effort'))
    expect(active).toContain('sonnet/high')
    expect(active).toContain('sonnet/low')
    expect(active).not.toContain('请求 max')
    expect(active).not.toContain('未指定')
    expect(JSON.stringify(calls)).not.toContain('子代理公开进展')
    expect(session.currentTurn.currentAssistantText).toBeFalsy()
    await session.refreshBackgroundTaskDetail(detailId(panel), 'om_status_1')
    expect(JSON.stringify(updatedCards.at(-1))).toContain('子代理公开进展')
    proc.emit('tool_result', { tool_use_id: 'auto', parentToolUseId: null, is_error: false, content: '返回',
      structured: { status: 'completed', totalToolUseCount: 3, totalTokens: 480, totalDurationMs: 1700,
        content: [{ type: 'text', text: '完整报告' }, { type: 'thinking', thinking: '不可见' }] } })
    finish('task-auto', '完成通知')
    finish('task-explicit')
    await session.closeTurnCard()
    await session.refreshBackgroundTaskDetail(detailId(panel), 'om_status_1')
    const detail = JSON.stringify(updatedCards.at(-1))
    for (const text of ['完整报告', '完成通知', '工具 3 次', '480 tokens', '推理强度 high']) expect(detail).toContain(text)
    expect(detail).not.toContain('不可见')
  })

  test('buttons follow native id binding, isolate chats, and keep separate follow-up results', async () => {
    const { session, proc, finish, launch } = setup('bg_details')
    const other = new Session('second', 'other_chat')
    proc.emit('tool_use', { id: 'internal-tool-id', name: 'Agent',
      input: { description: '检查接口', model: 'sonnet', run_in_background: true }, parentToolUseId: null })
    await session.backgroundSync
    const first = latest('bg_details')
    const id = detailId(first)
    expect(JSON.stringify(first)).not.toContain('internal-tool-id')
    expect(JSON.stringify(first)).toContain('sonnet')
    await expect(other.showBackgroundTaskDetail(id)).rejects.toThrow('已过期')
    await expect(session.showBackgroundTaskDetail('internal-tool-id')).rejects.toThrow('已过期')
    proc.emit('tool_result', { tool_use_id: 'internal-tool-id', is_error: false, parentToolUseId: null,
      structured: { status: 'async_launched', agentId: 'native', resolvedModel: 'real-model' } })
    proc.emit('bg_task_progress', { task_id: 'native', summary: '正在核对返回值' })
    await cardkit.flush('bg_details')
    const before = calls.length
    await session.showBackgroundTaskDetail(id)
    expect(sentCards).toHaveLength(1)
    expect((sentCards[0] as any).body.elements[0].columns[1].elements[0].behaviors[0].value)
      .toEqual({ kind: 'background_detail_refresh', detail_id: id })
    expect(JSON.stringify(sentCards[0])).toContain('正在核对返回值')
    expect(JSON.stringify(sentCards[0])).toContain('real-model')
    expect(JSON.stringify(latest('bg_details'))).not.toContain('正在核对返回值')
    expect(calls).toHaveLength(before)
    expect(updatedCards).toHaveLength(0)
    finish('native', '第一轮独立结果')
    launch('native', 'local_agent')
    finish('native', '第二轮独立结果')
    await session.backgroundSync
    const panel = latest('bg_details')
    expect(panel.elements).toHaveLength(2)
    expect(detailId(panel)).toBe(id)
    expect(detailId(panel, 1)).not.toBe(id)
    await session.closeTurnCard()
    await session.showBackgroundTaskDetail(id)
    await session.showBackgroundTaskDetail(detailId(panel, 1))
    expect(JSON.stringify(sentCards[1])).toContain('第一轮独立结果')
    expect(JSON.stringify(sentCards[2])).toContain('第二轮独立结果')
    expect(JSON.stringify(sentCards[0])).not.toContain('第一轮独立结果')
    expect(updatedCards).toHaveLength(0)
    await expect(other.refreshBackgroundTaskDetail(id, 'om_status_1')).rejects.toThrow('已过期')
    await expect(session.refreshBackgroundTaskDetail(id, 'main')).rejects.toThrow('已过期')
    await expect(session.refreshBackgroundTaskDetail(detailId(panel, 1), 'om_status_1')).rejects.toThrow('已过期')
    await session.refreshBackgroundTaskDetail(id, 'om_status_1')
    expect(updatedCards.map(([id]) => id)).toEqual(['om_status_1'])
    expect(JSON.stringify(updatedCards[0])).toContain('第一轮独立结果')
    expect(JSON.stringify(updatedCards[0])).not.toContain('第二轮独立结果')
    const send = spyOn(feishu, 'sendCard').mockImplementation(async (_chatId, _card, onFailure) => {
      onFailure?.({ code: 230025, message: 'send rejected' })
      return null
    })
    try { await expect(session.showBackgroundTaskDetail(id)).rejects.toThrow('send rejected') }
    finally { send.mockRestore() }
  })

  test('each detail refresh reads late assignment, progress and final result without rewriting the main panel', async () => {
    const { session, proc, finish } = setup('bg_watch')
    proc.emit('bg_task_started', { task_id: 'worker', tool_use_id: 'launch', task_type: 'local_agent',
      description: '校对页码', model: 'resolved-model', is_backgrounded: true })
    await session.backgroundSync
    const id = detailId(latest('bg_watch'))
    await session.showBackgroundTaskDetail(id)
    proc.emit('tool_use', { id: 'launch', name: 'Agent',
      input: { description: '启动', model: 'requested-model', prompt: '逐页核对目录里的页码' }, parentToolUseId: null })
    await session.backgroundSync
    expect(JSON.stringify(latest('bg_watch'))).toContain('resolved-model')
    const before = panelWrites('bg_watch').length
    expect(updatedCards).toHaveLength(0)
    await session.refreshBackgroundTaskDetail(id, 'om_status_1')
    expect(session.backgroundTasks).toHaveLength(1)
    expect(JSON.stringify(updatedCards.at(-1))).toContain('逐页核对目录里的页码')
    expect(JSON.stringify(updatedCards.at(-1))).toContain('resolved-model')
    expect(JSON.stringify(updatedCards.at(-1))).not.toContain('requested-model')
    await session.showBackgroundTaskDetail(id)
    proc.emit('bg_task_progress', { task_id: 'worker', summary: '检查到第八页' })
    expect(updatedCards).toHaveLength(1)
    await session.refreshBackgroundTaskDetail(id, 'om_status_2')
    expect(JSON.stringify(updatedCards.at(-1))).toContain('检查到第八页')
    expect(panelWrites('bg_watch')).toHaveLength(before)
    await session.closeTurnCard()
    finish('worker', '核对完毕')
    expect(updatedCards).toHaveLength(2)
    await session.refreshBackgroundTaskDetail(id, 'om_status_1')
    await session.refreshBackgroundTaskDetail(id, 'om_status_2')
    const final = updatedCards.filter(([, card]) => JSON.stringify(card).includes('核对完毕'))
    expect(final.map(([id]) => id).sort()).toEqual(['om_status_1', 'om_status_2'])
    expect(sentCards).toHaveLength(2)
  })

  test('a child effort-only change refreshes its row and appears on demand in the original detail', async () => {
    const { session, proc, finish } = setup('bg_effort')
    proc.emit('bg_task_started', { task_id: 'worker', task_type: 'local_agent', model: 'gpt-6.3-astra',
      description: '检查登录流程', is_backgrounded: true })
    await session.backgroundSync
    const id = detailId(latest('bg_effort'))
    await session.showBackgroundTaskDetail(id)
    const before = panelWrites('bg_effort').length
    proc.emit('bg_task_updated', { task_id: 'worker', patch: { effort: 'low' } })
    await session.backgroundSync
    expect(updatedCards).toHaveLength(0)
    expect(panelWrites('bg_effort')).toHaveLength(before + 1)
    const panel = latest('bg_effort')
    expect(detailId(panel)).toBe(id)
    expect(panel.elements[0].columns[0].elements[0].text).toMatchObject({ lines: 2, content: '🤖  检查登录流程' })
    expect(JSON.stringify(panel)).toContain('gpt-6.3-astra/low')
    await session.refreshBackgroundTaskDetail(id, 'om_status_1')
    expect(JSON.stringify(updatedCards.at(-1))).toContain('推理强度 low')
    finish('worker')
    await session.closeTurnCard()
    expect(updatedCards).toHaveLength(1)
    await session.refreshBackgroundTaskDetail(id, 'om_status_1')
    expect(JSON.stringify(updatedCards.at(-1))).toContain('推理强度 low')
  })

  test('progress and completion during a detail send cause no automatic patches', async () => {
    const { session, proc, launch, finish } = setup('bg_detail_pending')
    launch('worker', 'local_agent')
    await session.backgroundSync
    const id = detailId(latest('bg_detail_pending'))
    const sending = session.showBackgroundTaskDetail(id)
    proc.emit('bg_task_progress', { task_id: 'worker', summary: '发送期间的进度' })
    finish('worker', '最终报告')
    await sending
    expect(updatedCards).toHaveLength(0)
    await session.refreshBackgroundTaskDetail(id, 'om_status_1')
    expect(updatedCards).toHaveLength(1)
    expect(JSON.stringify(updatedCards[0])).toContain('最终报告')
    await session.closeTurnCard()
  })

  test('detail elapsed time and shutdown status change only on manual refresh, even after the turn ends', async () => {
    const { session, launch } = setup('bg_detail_clock')
    launch('timer', 'local_agent')
    await session.closeTurnCard()
    const id = detailId(latest('bg_detail_clock'))
    const timer = spyOn(globalThis, 'setTimeout')
    const start = session.backgroundTasks[0].startedAt
    const clock = spyOn(Date, 'now').mockReturnValue(start)
    try {
      await session.showBackgroundTaskDetail(id)
      expect(timer.mock.calls.some(([, ms]) => ms === 30_000)).toBe(false)
      clock.mockReturnValue(start + 30_000)
      await session.refreshBackgroundTaskDetail(id, 'om_status_1')
      expect(JSON.stringify(updatedCards[0])).toContain('已用 30s')
      await session.resetBackgroundTasks()
      expect(updatedCards).toHaveLength(1)
      await session.refreshBackgroundTaskDetail(id, 'om_status_1')
      expect(updatedCards.map(([id]) => id)).toEqual(['om_status_1', 'om_status_1'])
      expect(JSON.stringify(updatedCards.at(-1))).toContain('已终止')
    } finally { timer.mockRestore(); clock.mockRestore() }
  })

  test.each(['exit', 'disposed', 'disbanded'])('a pending detail send stays a snapshot after %s without blocking cleanup', async mode => {
    const { session, proc, launch } = setup('bg_late_detail')
    launch('child', 'local_agent')
    await session.closeTurnCard()
    const id = detailId(latest('bg_late_detail'))
    let release!: (messageId: string) => void
    const ack = new Promise<string>(resolve => { release = resolve })
    const send = spyOn(feishu, 'sendCard').mockImplementation(async (_chatId, card) => {
      sentCards.push(card)
      return ack
    })
    const sending = session.showBackgroundTaskDetail(id)
    try {
      expect(JSON.stringify(sentCards[0])).toContain('正在执行')
      if (mode === 'disbanded') {
        await session.stop('群已解散', { announce: false, chatGone: true })
      } else {
        proc.alive = false
        proc.emit('exit', { code: 1, signal: null, expected: false })
        await waitUntil(() => session.backgroundTasks.length === 0)
        expect(JSON.stringify(latest('bg_late_detail'))).toContain('已终止')
        if (mode === 'disposed') session.dispose()
      }
      expect(updatedCards).toHaveLength(0)
      release('om_delayed_detail')
      await sending
      expect(updatedCards).toHaveLength(0)
      if (mode === 'exit') {
        await session.refreshBackgroundTaskDetail(id, 'om_delayed_detail')
        expect(JSON.stringify(updatedCards[0])).toContain('已终止')
      } else {
        await expect(session.refreshBackgroundTaskDetail(id, 'om_delayed_detail')).rejects.toThrow('已过期')
        expect(updatedCards).toHaveLength(0)
      }
    } finally {
      release('om_delayed_detail')
      send.mockRestore()
      await Promise.allSettled([sending, session.lifecycleTail])
    }
  })

  test('opening and refreshing a child detail never publishes Read results or failure bodies', async () => {
    const { session, proc, finish } = setup('bg_read_privacy')
    proc.emit('bg_task_started', { task_id: 'worker', task_type: 'local_agent', tool_use_id: 'launch',
      description: '检查读取范围', is_backgrounded: true })
    const read = (id: string, content: unknown, is_error: boolean) => {
      proc.emit('tool_use', { id, name: 'Read', parentToolUseId: 'launch',
        input: { file_path: 'sample.ts', offset: 20, limit: 4 } })
      proc.emit('tool_result', { tool_use_id: id, parentToolUseId: 'launch', content, is_error })
    }
    read('plain', 'PRIVATE_READ_BODY', false)
    await session.backgroundSync
    const id = detailId(latest('bg_read_privacy'))
    await session.showBackgroundTaskDetail(id)
    expect(JSON.stringify(sentCards[0])).toContain('已读取')
    read('blocks', [{ type: 'text', text: 'PRIVATE_READ_BLOCK' }], false)
    read('failed', { reason: 'PRIVATE_READ_FAILURE' }, true)
    finish('worker')
    await session.closeTurnCard()
    await session.refreshBackgroundTaskDetail(id, 'om_status_1')
    const refreshed = JSON.stringify(updatedCards.at(-1))
    expect(refreshed).toContain('sample.ts')
    expect(refreshed).toContain('读取失败')
    expect(JSON.stringify([session.backgroundTasks, sentCards, updatedCards, calls])).not.toContain('PRIVATE_READ_')
  })

  test('history eviction frees expired scripts and task records without resurrecting them on the next event', async () => {
    const { session, proc, launch, finish, open } = setup('bg_prune', false)
    launch('live', 'local_agent')
    launch('provisional', 'local_agent')
    proc.emit('bg_task_updated', { task_id: 'provisional', patch: { status: 'completed', end_time: 1 } })
    for (let i = 0; i < 300; i++) {
      const command = 'echo ' + i + 'x'.repeat(16384)
      session.rememberBackgroundInput('tool-' + i, { command })
      proc.emit('bg_task_started', { task_id: 'task-' + i, task_type: 'local_bash', tool_use_id: 'tool-' + i,
        is_backgrounded: true, description: '命令 ' + i })
      finish('task-' + i)
    }
    const first = await open()
    await session.backgroundSync
    const panel = session.backgroundPanel
    expect(panel.page.rows.length).toBe(302)
    const expired = panel.latest.get('tool-0').detailId
    const kept = panel.latest.get('tool-299').detailId
    await session.closeTurnCard()
    const second = await open()
    await session.backgroundSync
    expect(cardkit.isDisposed(first.cardId)).toBe(true)
    expect(panel.latest.size).toBe(128)
    expect(panel.history.size).toBe(128)
    expect(session.backgroundTasks.length).toBe(128)
    expect(panel.latest.has('tool-0')).toBe(false)
    expect(session.backgroundInputs.has('tool-100')).toBe(false)
    expect(session.backgroundTasks.some((t: any) => t.id === 'task-0')).toBe(false)
    await expect(session.showBackgroundTaskDetail(expired)).rejects.toThrow('过期')
    await session.showBackgroundTaskDetail(kept)
    expect(JSON.stringify(sentCards.at(-1))).toContain('echo 299')
    proc.emit('bg_task_updated', { task_id: 'provisional', patch: { status: 'running', waiting: true } })
    finish('task-0')
    await session.backgroundSync
    expectTaskCounts(latest(second.cardId), [0, 0, 0], [2, 0, 0])
    expect(panel.latest.size).toBe(128)
    finish('live')
    finish('provisional')
    await session.closeTurnCard()
  })

  test('detail message history is bounded even for repeated opens of the same row', async () => {
    const { session, launch, finish } = setup('bg_detail_dispose')
    launch('child', 'local_agent')
    finish('child')
    await session.closeTurnCard()
    const id = detailId(latest('bg_detail_dispose'))
    for (let i = 0; i < 129; i++) await session.showBackgroundTaskDetail(id)
    await expect(session.refreshBackgroundTaskDetail(id, 'om_status_1')).rejects.toThrow('已过期')
    await session.refreshBackgroundTaskDetail(id, 'om_status_129')
    expect(updatedCards.map(([id]) => id)).toEqual(['om_status_129'])
  })

  test('a failed detail refresh surfaces the diagnostic, allows retry and leaves the main panel working', async () => {
    const { session, proc, launch, finish } = setup('bg_detail_failed')
    launch('task', 'local_agent')
    await session.backgroundSync
    const id = detailId(latest('bg_detail_failed'))
    await session.showBackgroundTaskDetail(id)
    setUpdateCardHandler(async () => { throw new Error('message.patch rejected') })
    try {
      proc.emit('bg_task_progress', { task_id: 'task', summary: '触发写入' })
      await expect(session.refreshBackgroundTaskDetail(id, 'om_status_1')).rejects.toThrow('message.patch rejected')
    } finally { setUpdateCardHandler(null) }
    finish('task')
    await session.closeTurnCard()
    expect(updatedCards).toHaveLength(1)
    await session.refreshBackgroundTaskDetail(id, 'om_status_1')
    expect(updatedCards.map(([id]) => id)).toEqual(['om_status_1', 'om_status_1'])
    expect(JSON.stringify(updatedCards.at(-1))).toContain('完成结果')
    expect(JSON.stringify(latest('bg_detail_failed'))).toContain('已完成')
  })

  test('stop settles the panel before the process exits and does not create a standalone card', async () => {
    const { session, proc, launch } = setup('bg_stop_order')
    launch('running')
    proc.emit('bg_task_started', { task_id: 'fg', task_type: 'local_bash', description: '前台' })
    await session.backgroundSync
    let release!: () => void
    const exiting = new Promise<void>(resolve => { release = resolve })
    const kill = proc.kill.bind(proc)
    proc.kill = async () => { await exiting; await kill() }
    const stopping = session.stop('daemon SIGTERM', { announce: false })
    try {
      await waitUntil(() => session.backgroundTasks.length === 0)
      expect(proc.isAlive()).toBe(true)
      expect(JSON.stringify(latest('bg_stop_order'))).toContain('已终止')
      expect(JSON.stringify(latest('bg_stop_order'))).not.toContain('前台')
    } finally { release(); await stopping }
    expect(session.pendingBgTasks).toEqual([])
    expect(session.backgroundRefreshTimer).toBeNull()
    expect(session.backgroundSync).toBeNull()
    expect(sentCards).toHaveLength(0)
    expect(cardkit.isDisposed('bg_stop_order')).toBe(true)
  })

  test('reset during a late settlement still writes the final stopped row before disposing', async () => {
    const { session, launch, finish } = setup('bg_pending_reset')
    launch('A')
    launch('B')
    await session.closeTurnCard()
    finish('A')
    await session.resetBackgroundTasks()
    const panel = latest('bg_pending_reset')
    expectTaskCounts(panel, [0, 1, 1], [0, 0, 0])
    expect(JSON.stringify(panel.elements[0])).toContain('任务 B')
    expect(JSON.stringify(panel.elements[0])).toContain('>已终止</text_tag>')
    expect(JSON.stringify(panel.elements[1])).toContain('任务 A')
    expect(JSON.stringify(panel.elements[1])).toContain('>已完成</text_tag>')
    expect(cardkit.isDisposed('bg_pending_reset')).toBe(true)
    expect(sentCards).toHaveLength(0)
  })

  test('a capacity failure arriving after turn close is reported if no continuation can take over', async () => {
    const { session, launch, finish, open } = setup('bg_late_full', false)
    const turn = await open()
    launch('child', 'local_agent')
    await session.backgroundSync
    const base = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname.endsWith('/elements/background_tasks')) {
        return Response.json({ code: 200860, msg: 'card over max size' })
      }
      return base(input, init)
    }) as typeof fetch
    finish('child')
    await session.closeTurnCard()
    expect(sentCards).toHaveLength(1)
    expect(sentRawTexts).toHaveLength(1)
    expect(sentRawTexts[0]).toContain('200860')
    expect(cardkit.isDisposed(turn.cardId)).toBe(true)
  })

  test('a Claude completion patch can be corrected to waiting after the main turn has closed', async () => {
    const { session, proc, launch, finish } = setup('bg_wait')
    launch('child', 'local_agent')
    await session.closeTurnCard()
    const id = detailId(latest('bg_wait'))
    proc.emit('bg_task_updated', { task_id: 'child', patch: { status: 'completed', end_time: Date.now() } })
    await session.backgroundSync
    expect(cardkit.isDisposed('bg_wait')).toBe(false)
    proc.emit('bg_task_updated', { task_id: 'child', patch: { model: 'sonnet', effort: 'high' } })
    await session.backgroundSync
    expect(cardkit.isDisposed('bg_wait')).toBe(false)
    expect(JSON.stringify(latest('bg_wait'))).toContain('sonnet/high')
    proc.emit('bg_task_updated', { task_id: 'child', patch: { status: 'running', waiting: true } })
    await session.backgroundSync
    const panel = latest('bg_wait')
    expectTaskCounts(panel, [0, 0, 0], [1, 0, 0])
    expect(panel.elements).toHaveLength(1)
    expect(detailId(panel)).toBe(id)
    expect(JSON.stringify(panel)).toContain('>执行中</text_tag>')
    finish('child')
    await session.backgroundSync
    expectTaskCounts(latest('bg_wait'), [0, 0, 0], [0, 1, 0])
    expect(JSON.stringify(latest('bg_wait'))).toContain('任务 child')
    expect(JSON.stringify(latest('bg_wait'))).toContain('>已完成</text_tag>')
    proc.emit('init', { session_id: proc.sessionId })
    await waitUntil(() => !!session.currentTurn)
    await session.backgroundSync
    expect(JSON.stringify(latest('bg_wait'))).toContain('触发 #1')
    expect(cardkit.isDisposed('bg_wait')).toBe(true)
    await session.closeTurnCard()
  })

  test('a late Claude waiting correction restores the child on the next turn with its original detail button', async () => {
    const { session, proc, launch, finish, open } = setup('bg_wait_next', false)
    launch('child', 'local_agent')
    // Fill the detail history so the interim completion can evict the oldest button at turn change.
    for (let i = 0; i < 128; i++) {
      launch(`done-${i}`)
      finish(`done-${i}`)
    }
    const first = await open()
    await session.backgroundSync
    const id = detailId(latest(first.cardId))
    await session.closeTurnCard()
    proc.emit('bg_task_updated', { task_id: 'child', patch: { status: 'completed', end_time: Date.now() } })
    await session.backgroundSync
    const second = await open()
    await session.backgroundSync
    expect(panelWrites(second.cardId)).toHaveLength(0)
    proc.emit('bg_task_updated', { task_id: 'child', patch: { status: 'running', waiting: true, is_backgrounded: true } })
    await session.backgroundSync
    expect(panelWrites(second.cardId)).toHaveLength(1)
    const panel = latest(second.cardId)
    expect(panel.elements).toHaveLength(1)
    expect(detailId(panel)).toBe(id)
    expect(JSON.stringify(panel)).toContain('>执行中</text_tag>')
    finish('child', '跨轮完成结果')
    await session.closeTurnCard()
    await session.showBackgroundTaskDetail(id)
    expect(JSON.stringify(sentCards.at(-1))).toContain('跨轮完成结果')
    const third = await open()
    await session.backgroundSync
    expect(panelWrites(third.cardId)).toHaveLength(0)
    await session.closeTurnCard()
  })

  test('a late settlement re-closes the retained main card and removes its last running count', async () => {
    const { session, proc, launch, finish } = setup('bg_late')
    launch('job')
    await session.closeTurnCard()
    expect(cardkit.isDisposed('bg_late')).toBe(false)
    const base = globalThis.fetch
    let reopened = false
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!reopened && init?.method === 'PUT') {
        reopened = true
        return Response.json({ code: 300309, msg: 'closed' })
      }
      return base(input, init)
    }) as typeof fetch
    proc.emit('bg_task_updated', { task_id: 'job', patch: { status: 'completed', end_time: Date.now() } })
    await session.backgroundSync
    expect(cardkit.isDisposed('bg_late')).toBe(false)
    finish('job', '结算结果')
    await session.backgroundSync
    expect(reopened).toBe(true)
    expect(JSON.stringify(latest('bg_late'))).toContain('完成')
    const sealed = JSON.parse(calls.at(-1)!.body.settings).config
    expect(sealed.streaming_mode).toBe(false)
    expect(sealed.summary.content).toMatch(/^✅ · ⏱ [0-9.]+s$/)
    expect(sentCards).toHaveLength(0)
    proc.emit('init', { session_id: proc.sessionId })
    await waitUntil(() => !!session.currentTurn)
    await session.backgroundSync
    expect(cardkit.isDisposed('bg_late')).toBe(true)
    expect(JSON.stringify(latest('bg_late'))).toContain('触发 #1')
    expect(latest('bg_late').header.title.content).toStartWith('↪ ')
    expect(panelWrites(session.currentTurn.cardId)).toHaveLength(0)
    await session.showBackgroundTaskDetail(detailId(latest('bg_late')))
    expect(JSON.stringify(sentCards.at(-1))).toContain('结算结果')
    await session.closeTurnCard()
  })

  test('if no follow-up arrives the final report expires its queue without opening a turn', async () => {
    const { session, launch, finish } = setup('bg_no_followup')
    launch('worker', 'local_agent')
    await session.closeTurnCard()
    const original = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((cb: any, ms: number, ...args: any[]) =>
      original(cb, ms === 30_000 ? 2 : ms, ...args)) as typeof setTimeout)
    try {
      finish('worker')
      await session.backgroundSync
      await waitUntil(() => cardkit.isDisposed('bg_no_followup'))
      expect(session.backgroundPanel.page).toBeUndefined()
      expect(sentCards).toHaveLength(0)
      expect(JSON.stringify(latest('bg_no_followup'))).not.toContain('触发 #')
    } finally { timer.mockRestore() }
  })

  test.each(['late', 'missing', 'reset'] as const)('last child settings finish after terminal close (%s)', async mode => {
    const id = 'bg_terminal_settings_' + mode
    const { session, proc, launch, finish, open } = setup(id)
    let release!: () => void
    const reading = new Promise<void>(resolve => { release = resolve })
    Object.assign(proc, { pendingChildSettings: (taskId: string) => taskId === 'child' ? reading : undefined })
    launch('child', 'local_agent')
    await session.closeTurnCard()
    finish('child')
    await session.backgroundSync
    expect(cardkit.isDisposed(id)).toBe(false)
    const count = panelWrites(id).length
    const next = await open()
    if (mode === 'reset') await session.resetBackgroundTasks()
    if (mode !== 'missing') proc.emit('bg_task_updated', { task_id: 'child', patch: { model: 'sonnet', effort: 'low' } })
    release()
    await waitUntil(() => cardkit.isDisposed(id))
    expect(panelWrites(id)).toHaveLength(count + (mode === 'late' ? 1 : 0))
    if (mode === 'late') {
      expect(JSON.stringify(latest(id))).toContain('sonnet/low')
      const seal = calls.filter(call => call.path === `/cards/${id}/settings`).at(-1)!
      expect(JSON.parse(seal.body.settings)).toEqual({ config: { streaming_mode: false } })
    }
    expect(panelWrites(next.cardId)).toHaveLength(0)
    await session.closeTurnCard()
  })

  test.each(['new turn', 'capacity', 'steering'] as const)('%s carries only running tasks and leaves past results on their original card', async kind => {
    const { session, proc, launch, finish, open } = setup('bg_only_live')
    launch('done')
    finish('done', '原卡结果')
    launch('failed', 'local_agent')
    proc.emit('bg_task_settled', { task_id: 'failed', status: 'failed', summary: '原卡错误' })
    launch('cancelled')
    proc.emit('bg_task_settled', { task_id: 'cancelled', status: 'stopped' })
    launch('interrupted', 'local_agent')
    proc.emit('bg_task_updated', { task_id: 'interrupted', patch: { status: 'paused' } })
    launch('wait', 'local_agent')
    proc.emit('bg_task_updated', { task_id: 'wait', patch: { waiting: true } })
    launch('active')
    await session.backgroundSync
    const first = latest('bg_only_live')
    const button = (panel: any, name: string) => detailId(panel, panel.elements.findIndex((el: any) =>
      el.columns?.[0].elements[0].text.content.endsWith('任务 ' + name)))
    const turn = session.currentTurn
    if (kind === 'new turn') {
      await session.closeTurnCard()
      await open()
    } else {
      session.startMidTurnRotate(turn, kind === 'steering' ? { userInputs: ['继续核对'] } : {})
      await turn.rotating
    }
    await session.backgroundSync
    const next = session.currentTurn
    const old = latest('bg_only_live')
    expectTaskCounts(old, [0, 1, 1], [0, 0, 2], [1, 1])
    const current = latest(next.cardId)
    expectTaskCounts(current, [1, 0, 0], [1, 0, 0])
    expect(current.elements).toHaveLength(2)
    for (const name of ['active', 'wait']) expect(button(current, name)).toBe(button(first, name))
    for (const name of ['done', 'failed', 'cancelled', 'interrupted']) {
      expect(button(old, name)).toBe(button(first, name))
      expect(JSON.stringify(current)).not.toContain('任务 ' + name)
    }
    await session.showBackgroundTaskDetail(button(old, 'done'))
    expect(JSON.stringify(sentCards.at(-1))).toContain('原卡结果')
    await session.showBackgroundTaskDetail(button(old, 'failed'))
    expect(JSON.stringify(sentCards.at(-1))).toContain('原卡错误')
    proc.emit('bg_task_updated', { task_id: 'interrupted', patch: { status: 'running' } })
    await session.backgroundSync
    expectTaskCounts(latest(next.cardId), [1, 0, 0], [2, 0, 0])
    expect(button(latest(next.cardId), 'interrupted')).toBe(button(first, 'interrupted'))
    for (const id of ['active', 'wait', 'interrupted']) finish(id)
    await session.closeTurnCard()
  })

  test('a command that finishes during continuation creation stays on the original card', async () => {
    const { session, launch, finish } = setup('bg_finishing_during_swap')
    const turn = session.currentTurn
    launch('fast')
    await session.backgroundSync
    const id = detailId(latest(turn.cardId))
    session.startMidTurnRotate(turn, { onCardSent: () => finish('fast', '换卡时完成') })
    await turn.rotating
    expect(panelWrites(turn.cardId)).toHaveLength(0)
    expectTaskCounts(latest('bg_finishing_during_swap'), [0, 1, 0], [0, 0, 0])
    await session.showBackgroundTaskDetail(id)
    expect(JSON.stringify(sentCards.at(-1))).toContain('换卡时完成')
    await session.closeTurnCard()
  })

  test('successive continuations omit the panel after its last row finishes, even with late metadata', async () => {
    const { session, proc, launch, finish } = setup('bg_no_replay')
    launch('old', 'local_agent')
    finish('old')
    await session.backgroundSync
    const turn = session.currentTurn
    session.startMidTurnRotate(turn)
    await turn.rotating
    const second = turn.cardId
    proc.emit('bg_task_updated', { task_id: 'old', patch: { effort: 'high' } })
    await session.backgroundSync
    expect(panelWrites(second)).toHaveLength(0)
    session.startMidTurnRotate(turn, { userInputs: ['再看一项'] })
    await turn.rotating
    expect(turn.cardId).not.toBe(second)
    expect(panelWrites(turn.cardId)).toHaveLength(0)
    launch('new')
    await session.backgroundSync
    expectTaskCounts(latest(turn.cardId), [1, 0, 0], [0, 0, 0])
    finish('new')
    await session.closeTurnCard()
  })

  test('continuations recreate the panel after the new footer and use the same detail token', async () => {
    const { session, launch, finish } = setup('bg_rotate')
    const turn = session.currentTurn
    launch('running')
    await session.backgroundSync
    const old = detailId(latest(turn.cardId))
    session.startMidTurnRotate(turn)
    await turn.rotating
    expect(sentCards).toHaveLength(1)
    expect(panelWrites(turn.cardId)[0]!.body).toMatchObject({ type: 'insert_after', target_element_id: 'footer' })
    expect(detailId(latest(turn.cardId))).toBe(old)
    expectTransferOnly('bg_rotate', 1, 0)
    finish('running')
    await session.closeTurnCard()
    expect(JSON.stringify(latest(turn.cardId))).toContain('完成')
    expect(cardkit.isDisposed('bg_rotate')).toBe(true)
  })

  test('a rejected successor panel leaves the running row on the old card until a successful retry', async () => {
    const { session, proc, launch, finish, open } = setup('bg_handoff_retry')
    launch('child', 'local_agent')
    await session.closeTurnCard()
    const original = latest('bg_handoff_retry')
    const base = globalThis.fetch
    let reject = true
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await base(input, init)
      if (reject && init?.method === 'POST' && String(init.body).includes('background_tasks')) {
        reject = false
        return Response.json({ code: 300121, msg: 'handoff rejected' })
      }
      return response
    }) as typeof fetch
    const next = await open()
    await waitUntil(() => sentRawTexts.some(text => text.includes('handoff rejected')))
    expect(latest('bg_handoff_retry')).toEqual(original)
    expect(cardkit.isDisposed('bg_handoff_retry')).toBe(false)
    proc.emit('bg_task_updated', { task_id: 'child', patch: { model: 'sonnet' } })
    await session.backgroundSync
    expect(detailId(latest(next.cardId))).toBe(detailId(original))
    expectTransferOnly('bg_handoff_retry', 0, 1)
    expect(cardkit.isDisposed('bg_handoff_retry')).toBe(true)
    finish('child')
    await session.closeTurnCard()
  })

  test.each(['update', 'close', 'rejected', 'mixed'] as const)('old card cleanup retries once on a later sync (%s)', async mode => {
    const cardId = 'retry_retire_' + mode
    const { session, proc, launch, finish, open } = setup(cardId)
    if (mode === 'mixed') {
      launch('done')
      finish('done')
    }
    launch('worker', 'local_agent')
    await session.closeTurnCard()
    const base = globalThis.fetch
    let attempts = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname.endsWith('/' + cardId + '/elements/background_tasks')) {
        expect(init?.method).toBe('PUT')
        if (++attempts === 1 || mode === 'rejected') return Response.json({ code: 300121, msg: 'cleanup rejected' })
      }
      return base(input, init)
    }) as typeof fetch
    const next = await open()
    await waitUntil(() => sentRawTexts.some(t => t.includes('cleanup rejected')))
    expect(attempts).toBe(1)
    expect(cardkit.isDisposed(cardId)).toBe(false)
    if (mode === 'close') await session.closeTurnCard()
    else proc.emit('bg_task_updated', { task_id: 'worker', patch: { model: 'sonnet' } })
    await session.backgroundSync?.catch(() => {})
    expect(attempts).toBe(2)
    expect(session.backgroundPanel.retiring.size).toBe(0)
    if (mode !== 'rejected') {
      if (mode === 'mixed') {
        expectTaskCounts(latest(cardId), [0, 1, 0], [0, 0, 0], [0, 1])
        expect(JSON.stringify(latest(cardId))).not.toContain('worker')
      } else expectTransferOnly(cardId, 0, 1)
      expect(cardkit.isDisposed(cardId)).toBe(true)
    } else await cardkit.dispose(cardId)
    finish('worker')
    await session.backgroundSync
    if (mode !== 'close') await session.closeTurnCard()
    expectTaskCounts(latest(next.cardId), [0, 0, 0], [0, 1, 0])
    expect(attempts).toBe(2)
  })

  test('a rejected old PUT that returns after the new card closed still gets the close-time repair', async () => {
    const cardId = 'late_old_retirement'
    const { session, launch, finish, open } = setup(cardId)
    launch('child', 'local_agent')
    await session.closeTurnCard()
    const base = globalThis.fetch
    let attempts = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname.endsWith('/' + cardId + '/elements/background_tasks') && ++attempts === 1) {
        await gate
        return Response.json({ code: 300121, msg: 'late old cleanup rejection' })
      }
      return base(input, init)
    }) as typeof fetch
    const next = await open()
    await waitUntil(() => attempts === 1)
    const closing = session.closeTurnCard()
    try { await waitUntil(() => !!session.backgroundPanel.page?.closed) }
    finally { release() }
    await closing
    await waitUntil(() => cardkit.isDisposed(cardId))
    expect(attempts).toBe(2)
    expectTransferOnly(cardId, 0, 1)
    finish('child')
    await session.backgroundSync
    expectTaskCounts(latest(next.cardId), [0, 0, 0], [0, 1, 0])
  })

  test('failed inserts retry after the footer without creating a card or repeating one fault', async () => {
    const { session, proc, launch, finish, open } = setup('bg_insert_error', false)
    const turn = await open()
    const base = globalThis.fetch
    let attempts = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await base(input, init)
      if (init?.method === 'POST' && String(init.body).includes('background_tasks') && ++attempts <= 2) {
        return Response.json({ code: 300121, msg: 'panel insert rejected', log_id: `attempt-${attempts}` })
      }
      return response
    }) as typeof fetch
    launch('first', 'local_agent')
    await waitUntil(() => sentRawTexts.length > 0)
    proc.emit('bg_task_updated', { task_id: 'first', patch: { model: 'updated-model' } })
    await waitUntil(() => attempts === 2 && !session.backgroundSync)
    expect(sentRawTexts).toHaveLength(1)
    expect(sentRawTexts[0]).toContain('panel insert rejected')
    finish('first')
    await session.backgroundSync
    expect(attempts).toBe(3)
    for (const call of panelWrites(turn.cardId)) {
      expect(call.body).toMatchObject({ type: 'insert_after', target_element_id: 'footer' })
    }
    expect(JSON.stringify(latest(turn.cardId))).toContain('>已完成</text_tag>')
    await session.closeTurnCard()
    expect(sentCards).toHaveLength(1)
    expect(cardkit.isDisposed(turn.cardId)).toBe(true)
  })

  test('the last job moves ahead of finished rows and updates the full count before a closed card is released', async () => {
    const { session, proc, launch, finish, open } = setup('bg_overflow_late', false)
    for (let i = 0; i < 13; i++) {
      launch(String(i))
      if (i < 12) finish(String(i))
    }
    const turn = await open()
    await session.closeTurnCard()
    expect(cardkit.isDisposed(turn.cardId)).toBe(false)
    const writes = panelWrites(turn.cardId).length
    const running = latest(turn.cardId)
    expectTaskCounts(running, [1, 12, 0], [0, 0, 0])
    expect(JSON.stringify(running.elements[0])).toContain('任务 12')
    finish('12')
    await session.backgroundSync
    expect(panelWrites(turn.cardId)).toHaveLength(writes + 1)
    expectTaskCounts(latest(turn.cardId), [0, 13, 0], [0, 0, 0])
    expect(JSON.stringify(latest(turn.cardId).elements[0])).toContain('任务 12')
    expect(JSON.stringify(latest(turn.cardId).elements[0])).toContain('后台回报')
    expect(detailId(latest(turn.cardId))).toBe(detailId(running))
    proc.emit('init', { session_id: proc.sessionId })
    await waitUntil(() => !!session.currentTurn)
    await session.backgroundSync
    expect(cardkit.isDisposed(turn.cardId)).toBe(true)
    expect(JSON.stringify(latest(turn.cardId).elements[0])).toContain('触发 #2')
    await session.showBackgroundTaskDetail(latest(turn.cardId).elements.at(-1).behaviors[0].value.detail_id)
    expect(JSON.stringify(sentCards.at(-1))).toContain('任务 11')
    expect(JSON.stringify(sentCards.at(-1))).not.toContain('任务 12')
    expect(JSON.stringify(sentCards.at(-1))).toContain('>已完成</text_tag>')
    await session.closeTurnCard()
  })

  test('a rejected panel reorder keeps the original overflow reachable until a retry lands', async () => {
    const { session, proc, launch, open } = setup('bg_overflow_rejected', false)
    for (let i = 0; i < 13; i++) launch(String(i))
    const turn = await open()
    await session.backgroundSync
    const before = latest(turn.cardId)
    const originalMore = before.elements.at(-1).behaviors[0].value.detail_id
    const lastVisible = detailId(before, 11)
    const base = globalThis.fetch
    let rejected = false
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!rejected && init?.method === 'PUT'
          && new URL(String(input)).pathname.endsWith(`/cards/${turn.cardId}/elements/background_tasks`)) {
          rejected = true
          return Response.json({ code: 300121, msg: 'reorder rejected' })
        }
        return base(input, init)
      }) as typeof fetch
      // The newly failed job should become first, displacing row 11 into
      // overflow. Until the PUT succeeds, users still see row 11 on the card.
      proc.emit('bg_task_settled', { task_id: '12', status: 'failed', summary: '构建失败' })
      await waitUntil(() => sentRawTexts.some(text => text.includes('reorder rejected')))
      expect(rejected).toBe(true)
      expect(latest(turn.cardId)).toEqual(before)
      await session.showBackgroundTaskDetail(originalMore)
      const overflow = (sentCards.at(-1) as any).body.elements[0]
      expect(overflow.elements).toHaveLength(1)
      expect(JSON.stringify(overflow.elements[0])).toContain('任务 12')
      expect(detailId(overflow)).not.toBe(lastVisible)
      proc.emit('bg_task_updated', { task_id: '0', patch: { title: '更新标题后重试' } })
      await session.backgroundSync
      const after = latest(turn.cardId)
      expect(detailId(after)).toBe(detailId(overflow))
      await session.showBackgroundTaskDetail(after.elements.at(-1).behaviors[0].value.detail_id)
      expect(detailId((sentCards.at(-1) as any).body.elements[0])).toBe(lastVisible)
    } finally {
      globalThis.fetch = base
      await session.stop('测试结束', { announce: false })
    }
  })

  test('a failure and a waiting child beyond the first page come forward without losing the displaced rows', async () => {
    const { session, proc, launch, open } = setup('bg_promote_alerts', false)
    for (let i = 0; i < 12; i++) launch(String(i))
    launch('review', 'local_agent')
    launch('build')
    const turn = await open()
    await session.backgroundSync
    const before = latest(turn.cardId)
    const displaced = [detailId(before, 10), detailId(before, 11)]
    proc.emit('bg_task_updated', { task_id: 'review', patch: { waiting: true } })
    proc.emit('bg_task_settled', { task_id: 'build', status: 'failed', summary: '构建失败' })
    await session.backgroundSync
    const panel = latest(turn.cardId)
    expectTaskCounts(panel, [12, 0, 1], [1, 0, 0])
    expect(JSON.stringify(panel.elements[0])).toContain('任务 build')
    expect(JSON.stringify(panel.elements[1])).toContain('任务 review')
    await session.showBackgroundTaskDetail(panel.elements.at(-1).behaviors[0].value.detail_id)
    const more = (sentCards.at(-1) as any).body.elements[0]
    expect([detailId(more, 0), detailId(more, 1)]).toEqual(displaced)
    await session.stop('测试结束', { announce: false })
  })

  test('a long list keeps its total and offers all remaining items on demand', async () => {
    const { session, launch, open } = setup('bg_many', false)
    for (let i = 0; i < 26; i++) launch(String(i))
    expect(sentCards).toHaveLength(0)
    const turn = await open()
    await session.backgroundSync
    const panel = latest(turn.cardId)
    expectTaskCounts(panel, [26, 0, 0], [0, 0, 0])
    expect(panel.elements).toHaveLength(13)
    expect(sentCards).toHaveLength(1)
    await session.showBackgroundTaskDetail(panel.elements.at(-1).behaviors[0].value.detail_id)
    const more = (sentCards[1] as any).body.elements[0]
    expect(more.expanded).toBe(true)
    expectTaskCounts(more, [14, 0, 0], [0, 0, 0])
    expect(more.elements).toHaveLength(13)
    await session.showBackgroundTaskDetail(more.elements.at(-1).behaviors[0].value.detail_id)
    const last = (sentCards[2] as any).body.elements[0]
    expect(last.elements).toHaveLength(2)
    await session.showBackgroundTaskDetail(detailId(last, 1))
    expect(JSON.stringify(sentCards.at(-1))).toContain('任务 25')
    await session.stop('测试结束', { announce: false })
  })

  test('mid-turn rotation keeps running work behind the new card', async () => {
    const session = new Session('probe', 'chat_id') as any
    const turn = turnState('card_rotate_reanchor')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const order: string[] = []
    const prepare = session.agentCards.prepareNewCard
    const rebuild = session.agentCards.rebuildTailCard
    session.agentCards.prepareNewCard = async (chatId: string) => {
      order.push('prepare')
      expect(sentCards).toHaveLength(0)
      return prepare.call(session.agentCards, chatId)
    }
    session.agentCards.rebuildTailCard = async (chatId: string) => {
      order.push('rebuild')
      expect(sentCards).toHaveLength(1)
      return rebuild.call(session.agentCards, chatId)
    }
    try {
      session.startMidTurnRotate(turn)
      await turn.rotating
      expect(order.slice(0, 2)).toEqual(['prepare', 'rebuild'])
    } finally {
      session.agentCards.prepareNewCard = prepare
      session.agentCards.rebuildTailCard = rebuild
      if (turn.rotating) await turn.rotating
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
      session.dispose()
    }
  })

  test('background error batches preserve new causes without repeating known ones', async () => {
    const session = new Session('background-notice-causes', 'chat_id') as any
    const failure = (id: number) => new Error(`agent card settings update MISS: code=200860 message=card over max size log_id=request-${id}`)
    await session.reportBackgroundWriteFailure(new AggregateError([failure(1), failure(2)]))
    expect(sentRawTexts).toHaveLength(1)
    expect(sentRawTexts[0]).toContain('log_id=request-1')
    expect(sentRawTexts[0]).not.toContain('request-2')

    const cleanupFailure = new Error('agent moved task row deletion MISS: code=300317 message=cleanup rejected log_id=cleanup-request')
    await session.reportBackgroundWriteFailure(new AggregateError([
      failure(3), new AggregateError([cleanupFailure, failure(4)]),
    ]))
    expect(sentRawTexts).toHaveLength(2)
    expect(sentRawTexts[1]).toContain('cleanup rejected log_id=cleanup-request')
    expect(sentRawTexts[1]).not.toContain('card over max size')
    await session.reportBackgroundWriteFailure(failure(5))
    expect(sentRawTexts).toHaveLength(2)
  })

  test('a failed launch keeps the error in details without a main tool panel', async () => {
    const session = new Session('native-launch-failure', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session')
    session.proc = proc
    session.wireProc(proc)
    session.currentTurn = turnState('card_failed_child')
    cardkit.recordCardCreated('card_failed_child', 1)
    try {
      proc.emit('tool_use', { id: 'agent-tool', name: 'Agent', input: { description: '检查接口' }, parentToolUseId: null })
      proc.emit('tool_result', { tool_use_id: 'agent-tool', content: '无法启动子 Agent', is_error: true, parentToolUseId: null })
      await session.backgroundSync
      expect(session.currentTurn.toolByUseId.size).toBe(0)
      expect(session.backgroundTasks).toHaveLength(1)
      expect(session.backgroundTasks[0].status).toBe('failed')
      const rendered = calls.filter(call => call.method === 'PUT').map(call => String(call.body.element)).join('\n')
      expect(rendered).toContain('>失败</text_tag>')
      expect(rendered).not.toContain('无法启动子 Agent')
      await session.showBackgroundTaskDetail(detailId(latest('card_failed_child')))
      expect(JSON.stringify(sentCards.at(-1))).toContain('无法启动子 Agent')
    } finally {
      session.stopFooterStatus(session.currentTurn)
      await session.resetBackgroundTasks()
      await session.agentCards.closeChat('chat_id')
      await cardkit.dispose('card_failed_child')
    }
  })

  test('a successful async launch receipt leaves the child running until its native result', async () => {
    const session = new Session('native-background-receipt', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session')
    session.proc = proc
    session.wireProc(proc)
    session.currentTurn = turnState('card_async_child')
    cardkit.recordCardCreated('card_async_child', 1)
    try {
      proc.emit('tool_use', { id: 'agent-tool', name: 'Agent', input: { description: '检查接口', run_in_background: true }, parentToolUseId: null })
      expect(session.currentTurn.footerStatusLabel).toBe('Working...')
      proc.emit('tool_result', { tool_use_id: 'agent-tool', content: 'Agent launched', is_error: false, parentToolUseId: null })
      expect(session.currentTurn.footerStatusLabel).toBe('Thinking...')
      expect(session.backgroundTasks[0].status).toBe('running')
      proc.emit('bg_task_started', { task_id: 'native-id', tool_use_id: 'agent-tool', description: '检查接口', task_type: 'local_agent' })
      proc.emit('bg_task_settled', { task_id: 'native-id', status: 'completed', summary: '接口正常' })
      await session.backgroundSync
      expect(session.backgroundTasks).toHaveLength(1)
      expect(session.backgroundTasks[0].status).toBe('completed')
      expect(session.currentTurn.toolByUseId.size).toBe(0)
      expect(sentCards).toHaveLength(0)
      expect(panelWrites('card_async_child').filter(call => call.method === 'POST')).toHaveLength(1)
    } finally {
      session.stopFooterStatus(session.currentTurn)
      await session.resetBackgroundTasks()
      await session.agentCards.closeChat('chat_id')
      await cardkit.dispose('card_async_child')
    }
  })
})

describe('Session optional progress presentation', () => {
  test.each(['Bash', 'Read', 'Edit'].flatMap(name => [true, false].map(resultLands => ({ name, resultLands }))))(
    'a tool placeholder fails silently but its result stays checked (%p)', async ({ name, resultLands }) => {
    const session = new Session('optional-placeholder', 'chat_id') as any
    const turn = turnState('card_optional_placeholder')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1, (code, failure) => session.onCardWriteFailure(turn, turn.cardId, code, failure))
    const normalFetch = globalThis.fetch
    let finishing = false
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST' && String(init.body).includes('tool_0') && (!finishing || !resultLands)) {
        return Response.json({ code: 300121, msg: 'tool element rejected', error: { log_id: 'tool-write-log' } })
      }
      return normalFetch(input, init)
    }) as typeof fetch
    try {
      sessionTools.addTool(session, 'ordinary-tool', name, { command: 'echo ready', file_path: '/tmp/source.ts' })
      await cardkit.flush(turn.cardId)
      expect(sentRawTexts).toHaveLength(0)
      expect(turn.cardWriteFailureNotices.size).toBe(0)
      expect(cardkit.isDeadElement(turn.cardId, 'tool_0')).toBe(true)
      finishing = true
      sessionTools.completeTool(session, 'ordinary-tool', 'actual tool result', false)
      await cardkit.flush(turn.cardId)
      expect(cardkit.isDeadElement(turn.cardId, 'tool_0')).toBe(!resultLands)
      expect(sentRawTexts).toHaveLength(resultLands ? 0 : 1)
      if (resultLands) {
        const result = calls.find(call => call.method === 'POST' && String(call.body?.elements).includes('tool_0'))
        expect(result?.body.target_element_id).toBe('footer')
      } else expect(sentRawTexts[0]).toContain('log_id=tool-write-log')
    } finally { globalThis.fetch = normalFetch; session.stopFooterStatus(turn); await cardkit.dispose(turn.cardId); session.dispose() }
  })

  test.each(['plan', 'tasks'])('existing %s overview failures stay silent while timeline failures are reported', async kind => {
    const session = new Session('optional-overview', 'chat_id') as any
    const turn = turnState('card_optional_overview')
    const proc = new FakeAgentProc('codex', 'overview-thread')
    session.proc = proc
    session.wireProc(proc)
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1, (code, failure) => session.onCardWriteFailure(turn, turn.cardId, code, failure))
    let revision = 0
    const update = () => {
      revision++
      if (kind === 'plan') {
        proc.emit('turn_plan_updated', { plan: [{ step: `step ${revision}`, status: 'inProgress' }] })
      } else {
        const name = revision === 1 ? 'TaskCreate' : 'TaskUpdate'
        sessionTools.addTool(session, `task-${revision}`, name, { subject: 'work', taskId: '1', status: 'in_progress' })
        sessionTools.completeTool(session, `task-${revision}`, JSON.stringify({ task: { id: '1', subject: 'work', status: 'in_progress' } }), false)
      }
    }
    const normalFetch = globalThis.fetch
    let rejectTimeline = false
    try {
      update()
      await cardkit.flush(turn.cardId)
      const overviewId = kind === 'plan' ? 'plan_live' : 'task_board_live'
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const overview = init?.method === 'PUT' && String(input).endsWith(`/elements/${overviewId}`)
        const timeline = kind === 'plan'
          ? init?.method === 'POST' && String(init.body).includes('plan_update_')
          : init?.method === 'PUT' && /\/elements\/tool_\d+$/.test(String(input))
        if (overview || (rejectTimeline && timeline)) return Response.json({ code: 300121, msg: 'snapshot rejected' })
        return normalFetch(input, init)
      }) as typeof fetch
      update()
      await cardkit.flush(turn.cardId)
      expect(sentRawTexts).toHaveLength(0)
      expect(turn.cardWriteFailureNotices.size).toBe(0)
      expect(cardkit.isDeadElement(turn.cardId, overviewId)).toBe(false)
      rejectTimeline = true
      update()
      await cardkit.flush(turn.cardId)
      expect(sentRawTexts).toHaveLength(1)
      expect(sentRawTexts[0]).toContain('snapshot rejected')
    } finally { globalThis.fetch = normalFetch; session.stopFooterStatus(turn); await cardkit.dispose(turn.cardId); session.dispose() }
  })
})

describe('Session Claude task live panel (task_board_live)', () => {
  // 任务清单按原生会话 id 留存在数据目录：每个用例用自己的会话 id，结束后清掉，不影响别的用例。
  afterEach(() => {
    rmSync(CLAUDE_TASK_LISTS_FILE, { force: true })
    claudeTaskLists.resetClaudeTaskListsForTest()
  })

  /** 实时任务总览在某张卡上的写入：首次建立是 POST（insert_before footer），之后是 PUT replace。 */
  const liveAdds = (cardId: string) => calls.filter(call => call.method === 'POST'
    && call.path === `/cards/${cardId}/elements`
    && String(call.body?.elements).includes('"task_board_live"'))
  const latestLive = (cardId: string): any => {
    const writes = calls.filter(call =>
      (call.method === 'PUT' && call.path === `/cards/${cardId}/elements/task_board_live`)
      || liveAdds(cardId).includes(call))
    const last = writes.at(-1)
    if (!last) return null
    return last.method === 'PUT' ? JSON.parse(last.body.element) : JSON.parse(last.body.elements)[0]
  }
  const created = (id: string, subject: string) => ({
    content: `Task #${id} created successfully: ${subject}`, structured: { task: { id, subject } },
  })
  const updated = (id: string, from: string, to: string) => ({
    content: `Updated task #${id} status`,
    structured: { success: true, taskId: id, updatedFields: ['status'], statusChange: { from, to } },
  })

  /** 走 wireProc 的原生事件：tool_use + 带 SDK tool_use_result 的 tool_result。 */
  function taskDriver(proc: FakeAgentProc) {
    let index = 0
    return (name: string, input: any, result: { content: string; structured?: unknown }) => {
      const id = `task-call-${index++}`
      proc.emit('tool_use', { id, name, input, parentToolUseId: null })
      proc.emit('tool_result', { tool_use_id: id, content: result.content, is_error: false, parentToolUseId: null,
        ...(result.structured !== undefined ? { structured: result.structured } : {}) })
    }
  }

  async function openTurn(session: any, proc: FakeAgentProc): Promise<any> {
    const owner = session.beginTurnOpen(proc, session.procEpoch, true)
    try {
      const turn = await session.openTurnCard(owner, '', 'user_message')
      expect(turn).not.toBeNull()
      return turn
    } finally {
      session.releaseTurnOpen(owner)
    }
  }

  async function closeTurn(session: any, turn: any): Promise<void> {
    await cardkit.flush(turn.cardId)
    session.stopFooterStatus(turn)
    if (session.currentTurn === turn) {
      session.currentTurn = null
      sessionTools.finishTurnTaskList(session, turn.provider)
    }
  }

  test('native SDK task calls render creation and every status update in one live panel', async () => {
    const session = new Session('claude-tasks', 'chat_id') as any
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'max' }) as any
    session.proc = proc
    session.wireProc(proc)
    session.currentTurn = turnState('card_claude_tasks')
    cardkit.recordCardCreated('card_claude_tasks', 1)
    let index = 0
    // 第 3 个参数是 SDK user 消息的 tool_use_result（原生 Output 对象）；省略时只剩 tool_result 文本。
    const task = async (name: string, input: any, content: string, toolUseResult?: unknown) => {
      const id = `task-call-${index++}`
      proc.handleMessage({ type: 'assistant', parent_tool_use_id: null,
        message: { content: [{ type: 'tool_use', id, name, input }] } })
      proc.handleMessage({ type: 'user', parent_tool_use_id: null,
        ...(toolUseResult !== undefined ? { tool_use_result: toolUseResult } : {}),
        message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })
      await cardkit.flush('card_claude_tasks')
      return latestLive('card_claude_tasks')
    }
    try {
      // 列表还没有任务时不建空的总览。
      proc.handleMessage({ type: 'assistant', parent_tool_use_id: null,
        message: { content: [{ type: 'tool_use', id: 'task-pending', name: 'TaskCreate', input: { subject: '验证任务创建' } }] } })
      await cardkit.flush('card_claude_tasks')
      expect(latestLive('card_claude_tasks')).toBeNull()
      proc.handleMessage({ type: 'user', parent_tool_use_id: null, tool_use_result: { task: { id: '1', subject: '验证任务创建' } },
        message: { content: [{ type: 'tool_result', tool_use_id: 'task-pending', content: 'Task #1 created successfully: 验证任务创建' }] } })
      await cardkit.flush('card_claude_tasks')
      const createdLive = await task('TaskCreate', { subject: '验证任务完成' }, 'Task #2 created successfully: 验证任务完成')
      expect(createdLive.expanded).toBe(true)
      expect(createdLive.elements[0].content).toContain('- ⬜ 验证任务创建')
      expect(createdLive.elements[0].content).toContain('- ⬜ 验证任务完成')

      const running = await task('TaskUpdate', { taskId: '1', status: 'in_progress' }, 'Updated task #1 status')
      expect(running.elements[0].content).toContain('- 🔄 验证任务创建')
      // TaskList 的文本是 "#N [status] subject"，结构化结果才是权威快照：两者都能校正漂移。
      const listed = await task('TaskList', {}, '#1 [completed] 验证任务创建\n#2 [pending] 验证任务完成',
        { tasks: [
          { id: '1', subject: '验证任务创建', status: 'completed', blockedBy: [] },
          { id: '2', subject: '验证任务完成', status: 'pending', blockedBy: [] },
        ] })
      expect(listed.elements[0].content).toContain('- ✅ 验证任务创建')
      await task('TaskUpdate', { taskId: '2', status: 'in_progress' }, 'Updated task #2 status')
      const completed = await task('TaskUpdate', { taskId: '2', status: 'completed' }, 'Updated task #2 status')
      expect(completed.elements[0].content).toContain('- ✅ 验证任务创建')
      expect(completed.elements[0].content).toContain('- ✅ 验证任务完成')
      expect(session.taskBoard.map((entry: any) => entry.status)).toEqual(['completed', 'completed'])
      // 原生没改成的 TaskUpdate（success=false）不改板。
      const failed = await task('TaskUpdate', { taskId: '2', status: 'pending' }, 'Task not found',
        { success: false, taskId: '2', updatedFields: [], error: 'Task not found' })
      expect(failed.elements[0].content).toContain('- ✅ 验证任务完成')
      expect(liveAdds('card_claude_tasks')).toHaveLength(1)
      expect(liveAdds('card_claude_tasks')[0].body.target_element_id).toBe('footer')
    } finally {
      session.stopFooterStatus(session.currentTurn)
      await cardkit.dispose('card_claude_tasks')
    }
  })

  test('任务清单跨 turn 方案 B：无 Task 操作的卡片不预挂旧总览，往轮完成项自动归档隐藏，连续未推进满阈值自动过期', async () => {
    const session = new Session('claude-task-turns', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'task-carry-session')
    session.proc = proc
    session.wireProc(proc)
    const task = taskDriver(proc)
    const turns: any[] = []
    try {
      const first = await openTurn(session, proc)
      turns.push(first)
      task('TaskCreate', { subject: '读代码', description: '先读' }, created('1', '读代码'))
      task('TaskCreate', { subject: '改代码', description: '再改', activeForm: '正在改代码' }, created('2', '改代码'))
      task('TaskUpdate', { taskId: '1', status: 'completed' }, updated('1', 'pending', 'completed'))
      task('TaskUpdate', { taskId: '2', status: 'in_progress' }, updated('2', 'pending', 'in_progress'))
      await cardkit.flush(first.cardId)
      expect(latestLive(first.cardId).elements[0].content).toContain('- ✅ 读代码')
      await closeTurn(session, first)
      // 回合结束时，本轮已完成的 #1 立即归档隐藏，仅剩未完成的 #2 留待后续轮次。
      expect(session.taskBoard.map((entry: any) => entry.id)).toEqual(['2'])
      expect(session.taskList.clearedThrough).toBe(1)

      // 第 2 轮开卡时不预先插入旧总览（普通对话卡不拖历史尾巴）。
      const second = await openTurn(session, proc)
      turns.push(second)
      await cardkit.flush(second.cardId)
      expect(liveAdds(second.cardId)).toHaveLength(0)

      // 本轮实际调用 Task 工具后才挂载总览：新任务追加在未完成项后，往轮已完成的 #1 不再出现。
      task('TaskCreate', { subject: '补测试', description: '最后' }, created('3', '补测试'))
      task('TaskUpdate', { taskId: '2', status: 'completed' }, updated('2', 'in_progress', 'completed'))
      await cardkit.flush(second.cardId)
      expect(liveAdds(second.cardId)).toHaveLength(1)
      expect(liveAdds(second.cardId)[0].body.target_element_id).toBe('footer')
      const latest = latestLive(second.cardId)
      expect(latest.header.title.content).toBe('📋 任务总览 · 2 项 · 待办 1 · 完成 1')
      expect(latest.elements[0].content).not.toContain('读代码')
      expect(latest.elements[0].content).toContain('- ✅ 改代码')
      expect(latest.elements[0].content).toContain('- ⬜ 补测试')
      expect(session.taskBoard.map((entry: any) => entry.id)).toEqual(['2', '3'])
      // 新卡上的过程面板插在总览上方，总览始终压在 footer 正前。
      const timeline = calls.find(call => call.method === 'POST' && call.path === `/cards/${second.cardId}/elements`
        && String(call.body?.elements).includes('"tool_0"'))
      expect(timeline?.body.target_element_id).toBe('task_board_live')
      await closeTurn(session, second)
      // 第 2 轮收尾后 #2 归档隐藏，只剩 #3（staleTurns = 1）。
      expect(session.taskBoard).toEqual([{ id: '3', subject: '补测试', description: '最后', status: 'pending', staleTurns: 1 }])

      // 未送入后端就被取消/拒绝的开卡不计入未推进轮次。
      const rejected = await openTurn(session, proc)
      turns.push(rejected)
      await session.closeTurnCard('🛑 打断', { unsubmitted: true })
      expect(session.taskBoard[0].staleTurns).toBe(1)

      // 连续两轮普通对话未推进 #3（共满 3 轮未推进）：#3 自动过期清空，卡片上也始终不挂总览。
      for (let k = 0; k < 2; k++) {
        const qaTurn = await openTurn(session, proc)
        turns.push(qaTurn)
        await cardkit.flush(qaTurn.cardId)
        expect(liveAdds(qaTurn.cardId)).toHaveLength(0)
        await closeTurn(session, qaTurn)
      }
      expect(session.taskBoard).toEqual([])
      expect(session.taskList.expiredIds).toEqual(['3'])
    } finally {
      for (const turn of turns) {
        session.stopFooterStatus(turn)
        await cardkit.dispose(turn.cardId)
      }
    }
  })

  test('同轮全部完成满 5 秒后新建任务清空旧批次；跨轮收尾直接归档已完成项且不让 SDK TaskList 捞回', async () => {
    const session = new Session('claude-task-reset', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'task-reset-session')
    session.proc = proc
    session.wireProc(proc)
    const task = taskDriver(proc)
    const turns: any[] = []
    try {
      const first = await openTurn(session, proc)
      turns.push(first)
      task('TaskCreate', { subject: '甲' }, created('1', '甲'))
      task('TaskUpdate', { taskId: '1', status: 'completed' }, updated('1', 'pending', 'completed'))
      // 5 秒内又建任务：同轮内清空计时被新任务取消，已完成的仍留在当前卡清单里。
      task('TaskCreate', { subject: '乙' }, created('2', '乙'))
      expect(session.taskBoard.map((entry: any) => entry.id)).toEqual(['1', '2'])
      task('TaskUpdate', { taskId: '2', status: 'completed' }, updated('2', 'pending', 'completed'))
      await cardkit.flush(first.cardId)
      // 本卡的总览停在全部完成的状态，留作本轮历史记录。
      expect(latestLive(first.cardId).elements[0].content).toContain('- ✅ 乙')
      // 同轮内满 5 秒后继续新建第 3 项：旧完成批次先清空。
      session.taskList = { ...session.taskList, allCompletedSince: Date.now() - 6_000 }
      task('TaskCreate', { subject: '同轮新阶段' }, created('3', '同轮新阶段'))
      expect(session.taskBoard.map((entry: any) => entry.id)).toEqual(['3'])
      expect(session.taskList.clearedThrough).toBe(2)
      task('TaskUpdate', { taskId: '3', status: 'completed' }, updated('3', 'pending', 'completed'))
      await closeTurn(session, first)
      // 跨轮收尾直接归档 #3（无需再等 5 秒）。
      expect(session.taskBoard).toEqual([])
      expect(session.taskList.clearedThrough).toBe(3)

      const second = await openTurn(session, proc)
      turns.push(second)
      await cardkit.flush(second.cardId)
      expect(liveAdds(second.cardId)).toHaveLength(0)

      task('TaskCreate', { subject: '丁' }, created('4', '丁'))
      // SDK 模式下原生不删已完成的任务，TaskList 仍会列出 #1 #2 #3：它们均已归档，不再上板。
      task('TaskList', {}, { content: '#1 [completed] 甲\n#2 [completed] 乙\n#3 [completed] 同轮新阶段\n#4 [pending] 丁', structured: { tasks: [
        { id: '1', subject: '甲', status: 'completed', blockedBy: [] },
        { id: '2', subject: '乙', status: 'completed', blockedBy: [] },
        { id: '3', subject: '同轮新阶段', status: 'completed', blockedBy: [] },
        { id: '4', subject: '丁', status: 'pending', blockedBy: [] },
      ] } })
      await cardkit.flush(second.cardId)
      expect(session.taskBoard.map((entry: any) => entry.id)).toEqual(['4'])
      const live = latestLive(second.cardId)
      expect(live.header.title.content).toBe('📋 任务总览 · 1 项 · 待办 1')
      expect(live.elements[0].content).not.toContain('甲')
      expect(live.elements[0].content).not.toContain('同轮新阶段')
    } finally {
      for (const turn of turns) {
        session.stopFooterStatus(turn)
        await cardkit.dispose(turn.cardId)
      }
    }
  })

  test('daemon 重启后原地续接同一会话：留存的未完成清单在调用 Task 工具时恢复显示，已归档旧任务不回来', async () => {
    const before = new Session('task-restart', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'task-restart-session')
    before.proc = proc
    before.wireProc(proc)
    const task = taskDriver(proc)
    const opened: Array<[any, any]> = []
    try {
      const t1 = await openTurn(before, proc)
      opened.push([before, t1])
      task('TaskCreate', { subject: '旧批次' }, created('1', '旧批次'))
      task('TaskUpdate', { taskId: '1', status: 'completed' }, updated('1', 'pending', 'completed'))
      await closeTurn(before, t1)
      const t2 = await openTurn(before, proc)
      opened.push([before, t2])
      task('TaskCreate', { subject: '新批次一', activeForm: '正在做新批次一' }, created('2', '新批次一'))
      task('TaskCreate', { subject: '新批次二' }, created('3', '新批次二'))
      task('TaskUpdate', { taskId: '2', status: 'in_progress' }, updated('2', 'pending', 'in_progress'))
      await closeTurn(before, t2)

      // daemon 重启：新的 Session，从文件重读；进程原地续接同一会话（会话 id 要等第一条输入）。
      claudeTaskLists.resetClaudeTaskListsForTest()
      const after = new Session('task-restart', 'chat_id') as any
      const resumed = new FakeAgentProc('claude', null)
      resumed.resumedSessionId = 'task-restart-session'
      after.proc = resumed
      after.wireProc(resumed)
      const t3 = await openTurn(after, resumed)
      opened.push([after, t3])
      await cardkit.flush(t3.cardId)
      // 开卡时尚未调用 Task 工具，不预挂旧总览，但会话镜像已恢复对齐。
      expect(liveAdds(t3.cardId)).toHaveLength(0)
      expect(after.taskBoard.map((entry: any) => entry.id)).toEqual(['2', '3'])

      // SDK 模式下原生不删 #1，本轮调用 TaskList 时恢复展示 #2/#3，#1 已归档不回到清单。
      resumed.sessionId = 'task-restart-session'
      taskDriver(resumed)('TaskList', {}, { content: '#1 [completed] 旧批次\n#2 [in_progress] 新批次一\n#3 [pending] 新批次二',
        structured: { tasks: [
          { id: '1', subject: '旧批次', status: 'completed', blockedBy: [] },
          { id: '2', subject: '新批次一', status: 'in_progress', blockedBy: [] },
          { id: '3', subject: '新批次二', status: 'pending', blockedBy: [] },
        ] } })
      await cardkit.flush(t3.cardId)
      expect(liveAdds(t3.cardId)).toHaveLength(1)
      expect(after.taskBoard.map((entry: any) => entry.id)).toEqual(['2', '3'])
      const carried = latestLive(t3.cardId).elements[0].content
      expect(carried).toContain('- 🔄 正在做新批次一')
      expect(carried).toContain('- ⬜ 新批次二')
      expect(carried).not.toContain('旧批次')
    } finally {
      for (const [session, turn] of opened) {
        session.stopFooterStatus(turn)
        await cardkit.dispose(turn.cardId)
      }
    }
  })

  test('卡片外（开卡前）与子 Agent 里的 Task 工具结果同样记进清单：原生任务列表整个会话共用', async () => {
    const session = new Session('task-outside', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'task-outside-session')
    session.proc = proc
    session.wireProc(proc)
    let turn: any = null
    try {
      // 卡还没开：不画面板，但记进清单。
      proc.emit('tool_use', { id: 'early-create', name: 'TaskCreate', input: { subject: '开卡前建的' }, parentToolUseId: null })
      proc.emit('tool_result', { tool_use_id: 'early-create', content: 'Task #1 created successfully: 开卡前建的',
        is_error: false, parentToolUseId: null, structured: { task: { id: '1', subject: '开卡前建的' } } })
      expect(session.taskBoard).toEqual([{ id: '1', subject: '开卡前建的', status: 'pending' }])
      turn = await openTurn(session, proc)
      await cardkit.flush(turn.cardId)
      expect(liveAdds(turn.cardId)).toHaveLength(1)

      // 子 Agent 里的 TaskUpdate：原生不带结构化结果，按输入与文本更新，总览跟上。
      proc.emit('tool_use', { id: 'agent-tool', name: 'Agent', input: { description: '子任务' }, parentToolUseId: null })
      proc.emit('tool_use', { id: 'child-update', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' }, parentToolUseId: 'agent-tool' })
      proc.emit('tool_result', { tool_use_id: 'child-update', content: 'Updated task #1 status', is_error: false, parentToolUseId: 'agent-tool' })
      await cardkit.flush(turn.cardId)
      expect(session.taskBoard).toEqual([{ id: '1', subject: '开卡前建的', status: 'completed' }])
      expect(latestLive(turn.cardId).elements[0].content).toContain('- ✅ 开卡前建的')
      expect(session.taskCallsOutsideCard.size).toBe(0)
      // 子 Agent 的 Task 工具不在主卡上画过程面板。
      expect(turn.toolByUseId.has('child-update')).toBe(false)
    } finally {
      if (turn) {
        session.stopFooterStatus(turn)
        await cardkit.dispose(turn.cardId)
      }
      await session.resetBackgroundTasks()
      await session.agentCards.closeChat('chat_id')
    }
  })

  test('换卡时列表已清空就不在新卡建空总览，锚点回到 footer；还有任务时照常重建', async () => {
    const session = new Session('task-rotate', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'task-rotate-session')
    session.proc = proc
    session.wireProc(proc)
    const turn = turnState('card_task_rotate')
    turn.taskLiveInserted = true
    session.currentTurn = turn
    cardkit.recordCardCreated('card_task_rotate', 1)
    session.taskList = { board: [{ id: '1', subject: '甲', status: 'completed' }], listId: 'task-rotate-session',
      clearedThrough: 0, allCompletedSince: Date.now() - 6_000, cleared: [] }
    try {
      sessionTools.rebuildTaskLiveOnNewCard(session, turn)
      await cardkit.flush('card_task_rotate')
      expect(session.taskBoard).toEqual([])
      expect(turn.taskLiveInserted).toBe(false)
      expect(sessionTools.taskLiveAnchor(turn)).toBe('footer')
      expect(liveAdds('card_task_rotate')).toHaveLength(0)

      session.taskList = { ...session.taskList, board: [{ id: '2', subject: '乙', status: 'pending' }] }
      turn.taskLiveInserted = true
      sessionTools.rebuildTaskLiveOnNewCard(session, turn)
      await cardkit.flush('card_task_rotate')
      expect(turn.taskLiveInserted).toBe(true)
      expect(liveAdds('card_task_rotate')).toHaveLength(1)
      expect(liveAdds('card_task_rotate')[0].body.target_element_id).toBe('footer')
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose('card_task_rotate')
    }
  })

  test('同一会话的新进程（restart 原地续接）带着清单；换了原生会话（新建、fk/bk、rs 别的会话）不带', async () => {
    const session = new Session('claude-task-owner', 'chat_id') as any
    const first = new FakeAgentProc('claude', 'task-owner-session')
    session.proc = first
    session.wireProc(first)
    const turns: any[] = []
    try {
      const t1 = await openTurn(session, first)
      turns.push(t1)
      taskDriver(first)('TaskCreate', { subject: '旧会话的任务' }, created('1', '旧会话的任务'))
      await closeTurn(session, t1)
      expect(session.taskList.listId).toBe('task-owner-session')

      // restart：新进程原地续接同一会话，会话 id 要等第一条输入才到，续接目标已能确定是同一份列表；
      // 开卡时不预挂总览，本轮调用 Task 工具后带上该清单。
      const resumed = new FakeAgentProc('claude', null)
      resumed.resumedSessionId = 'task-owner-session'
      session.proc = resumed
      session.wireProc(resumed)
      const t2 = await openTurn(session, resumed)
      turns.push(t2)
      await cardkit.flush(t2.cardId)
      expect(liveAdds(t2.cardId)).toHaveLength(0)
      expect(session.taskBoard.map((entry: any) => entry.subject)).toEqual(['旧会话的任务'])
      taskDriver(resumed)('TaskUpdate', { taskId: '1', status: 'in_progress' }, updated('1', 'pending', 'in_progress'))
      await cardkit.flush(t2.cardId)
      expect(liveAdds(t2.cardId)).toHaveLength(1)
      await closeTurn(session, t2)

      // fork（fk/bk）：SDK 的 fork 换了新会话 id，原生任务列表从空开始；新 id 到之前也不带旧清单。
      const forked = new FakeAgentProc('claude', null)
      session.proc = forked
      session.wireProc(forked)
      const t3 = await openTurn(session, forked)
      turns.push(t3)
      await cardkit.flush(t3.cardId)
      expect(liveAdds(t3.cardId)).toHaveLength(0)
      forked.sessionId = 'task-owner-fork'
      const forkTask = taskDriver(forked)
      // 原生在新会话里找不到 #1：success=false，不改板，也不造条目。
      forkTask('TaskUpdate', { taskId: '1', status: 'in_progress' },
        { content: 'Task not found', structured: { success: false, taskId: '1', updatedFields: [], error: 'Task not found' } })
      expect(session.taskList.listId).toBe('task-owner-fork')
      expect(session.taskBoard).toEqual([])
      forkTask('TaskCreate', { subject: '新会话的任务' }, created('1', '新会话的任务'))
      await cardkit.flush(t3.cardId)
      expect(session.taskBoard).toEqual([{ id: '1', subject: '新会话的任务', status: 'pending' }])
      expect(latestLive(t3.cardId).elements[0].content).not.toContain('旧会话的任务')
      await closeTurn(session, t3)

      // 新会话：不是同一份列表，开卡不带。
      const fresh = new FakeAgentProc('claude', 'task-owner-other')
      session.proc = fresh
      session.wireProc(fresh)
      const t4 = await openTurn(session, fresh)
      turns.push(t4)
      await cardkit.flush(t4.cardId)
      expect(liveAdds(t4.cardId)).toHaveLength(0)
      expect(session.taskList.listId).toBe('task-owner-other')
      expect(session.taskBoard).toEqual([])
      await closeTurn(session, t4)

      // 不是 Claude 的进程没有原生任务列表，不带清单。
      session.taskList = { ...session.taskList, board: [{ id: '1', subject: '未完成', status: 'pending' }] }
      const codex = new FakeAgentProc('codex', 'codex-thread-1')
      session.proc = codex
      session.wireProc(codex)
      const t5 = await openTurn(session, codex)
      turns.push(t5)
      await cardkit.flush(t5.cardId)
      expect(liveAdds(t5.cardId)).toHaveLength(0)
    } finally {
      for (const turn of turns) {
        session.stopFooterStatus(turn)
        await cardkit.dispose(turn.cardId)
      }
    }
  })
})

describe('Session codex plan live panel (plan_live)', () => {
  test('turn/plan/updated 首次建立 plan_live,后续原地 replace,最新计划始终在卡末', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'codex-session-1')
    session.proc = proc
    session.wireProc(proc)
    session.currentTurn = turnState('card_plan_live')
    session.currentTurn.planLiveInserted = false
    cardkit.recordCardCreated('card_plan_live', 1)

    try {
      const plan1 = { explanation: '第一版', plan: [{ step: '探查', status: 'inProgress' }] }
      proc.emit('turn_plan_updated', plan1)
      await cardkit.flush('card_plan_live')

      // 首次:建立 plan_live(insert_before footer)+ timeline 快照 plan_update_0
      const addLive = calls.find(c =>
        c.method === 'POST' && c.path === '/cards/card_plan_live/elements' &&
        String(c.body?.elements ?? '').includes('"plan_live"'))
      expect(addLive).toBeDefined()
      expect(addLive?.body.target_element_id).toBe('footer')
      expect(session.currentTurn.planLiveInserted).toBe(true)

      const plan2 = { explanation: '第二版', plan: [
        { step: '探查', status: 'completed' },
        { step: '接入', status: 'inProgress' },
      ] }
      proc.emit('turn_plan_updated', plan2)
      await cardkit.flush('card_plan_live')

      // 后续:PUT 原地 replace plan_live,内容是最新的第二版
      const putLive = calls.filter(c =>
        c.method === 'PUT' && c.path === '/cards/card_plan_live/elements/plan_live')
      expect(putLive.length).toBe(1)
      const replaced = JSON.parse(putLive[0].body.element)
      expect(replaced.expanded).toBe(true)
      expect(replaced.elements[0].content).toContain('- ✅ 探查')
      expect(replaced.elements[0].content).toContain('- 🔄 接入')
      expect(replaced.header.title.content).toBe('📋 当前计划 · 2 项 · 1 进行中 · 1 完成')

      // timeline 快照照旧累积(过程记录),且 insert_before plan_live(不被顶走)
      const snapshotAdds = calls.filter(c =>
        c.method === 'POST' && c.path === '/cards/card_plan_live/elements' &&
        String(c.body?.elements ?? '').includes('plan_update_'))
      expect(snapshotAdds).toHaveLength(2)
      expect(snapshotAdds.every(c => c.body.target_element_id === 'plan_live')).toBe(true)
    } finally {
      session.stopFooterStatus(session.currentTurn)
      await cardkit.dispose('card_plan_live')
    }
  })

  test('plan_live 建立后锚点指向 plan_live,任务总览仍紧贴 footer', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'codex-session-1')
    session.proc = proc
    session.wireProc(proc)
    const turn = turnState('card_anchor')
    turn.planLiveInserted = true
    turn.taskLiveInserted = true
    session.currentTurn = turn
    cardkit.recordCardCreated('card_anchor', 1)

    try {
      proc.emit('turn_plan_updated', { explanation: null, plan: [{ step: 'x', status: 'pending' }] })
      await cardkit.flush('card_anchor')
      // 已建立 → replace 路径,timeline 快照 insert_before plan_live
      const snapshotAdd = calls.find(c =>
        c.method === 'POST' && c.path === '/cards/card_anchor/elements' &&
        String(c.body?.elements ?? '').includes('plan_update_'))
      expect(snapshotAdd?.body.target_element_id).toBe('plan_live')
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose('card_anchor')
    }
  })

  test('空 plan 数组不建立 live 面板,也不把已建立的刷成占位', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'codex-session-1')
    session.proc = proc
    session.wireProc(proc)
    session.currentTurn = turnState('card_plan_empty')
    cardkit.recordCardCreated('card_plan_empty', 1)

    try {
      // 首次就是空数组 → 不建立
      proc.emit('turn_plan_updated', { explanation: null, plan: [] })
      await cardkit.flush('card_plan_empty')
      expect(session.currentTurn.planLiveInserted).toBe(false)
      expect(calls.some(c =>
        c.method === 'POST' && c.path === '/cards/card_plan_empty/elements' &&
        String(c.body?.elements ?? '').includes('plan_live'))).toBe(false)

      // 空数组首次 → 未建立;有效更新 → 此时才建立(POST add,内容含有效步骤)
      proc.emit('turn_plan_updated', { explanation: '有效', plan: [{ step: '有效步骤', status: 'inProgress' }] })
      await cardkit.flush('card_plan_empty')
      expect(session.currentTurn.planLiveInserted).toBe(true)
      const addLive = calls.filter(c =>
        c.method === 'POST' && c.path === '/cards/card_plan_empty/elements' &&
        String(c.body?.elements ?? '').includes('plan_live'))
      expect(addLive).toHaveLength(1)
      expect(addLive[0].body.elements).toContain('有效步骤')

      // 建立后再来空更新 → 不 replace,上次有效计划保留(0 条 PUT)
      proc.emit('turn_plan_updated', { explanation: null, plan: [] })
      await cardkit.flush('card_plan_empty')
      const putLive = calls.filter(c =>
        c.method === 'PUT' && c.path === '/cards/card_plan_empty/elements/plan_live')
      expect(putLive).toHaveLength(0)
    } finally {
      session.stopFooterStatus(session.currentTurn)
      await cardkit.dispose('card_plan_empty')
    }
  })
})

describe('Session live_elapsed second mode', () => {  test('second live_elapsed mode updates the main footer without background clock timers', async () => {
    // 显式钉死 second 模式，隔离本机配置差异。
    const cfg = config as any
    const previousRuntime = cfg.runtime
    cfg.runtime = { ...(previousRuntime ?? {}), live_elapsed: 'second' }
    const session = new Session('second-scheduling', 'chat_id') as any
    const turn = turnState('card_second_scheduling')
    cardkit.recordCardCreated(turn.cardId, 1)
    const delays: number[] = []
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation((
      (_callback: (...args: any[]) => void, delay?: number) => {
        delays.push(Number(delay ?? 0))
        return DETERMINISTIC_FOOTER_HANDLE
      }
    ) as typeof setTimeout)

    try {
      session.startThinkingFooter(turn)
      expect(delays).toHaveLength(1)
      expect(delays[0]).toBe(1000)
      await cardkit.flush(turn.cardId)
      await Bun.sleep(0)
      session.stopFooterStatus(turn)

      // startFooterStatus 先 Date.now() 记 startedAt,再 Date.now() 算 elapsed。
      // 第一次返回 base,后续返回 base+45s → 文案 Writing... (45s)。
      session.stopFooterStatus(turn)
      const base = Date.now()
      let nowCalls = 0
      const nowSpy = spyOn(Date, 'now').mockImplementation(() => {
        nowCalls += 1
        return nowCalls === 1 ? base : base + 45_000
      })
      try {
        session.startWritingFooter(turn)
      } finally {
        nowSpy.mockRestore()
      }
      await cardkit.flush(turn.cardId)
      const footerWrites = calls
        .filter(call => call.method === 'PUT' && call.path === `/cards/${turn.cardId}/elements/footer`)
        .map(call => JSON.parse(call.body.element).content as string)
      expect(footerWrites.at(-1)).toContain('Writing... (45s)')
    } finally {
      session.stopFooterStatus(turn)
      timeoutSpy.mockRestore()
      if (previousRuntime === undefined) delete cfg.runtime
      else cfg.runtime = previousRuntime
      await cardkit.dispose(turn.cardId)
    }
  })

  test.each([false, true])('a transient live footer failure recovers without pausing clocks (consumed UUID: %s)', async consumedUuid => {
    const session = new Session('footer-transient-miss', 'chat_id') as any
    const turn = turnState('card_footer_transient_miss')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1, (code, failure) => {
      session.onCardWriteFailure(turn, turn.cardId, code, failure)
    })
    const proxyEnv = Object.fromEntries([
      'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
    ].map(key => [key, process.env[key]]))
    // Keep the mocked fetch independent of system proxy discovery and Bun's direct dispatcher.
    for (const key of Object.keys(proxyEnv)) process.env[key] = /no_proxy/i.test(key) ? '*' : ''
    const retryDelays: number[] = []
    let now = Date.now()
    const clockSpy = spyOn(Date, 'now').mockImplementation(() => now)
    const originalSetTimeout = globalThis.setTimeout
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: any, delay: number, ...args: any[]) => {
      if ([3000, 4000, 5000, 8000, 15000, 60000].includes(delay)) {
        retryDelays.push(delay)
        now += delay
        return originalSetTimeout(callback, 0, ...args)
      }
      return originalSetTimeout(callback, delay, ...args)
    }) as typeof setTimeout)
    let footerAttempts = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
      if (method === 'PUT' && path === `/cards/${turn.cardId}/elements/footer`) {
        footerAttempts++
        if (footerAttempts === 1) {
          return new Response(JSON.stringify({ code: 300308, msg: 'Server Internal Error' }), {
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (consumedUuid && footerAttempts === 2) {
          return Response.json({ code: 200770, msg: 'ErrMsg: this UUID has been recently consumed;' })
        }
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    try {
      session.startThinkingFooter(turn)
      await cardkit.flush(turn.cardId)
      await waitUntil(() => !turn.footerStatusWriteCardId)
      expect(footerAttempts).toBe(consumedUuid ? 3 : 2)
      expect(retryDelays).toEqual(consumedUuid ? [3000, 8000] : [3000])
      expect(turn.footerStatusFailedCardId).not.toBe(turn.cardId)
      expect(turn.footerStatusHandle).not.toBeNull()
      expect(sentRawTexts).toHaveLength(0)
      expect(turn.cardWriteFailureNotices.size).toBe(0)

      session.startWritingFooter(turn)
      await cardkit.flush(turn.cardId)
      expect(footerAttempts).toBe(consumedUuid ? 4 : 3)
      expect(sentRawTexts).toHaveLength(0)
      expect(turn.cardWriteFailureNotices.size).toBe(0)
    } finally {
      session.stopFooterStatus(turn)
      try { await cardkit.dispose(turn.cardId) }
      finally {
        timeoutSpy.mockRestore()
        clockSpy.mockRestore()
        for (const [key, value] of Object.entries(proxyEnv)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    }
  })
})

describe('Session card outage backpressure', () => {
  test('slow live writes coalesce phase changes and cannot queue behind a terminal footer', async () => {
    const session = new Session('slow-footer', 'chat_id') as any
    const turn = turnState('card_slow_footer')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const baseFetch = globalThis.fetch
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let writes = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/elements/footer') && ++writes === 1) await gate
      return baseFetch(input, init)
    }) as typeof fetch
    try {
      session.startThinkingFooter(turn)
      await waitUntil(() => writes === 1)
      for (let i = 0; i < 20; i++) {
        session.startWorkingFooter(turn)
        session.startWritingFooter(turn)
      }
      const closed = session.closeTurnCard(undefined, { hasFreshResult: false })
      release()
      await closed
      expect(writes).toBe(2) // initial live write + final checked transaction
      expect(turn.footerStatusHandle).toBeNull()
      const footers = calls.filter(call => call.path.endsWith('/elements/footer'))
      expect(JSON.parse(footers.at(-1)!.body.element).content).toContain('✅')
      expect(cardkit.isDisposed(turn.cardId)).toBe(true)
    } finally {
      release()
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  })

  test.each([300308, 200770])('live footer failures stay silent without blocking body or final state (code: %s)', async code => {
    const cfg = config as any
    const previousRuntime = cfg.runtime
    cfg.runtime = { ...(previousRuntime ?? {}), live_elapsed: 'second' }
    const session = new Session('footer-outage', 'chat_id') as any
    const turn = turnState('card_footer_outage')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1, (code, failure) => session.onCardWriteFailure(turn, turn.cardId, code, failure))
    const proxyEnv = Object.fromEntries([
      'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
    ].map(key => [key, process.env[key]]))
    // Keep the mocked fetch independent of system proxy discovery and Bun's direct dispatcher.
    for (const key of Object.keys(proxyEnv)) process.env[key] = /no_proxy/i.test(key) ? '*' : ''
    const retryDelays: number[] = []
    let now = Date.now()
    const clockSpy = spyOn(Date, 'now').mockImplementation(() => now)
    const originalSetTimeout = globalThis.setTimeout
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: any, delay: number, ...args: any[]) => {
      if ([3000, 4000, 5000, 8000, 15000, 60000].includes(delay)) {
        retryDelays.push(delay)
        now += delay
        return originalSetTimeout(callback, 0, ...args)
      }
      return originalSetTimeout(callback, delay, ...args)
    }) as typeof setTimeout)
    const baseFetch = globalThis.fetch
    let rejectFooter = true
    let attempts = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/elements/footer')) {
        attempts++
        const consumed = code === 200770 && attempts % 2 === 0
        if (rejectFooter) return Response.json({
          code: consumed ? 200770 : 300308,
          msg: consumed ? 'this UUID has been recently consumed' : 'Server Internal Error',
        }, {
          headers: { 'x-tt-logid': `outage-${attempts}` },
        })
      }
      return baseFetch(input, init)
    }) as typeof fetch
    try {
      session.startThinkingFooter(turn)
      await cardkit.flush(turn.cardId)
      await waitUntil(() => turn.footerStatusFailedCardId === turn.cardId)
      const failedAttempts = 6
      expect(attempts).toBe(failedAttempts)
      expect(retryDelays).toEqual([3000, 8000, 15000, 15000, 15000, 4000])
      expect(turn.footerStatusHandle).toBeNull()
      expect(sentRawTexts).toHaveLength(0)
      expect(turn.cardWriteFailureNotices.size).toBe(0)
      session.startThinkingFooter(turn)
      await cardkit.flush(turn.cardId)
      expect(attempts).toBe(failedAttempts)
      expect(await cardkit.addElementChecked(turn.cardId, {
        tag: 'markdown', element_id: 'body_after_clock_failure', content: '正文仍然可以写入',
      })).toBe(true)
      rejectFooter = false
      session.startWorkingFooter(turn)
      await cardkit.flush(turn.cardId)
      await waitUntil(() => !turn.footerStatusWriteCardId)
      expect(attempts).toBe(failedAttempts + 1)
      expect(turn.footerStatusHandle).toBeNull()
      expect(JSON.parse(calls.filter(call => call.path.endsWith('/elements/footer')).at(-1)!.body.element).content)
        .toContain('Working...')
      await session.closeTurnCard(undefined, { hasFreshResult: false })
      expect(attempts).toBe(failedAttempts + 2)
      expect(cardkit.isDisposed(turn.cardId)).toBe(true)
      expect(sentRawTexts).toHaveLength(0)
    } finally {
      session.stopFooterStatus(turn)
      if (previousRuntime === undefined) delete cfg.runtime
      else cfg.runtime = previousRuntime
      try { await cardkit.dispose(turn.cardId) }
      finally {
        timeoutSpy.mockRestore()
        clockSpy.mockRestore()
        for (const [key, value] of Object.entries(proxyEnv)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    }
  }, 15_000)

  test('a retired card clock failure cannot pause the replacement card', async () => {
    const session = new Session('retired-footer', 'chat_id') as any
    const turn = turnState('card_retired_footer')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    cardkit.recordCardCreated('card_new_footer', 1)
    const baseFetch = globalThis.fetch
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let started = false
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/cards/card_retired_footer/elements/footer')) {
        started = true
        await gate
        return Response.json({ code: 300121, msg: 'element rejected' })
      }
      return baseFetch(input, init)
    }) as typeof fetch
    try {
      session.startThinkingFooter(turn)
      await waitUntil(() => started)
      session.stopFooterStatus(turn)
      turn.cardId = 'card_new_footer'
      session.startWorkingFooter(turn)
      await cardkit.flush(turn.cardId)
      release()
      await cardkit.flush('card_retired_footer')
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(turn.footerStatusFailedCardId).toBeUndefined()
      expect(turn.footerStatusLabel).toBe('Working...')
      expect(sentRawTexts).toHaveLength(0)
    } finally {
      release()
      session.stopFooterStatus(turn)
      await cardkit.dispose('card_retired_footer')
      await cardkit.dispose(turn.cardId)
    }
  })

  test('a status card with no card_id is closed by message ID and the original diagnostic is preserved', async () => {
    const session = new Session('status-convert', 'chat_id')
    const convert = spyOn(cardkit, 'convertMessageToCard').mockRejectedValue(new Error('convert rejected'))
    try {
      expect(await session.openStatusCard('hi', '启动')).toBeNull()
      expect(updatedCards).toHaveLength(1)
      expect(updatedCards[0]).toMatchObject(['om_status_1', { config: { streaming_mode: false } }])
      expect(sentRawTexts[0]).toContain('convert rejected')
    } finally { convert.mockRestore() }
  })

  test('a thrown start still stops the hi timer and an unconfirmed close retains state only temporarily', async () => {
    const session = new Session('status-close', 'chat_id') as any
    session.start = async () => { throw new Error('backend failed') }
    const close = spyOn(cardkit, 'patchSettingsChecked').mockResolvedValue(false)
    const retain = spyOn(cardkit, 'disposeLater')
    try {
      await session.runCommand('hi')
      expect(retain).toHaveBeenCalledTimes(1)
      expect(sentRawTexts.join('\n')).toContain('启动失败：backend failed')
      expect(sentRawTexts.join('\n')).toContain('settings=MISS')
    } finally {
      for (const [id] of retain.mock.calls) await cardkit.dispose(id)
      close.mockRestore()
      retain.mockRestore()
    }
  })

  test('status card clocks pause silently after failure but still commit the final status', async () => {
    const session = new Session('status-footer-outage', 'chat_id') as any
    const baseFetch = globalThis.fetch
    let rejectFooter = true
    let attempts = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/elements/footer')) {
        attempts++
        if (rejectFooter) return Response.json({ code: 300121, msg: 'element rejected' })
      }
      return baseFetch(input, init)
    }) as typeof fetch
    const handle = await session.openStatusCard('状态操作', '进行中')
    try {
      await cardkit.flush(handle.cardId)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(sentRawTexts).toHaveLength(0)
      session.setStatusCard(handle, '进行中')
      await cardkit.flush(handle.cardId)
      expect(attempts).toBe(1)
      rejectFooter = false
      session.setStatusCard(handle, '新进度')
      await cardkit.flush(handle.cardId)
      expect(attempts).toBe(2)
      await session.closeStatusCard(handle, '完成')
      expect(attempts).toBe(3)
      expect(cardkit.isDisposed(handle.cardId)).toBe(true)
      expect(sentRawTexts).toHaveLength(0)
    } finally {
      handle.timer.stop()
      await cardkit.dispose(handle.cardId)
    }
  })
})

describe('Session lifecycle reliability', () => {
  test('explicit restart continuation sends a new request on the restored native conversation', async () => {
    const session = new Session('daemon-continue-ready', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'saved-thread')
    session.selectedProvider = 'codex'
    session.selectedTokenSourceId = null
    session.proc = proc
    session.lastSessionId = proc.sessionId
    session.lastSessionRef = { provider: 'codex', sessionId: proc.sessionId, cwd: session.workDir }
    session.initCount = 1
    session.status = 'idle'
    session.spawnAgent = () => { throw new Error('must not spawn another conversation') }
    try {
      await session.continueAfterDaemonRestart()
      expect(proc.sentTexts).toHaveLength(1)
      expect(proc.sentTexts[0]).toContain('[宿主重启自动续接]')
      expect(proc.sentTexts[0]).toContain('不要重复已完成的测试或操作')
      expect(session.lastSessionId).toBe('saved-thread')
      expect(proc.killCalls).toBe(0)
      await expect(session.continueAfterDaemonRestart()).rejects.toThrow('未发送自动续接请求')
      expect(proc.sentTexts).toHaveLength(1)
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('the restart continuation notifies the restored last sender', async () => {
    // 重启后进程里没有发送者：续接轮的通知标签也必须发到原来那个人手机上。
    const session = new Session('daemon-continue-notify', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'saved-thread')
    session.selectedProvider = 'codex'
    session.selectedTokenSourceId = null
    session.proc = proc
    session.lastSessionId = proc.sessionId
    session.lastSessionRef = { provider: 'codex', sessionId: proc.sessionId, cwd: session.workDir }
    session.initCount = 1
    session.status = 'idle'
    session.spawnAgent = () => { throw new Error('must not spawn another conversation') }
    setLastUserMessageSender('ou_restored')
    try {
      await session.continueAfterDaemonRestart()
      expect(lastUserMessageSenderCalls).toEqual(['chat_id'])
      const turn = session.currentTurn
      expect(turn).not.toBeNull()
      // 续接轮的发送者（也是它交付大文件时的发起人）来自会话尾部的那条用户消息。
      expect(turn.userOpenId).toBe('ou_restored')
      turn.agentNotice = '已完成'
      await session.closeTurnCard(undefined, { hasFreshResult: true })
      expect(urgentPushes).toEqual([[turn.messageId, ['ou_restored']]])
      // 收尾时已有接收人，不再重复查询。
      expect(lastUserMessageSenderCalls).toEqual(['chat_id'])
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('a host-started turn without an in-memory sender pushes to the chat\'s last real sender', async () => {
    const session = new Session('probe-restored-aware', 'chat_id') as any
    const turn = { ...turnState('card_restored_wakeup'), userOpenId: '', trigger: 'scheduled_wakeup', agentNotice: '已完成' }
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    setLastUserMessageSender('ou_restored')
    try {
      await session.closeTurnCard(undefined, { hasFreshResult: true })
      expect(urgentPushes).toEqual([['om_session_turn', ['ou_restored']]])
      expect(lastUserMessageSenderCalls).toEqual(['chat_id'])
    } finally {
      await cardkit.dispose(turn.cardId)
      session.dispose()
    }
  })

  test('a failed last-sender lookup is logged and never blocks the close', async () => {
    const session = new Session('probe-restored-lookup-failed', 'chat_id') as any
    const turn = { ...turnState('card_restored_lookup_failed'), userOpenId: '', trigger: 'bg_task_resume', agentNotice: '已完成' }
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    setLastUserMessageSenderError(new Error('message.list unavailable'))
    const logged = spyOn(logModule, 'logError').mockImplementation(() => {})
    try {
      await session.closeTurnCard(undefined, { hasFreshResult: true })
      expect(urgentPushes).toHaveLength(0)
      expect(logged).toHaveBeenCalledWith('session: last message sender lookup failed', expect.any(Error))
      expect(cardkit.isDisposed(turn.cardId)).toBe(true)
    } finally {
      logged.mockRestore()
      await cardkit.dispose(turn.cardId)
      session.dispose()
    }
  })

  test('a restart continuation on Claude Code pings the restored sender after its native init opens the card', async () => {
    // Claude 的 init 与 sessionId 要到首条原生消息才出现：续接轮的卡由 init 路径
    // 用 `lastUserOpenId` 打开，所以找回来的发送者必须在提交续接请求前就位，
    // 收尾的加急才会落到原来那个人手机上。
    const session = new Session('daemon-continue-claude-notify', 'chat_id') as any
    const ref = { provider: 'claude' as const, sessionId: 'saved-claude-session', cwd: session.workDir }
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = null
    session.lastSessionRef = ref
    session.lastSessionId = ref.sessionId
    const proc = new FakeAgentProc('claude', null)
    proc.resumedSessionId = ref.sessionId
    session.spawnAgent = () => proc
    setLastUserMessageSender('ou_restored')
    try {
      expect(await session.restoreAfterDaemonRestart()).toBe(true)
      await session.continueAfterDaemonRestart()
      expect(lastUserMessageSenderCalls).toEqual(['chat_id'])
      // 首条原生消息到达，Claude 才给出 init 和会话 ID。
      proc.sessionId = ref.sessionId
      proc.emit('init', { session_id: ref.sessionId })
      await waitUntil(() => session.currentTurn !== null)
      const turn = session.currentTurn
      expect(turn.userOpenId).toBe('ou_restored')
      turn.agentNotice = '已完成'
      await session.closeTurnCard(undefined, { hasFreshResult: true })
      expect(urgentPushes).toEqual([[turn.messageId, ['ou_restored']]])
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('restart continuation reaches a restored Claude conversation before its first native message', async () => {
    // Claude reports system/init and its session id only once a turn starts. A daemon-restored
    // process is initialized and idle with neither, the state the first ordinary message meets.
    const session = new Session('daemon-continue-claude', 'chat_id') as any
    const ref = { provider: 'claude' as const, sessionId: 'saved-claude-session', cwd: session.workDir }
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = null
    session.lastSessionRef = ref
    session.lastSessionId = ref.sessionId
    const proc = new FakeAgentProc('claude', null)
    proc.resumedSessionId = ref.sessionId
    let spawnCount = 0
    session.spawnAgent = (source: unknown) => {
      expect(source).toEqual(ref)
      spawnCount++
      return proc
    }
    try {
      expect(await session.restoreAfterDaemonRestart()).toBe(true)
      expect(session.status).toBe('idle')
      expect(session.initCount).toBe(0)
      expect(proc.sessionId).toBeNull()
      await session.continueAfterDaemonRestart()
      expect(proc.sentTexts).toHaveLength(1)
      expect(proc.sentTexts[0]).toContain('[宿主重启自动续接]')
      // A second request is refused while the first is still unconsumed: never two continuations.
      await expect(session.continueAfterDaemonRestart()).rejects.toThrow('未发送自动续接请求')
      // The native turn then starts on the restored conversation and its init opens the turn card.
      proc.sessionId = ref.sessionId
      proc.emit('init', { session_id: ref.sessionId })
      for (let i = 0; i < 20 && !session.currentTurn; i++) await new Promise(resolve => setTimeout(resolve, 5))
      expect(session.currentTurn).not.toBeNull()
      expect(proc.sentTexts).toHaveLength(1)
      expect(spawnCount).toBe(1)
      expect(proc.killCalls).toBe(0)
      expect(session.lastSessionId).toBe(ref.sessionId)
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('restart continuation submits through a real restored ClaudeAgentProcess before any native message', async () => {
    const agentUpdates = await import('./agent-updates')
    const inputs: any[] = []
    let finish!: () => void
    const ended = new Promise<void>(resolve => { finish = resolve })
    // Streaming input: the SDK yields nothing, neither init nor a session id, before the first input.
    const sdk = spyOn(agentUpdates, 'loadClaudeSdk').mockResolvedValue({
      query({ prompt }: any) {
        void (async () => { for await (const message of prompt) inputs.push(message) })()
        return {
          accountInfo: async () => ({}),
          interrupt: async () => ({ still_queued: [] }),
          close() { finish() },
          async *[Symbol.asyncIterator]() { await ended },
        }
      },
    } as any)
    const configDir = mkdtempSync(join(tmpdir(), 'restart-continue-claude-'))
    const session = new Session('daemon-continue-real-claude', 'chat_id') as any
    const ref = { provider: 'claude' as const, sessionId: 'saved-claude-session', cwd: session.workDir }
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = null
    session.selectedEffort = 'max'
    session.lastSessionRef = ref
    session.lastSessionId = ref.sessionId
    let proc: any = null
    session.spawnAgent = () => (proc = new ClaudeAgentProcess({ workDir: session.workDir, effort: 'max',
      resumeSessionId: ref.sessionId, transformEnv: (env: Record<string, string | undefined>) => ({ ...env, CLAUDE_CONFIG_DIR: configDir }) }))
    try {
      expect(await session.restoreAfterDaemonRestart()).toBe(true)
      expect(session.initCount).toBe(0)
      expect(proc.sessionId).toBeNull()
      expect(proc.resumedSessionId).toBe(ref.sessionId)
      await session.continueAfterDaemonRestart()
      for (let i = 0; i < 40 && inputs.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5))
      expect(inputs).toHaveLength(1)
      expect(JSON.stringify(inputs[0])).toContain('[宿主重启自动续接]')
    } finally {
      await session.stop('测试收尾', { announce: false })
      sdk.mockRestore()
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  test.each(['fork-or-fresh', 'other-conversation'])(
    'restart continuation refuses a Claude process that does not resume the saved conversation in place: %s', async reason => {
      const session = new Session(`daemon-continue-claude-${reason}`, 'chat_id') as any
      const ref = { provider: 'claude' as const, sessionId: 'saved-claude-session', cwd: session.workDir }
      session.selectedProvider = 'claude'
      session.selectedTokenSourceId = null
      session.lastSessionRef = ref
      session.lastSessionId = ref.sessionId
      const proc = new FakeAgentProc('claude', null)
      proc.resumedSessionId = reason === 'other-conversation' ? 'another-session' : null
      session.proc = proc
      session.initCount = 0
      session.status = 'idle'
      session.spawnAgent = () => { throw new Error('must not spawn another conversation') }
      try {
        await expect(session.continueAfterDaemonRestart()).rejects.toThrow('未发送')
        expect(proc.sentTexts).toEqual([])
        expect(session.lastSessionId).toBe(ref.sessionId)
      } finally { session.proc = null; session.dispose() }
    },
  )

  test('ClaudeAgentProcess names only an in-place resume as the conversation it continues', () => {
    expect(new ClaudeAgentProcess({ workDir: '/tmp', effort: 'max', resumeSessionId: 'saved' }).resumedSessionId).toBe('saved')
    expect(new ClaudeAgentProcess({ workDir: '/tmp', effort: 'max', resumeSessionId: 'saved', forkSession: true }).resumedSessionId).toBeNull()
    expect(new ClaudeAgentProcess({ workDir: '/tmp', effort: 'max' }).resumedSessionId).toBeNull()
  })

  test.each(['quota', 'exited', 'different-thread', 'busy', 'different-source', 'exits-before-send', 'card-open-failed'])(
    'restart continuation never opens a fresh conversation or queues into an unavailable one: %s', async reason => {
      const session = new Session(`daemon-continue-${reason}`, 'chat_id') as any
      const proc = new FakeAgentProc('codex', 'saved-thread')
      session.selectedProvider = 'codex'
      session.selectedTokenSourceId = null
      session.proc = proc
      session.lastSessionId = proc.sessionId
      session.lastSessionRef = { provider: 'codex', sessionId: proc.sessionId, cwd: session.workDir }
      session.initCount = 1
      session.status = 'idle'
      if (reason === 'quota') { session.daemonRestoreRequired = true; session.status = 'starting' }
      if (reason === 'exited') proc.alive = false
      if (reason === 'different-thread') proc.sessionId = 'another-thread'
      if (reason === 'busy') session.pendingUserMessageCount = 1
      if (reason === 'different-source') session.selectedTokenSourceId = 'other-source'
      if (reason === 'exits-before-send') session.stopIdleMismatchedProcessUnlocked = async () => { proc.alive = false }
      if (reason === 'card-open-failed') session.openTurnCard = async () => null
      session.spawnAgent = () => { throw new Error('must not spawn another conversation') }
      try {
        await expect(session.continueAfterDaemonRestart()).rejects.toThrow('未发送')
        expect(proc.sentTexts).toEqual([])
        expect(session.pendingMidTurnMsgs).toEqual([])
        expect(session.lastSessionId).toBe('saved-thread')
      } finally { session.proc = null; session.dispose() }
    },
  )

  test('daemon recovery finishes the saved thread initialization before delivering a queued message', async () => {
    const session = new Session('daemon-restore-input', 'chat_id') as any
    const ref = { provider: 'codex' as const, sessionId: 'saved-thread', cwd: session.workDir }
    session.selectedProvider = 'codex'
    // Match the source-less fake process, independently of registry test order.
    session.selectedTokenSourceId = null
    session.lastSessionRef = ref
    session.lastSessionId = ref.sessionId
    let releaseInit!: () => void
    let spawned!: () => void
    const spawnReady = new Promise<void>(resolve => { spawned = resolve })
    const proc = new FakeAgentProc('codex', ref.sessionId)
    proc.launchKind = 'resume'
    proc.initialization = new Promise<void>(resolve => { releaseInit = resolve })
    let spawnCount = 0
    session.spawnAgent = (source: unknown) => {
      expect(source).toEqual(ref)
      spawnCount++
      spawned()
      return proc
    }

    const restoration = session.restoreAfterDaemonRestart()
    await spawnReady
    const message = session.onUserMessage('重启期间收到的消息')
    await Promise.resolve()
    expect(proc.sentTexts).toEqual([])
    expect(session.shouldRevive()).toBe(true)
    proc.emit('init', { session_id: ref.sessionId })
    releaseInit()
    try {
      expect(await restoration).toBe(true)
      await message
      expect(spawnCount).toBe(1)
      expect(proc.killCalls).toBe(0)
      expect(proc.sentTexts).toEqual(["重启期间收到的消息"])
      expect(session.lastSessionId).toBe(ref.sessionId)
    } finally {
      await session.stop('测试收尾', { announce: false })
    }
  })

  test.each(['codex', 'claude', 'dsh'] as const)('failed %s daemon recovery blocks queued input and preserves the resume point until an explicit retry', async provider => {
    const session = new Session(`daemon-restore-failure-${provider}`, 'chat_id') as any
    const ref = { provider, sessionId: 'saved-thread', cwd: session.workDir }
    session.selectedProvider = provider
    if (provider === 'dsh') session.selectedEffort = 'off'
    session.lastSessionRef = ref
    session.lastSessionId = ref.sessionId
    resumeRefs.set(`${session.sessionName}:${provider}`, ref)
    let fail = true
    let spawnCount = 0
    session.spawnAgent = () => {
      spawnCount++
      const proc = new FakeAgentProc(provider, ref.sessionId)
      if (fail) proc.initializationPromise = async () => { throw new Error('resume transport failed') }
      return proc
    }

    expect(await session.restoreAfterDaemonRestart()).toBe(false)
    expect(session.shouldRevive()).toBe(true)
    await session.onUserMessage('不得开启新会话')
    expect(spawnCount).toBe(1)
    expect(session.proc).toBeNull()
    expect(session.lastSessionId).toBe(ref.sessionId)
    expect(resumeRefs.get(`${session.sessionName}:${provider}`)).toEqual(ref)
    expect(sentTexts.join('\n')).toContain('这条消息未送给 Agent')
    expect(clearedResumes).toEqual([])

    fail = false
    expect(await session.restart(true, { announce: false })).toBe(true)
    expect(session.daemonRestoreRequired).toBe(false)
    expect(session.lastSessionId).toBe(ref.sessionId)
    await session.stop('测试收尾', { announce: false })
    expect(session.shouldRevive()).toBe(false)
  })

  test('daemon recovery without a resume point never creates a fresh conversation implicitly', async () => {
    const session = new Session('daemon-restore-missing', 'chat_id') as any
    let spawns = 0
    session.spawnAgent = () => { spawns++; return new FakeAgentProc('codex') }
    expect(await session.restoreAfterDaemonRestart()).toBe(false)
    await session.onUserMessage('不得创建新会话')
    expect(spawns).toBe(0)
    expect(session.shouldRevive()).toBe(true)
    await session.stop('用户明确停止', { announce: false })
    expect(session.shouldRevive()).toBe(false)
  })

  test('a daemon restore waiting for Codex quota says so and queues messages for the original conversation instead of reporting a failed restore', async () => {
    const session = new Session('daemon-restore-quota', 'chat_id') as any
    session.selectedProvider = 'codex'
    const ref = { provider: 'codex' as const, sessionId: 'thread-quota', cwd: session.workDir }
    session.lastSessionRef = ref
    session.lastSessionId = ref.sessionId
    resumeRefs.set(`${session.sessionName}:codex`, ref)
    // 全部账号都在等额度：进程续接原会话，还没选出账号。
    const proc = new FakeAgentProc('codex') as any
    proc.quotaWaitPromise = () => Promise.resolve()
    proc.turnRetry = { reason: 'quota', phase: 'waiting', attempt: 0, delayMs: 60_000, message: '暂无可用账号 · 自动等待恢复' }
    let spawns = 0
    session.spawnAgent = (resumeRef: any) => { spawns++; expect(resumeRef).toEqual(ref); return proc }
    proc.initialization = new Promise<void>(() => {})
    try {
      expect(await session.restoreAfterDaemonRestart()).toBe(true)
      expect(session.status).toBe('starting')
      expect(session.daemonRestoreRequired).toBe(true)
      await session.onUserMessage('额度恢复后接着做')
      expect(sentTexts.join('\n')).not.toContain('恢复尚未成功')
      expect(sentTexts.at(-1)).toContain('正在等待 Codex 额度恢复')
      // 交给续接原会话的进程排队，不新建会话。
      expect(spawns).toBe(1)
      expect(proc.sentTexts).toEqual(['额度恢复后接着做'])
      expect(session.lastSessionId).toBe(ref.sessionId)
      // 等待以失败结束（不再处于额度等待）：仍按恢复失败处理，消息不送出。
      proc.turnRetry = null
      await session.onUserMessage('不得送出')
      expect(proc.sentTexts).toHaveLength(1)
      expect(sentTexts.at(-1)).toContain('恢复尚未成功')
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('restart continuation during the Codex quota wait sends nothing and names the wait instead of a failed restore', async () => {
    const { RestartContinuationQuotaWaitError, restartContinuationFailureText } = await import('./daemon-session-recovery')
    const session = new Session('daemon-continue-quota', 'chat_id') as any
    session.selectedProvider = 'codex'
    const ref = { provider: 'codex' as const, sessionId: 'thread-continue-quota', cwd: session.workDir }
    session.lastSessionRef = ref
    session.lastSessionId = ref.sessionId
    resumeRefs.set(`${session.sessionName}:codex`, ref)
    const proc = new FakeAgentProc('codex') as any
    proc.quotaWaitPromise = () => Promise.resolve()
    proc.turnRetry = { reason: 'quota', phase: 'waiting', attempt: 0, delayMs: 60_000, message: '暂无可用账号 · 自动等待恢复' }
    session.spawnAgent = () => proc
    proc.initialization = new Promise<void>(() => {})
    try {
      expect(await session.restoreAfterDaemonRestart()).toBe(true)
      const waiting = await session.continueAfterDaemonRestart().then(() => undefined, (error: unknown) => error)
      expect(waiting).toBeInstanceOf(RestartContinuationQuotaWaitError)
      expect(restartContinuationFailureText(waiting))
        .toBe('⚠️ 重启后未自动续接：所有 Codex 账号额度暂时用尽，额度恢复后在本群发一条消息即可在原会话继续。')
      expect(proc.sentTexts).toEqual([])
      // 等待以失败结束（不再处于额度等待）：其他原因的提示照旧。
      proc.turnRetry = null
      const failed = await session.continueAfterDaemonRestart().then(() => undefined, (error: unknown) => error)
      expect(failed).not.toBeInstanceOf(RestartContinuationQuotaWaitError)
      expect(restartContinuationFailureText(failed)).toBe('⚠️ 重启自动续接失败：原会话尚未恢复为空闲可用状态，未发送自动续接请求')
      expect(proc.sentTexts).toEqual([])
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('explicit fresh start clears a failed daemon recovery guard', async () => {
    const session = new Session('daemon-restore-fresh', 'chat_id') as any
    session.selectedProvider = 'codex'
    expect(await session.restoreAfterDaemonRestart()).toBe(false)
    const proc = new FakeAgentProc('codex', 'new-thread')
    proc.launchKind = 'fresh'
    session.spawnAgent = () => proc
    expect(await session.start({ announce: false })).toBe(true)
    expect(session.daemonRestoreRequired).toBe(false)
    await session.stop('测试收尾', { announce: false })
  })

  for (const provider of ['claude', 'codex', 'dsh', 'agy'] as const) {
    for (const outcome of ['ready', 'timeout'] as const) {
      test(`${provider} 恢复共用十分钟时限，截止前保持等待，${outcome}`, async () => {
        const session = new Session(`slow-resume-${provider}`, 'chat_id') as any
        const ref = { provider, sessionId: 'saved-session', cwd: session.workDir }
        session.selectedProvider = provider
        session.selectedTokenSourceId = null
        session.lastSessionRef = ref
        session.lastSessionId = ref.sessionId
        const proc = new FakeAgentProc(provider)
        proc.resumedSessionId = ref.sessionId
        session.spawnAgent = () => proc
        let ready!: () => void
        proc.initialization = new Promise<void>(resolve => { ready = resolve })
        const started = new Promise<void>(resolve => { proc.sendInitialize = resolve })
        const statuses: string[] = []
        const kill = spyOn(proc, 'kill')
        let now = 0
        let nextId = 1
        const timers = new Map<number, { due: number; callback: () => void }>()
        const timeout = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay: number) => {
          const id = nextId++
          timers.set(id, { due: now + delay, callback })
          return id as unknown as ReturnType<typeof setTimeout>
        }) as typeof setTimeout)
        const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((id: number) => { timers.delete(id) }) as typeof clearTimeout)
        const advanceTo = async (elapsed: number) => {
          now = elapsed
          for (const [id, timer] of timers) {
            if (timer.due > now) continue
            timers.delete(id)
            timer.callback()
          }
          await Bun.sleep(0)
        }
        try {
          const waiting = session.restart(true, { announce: false, onStatus: (status: string) => statuses.push(status) })
          await started
          await advanceTo(599_999)
          expect(session.status).toBe('starting')
          expect(kill).not.toHaveBeenCalled()
          expect(statuses.filter(status => status.includes('仍在等待'))).toHaveLength(1)
          if (outcome === 'ready') {
            ready()
            expect(await waiting).toBe(true)
            expect(session.status).toBe('idle')
            expect(kill).not.toHaveBeenCalled()
          } else {
            await advanceTo(600_000)
            expect(await waiting).toBe(false)
            expect(session.status).toBe('stopped')
            expect(session.proc).toBeNull()
            expect(session.lastSessionRef).toEqual(ref)
            expect(statuses.at(-1)).toContain('恢复超时（10 分钟）')
            expect(kill).toHaveBeenCalledTimes(1)
            expect(kill).toHaveBeenCalledWith(provider === 'claude' ? undefined : 1_000)
          }
          expect(timers.size).toBe(0)
        } finally {
          timeout.mockRestore()
          clear.mockRestore()
          kill.mockRestore()
          ready()
          if (session.proc) await session.stop('测试收尾', { announce: false })
        }
      })
    }
  }

  test('a fresh startup timeout shows the same ten-minute limit and never reports ready', async () => {
    const session = new Session('codex-timeout', 'chat_id') as any
    const proc = new FakeAgentProc('codex', null)
    const statuses: string[] = []
    session.selectedProvider = 'codex'
    session.spawnAgent = () => proc
    session.initializeProcess = async () => ({ state: 'timeout' })

    const ok = await session.start({
      announce: false,
      onStatus: (status: string) => statuses.push(status),
    })

    expect(ok).toBe(false)
    expect(proc.killCalls).toBe(1)
    expect(session.proc).toBeNull()
    expect(session.status).toBe('stopped')
    expect(statuses.at(-1)).toContain('启动超时（10 分钟）')
    expect(statuses.some(status => status.includes('已就绪'))).toBe(false)
  })

  test('Codex initialization rejection surfaces the method-specific error instead of the outer timeout', async () => {
    const session = new Session('codex-init-error', 'chat_id') as any
    const proc = new FakeAgentProc('codex', null)
    proc.initialization = Promise.reject(new Error(
      'codex app-server thread/start request timed out after 30000ms (id=2)',
    ))
    const statuses: string[] = []
    session.selectedProvider = 'codex'
    session.spawnAgent = () => proc

    const ok = await session.start({
      announce: false,
      onStatus: (status: string) => statuses.push(status),
    })

    expect(ok).toBe(false)
    expect(proc.killCalls).toBe(1)
    expect(statuses.join('\n')).toContain('thread/start request timed out after 30000ms (id=2)')
    expect(statuses.join('\n')).not.toContain('启动超时')
    expect(statuses.join('\n')).not.toContain('已就绪')
  })

  test('Codex init failure also exposes an unconfirmed process termination', async () => {
    const session = new Session('codex-init-kill-fails', 'chat_id') as any
    const proc = new FakeAgentProc('codex', null)
    proc.initialization = Promise.reject(new Error('thread/start transport failed'))
    proc.kill = async () => {
      proc.killCalls++
      throw new Error('kill timeout')
    }
    session.selectedProvider = 'codex'
    session.spawnAgent = () => proc
    const statuses: string[] = []

    const ok = await session.start({
      announce: false,
      onStatus: (status: string) => statuses.push(status),
    })

    expect(ok).toBe(false)
    expect(session.blockedProc).toBe(proc)
    expect(statuses.join('\n')).toContain('thread/start transport failed')
    expect(statuses.join('\n')).toContain('进程终止未确认: kill timeout')

    proc.alive = false
    proc.emit('exit', { code: null, signal: 'SIGKILL', expected: true })
  })

  test('confirmed no-rollout resume failure invalidates only the matching legacy ghost binding', async () => {
    const session = new Session('codex-ghost-resume', 'chat_id') as any
    const ghostId = '0198d6fa-1234-7000-8000-000000000001'
    const ghostRef = { provider: 'codex' as const, sessionId: ghostId, cwd: session.workDir }
    session.selectedProvider = 'codex'
    session.lastSessionRef = ghostRef
    session.lastSessionId = ghostRef.sessionId
    resumeRefs.set(`${session.sessionName}:codex`, ghostRef)
    const proc = new FakeAgentProc('codex', null)
    proc.launchKind = 'resume'
    proc.initialization = Promise.reject(new CodexRpcResponseError(
      'thread/resume', 2, -32600, `no rollout found for thread id ${ghostId}`,
    ))
    session.spawnAgent = () => proc
    const statuses: string[] = []

    const ok = await session.restart(true, {
      announce: false,
      onStatus: (status: string) => statuses.push(status),
    })

    expect(ok).toBe(false)
    expect(proc.killCalls).toBe(1)
    expect(clearedResumes).toContainEqual([session.sessionName, 'codex'])
    expect(resumeRefs.has(`${session.sessionName}:codex`)).toBe(false)
    expect(session.lastSessionRef).toBeNull()
    expect(session.lastSessionId).toBeNull()
    expect(statuses.join('\n')).toContain(`no rollout found for thread id ${ghostId}`)
    expect(statuses.join('\n')).toContain('已作废无 rollout 的恢复点')
  })

  test('unrelated or mismatched Codex resume errors never clear a binding', () => {
    const session = new Session('codex-resume-keep', 'chat_id') as any
    const currentId = '0198d6fa-1234-7000-8000-000000000010'
    const olderId = '0198d6fa-1234-7000-8000-000000000011'
    const ref = { provider: 'codex' as const, sessionId: currentId, cwd: session.workDir }
    session.selectedProvider = 'codex'
    session.lastSessionRef = ref
    session.lastSessionId = ref.sessionId
    resumeRefs.set(`${session.sessionName}:codex`, ref)

    expect(session.invalidateMissingCodexResume(
      ref.sessionId,
      new Error('codex app-server thread/resume failed: account unavailable'),
    )).toBeNull()
    expect(session.invalidateMissingCodexResume(
      ref.sessionId,
      new CodexRpcResponseError(
        'thread/resume', 2, -32600, `no rollout found for thread id ${olderId}`,
      ),
    )).toBeNull()
    expect(session.invalidateMissingCodexResume(
      ref.sessionId,
      new CodexRpcResponseError(
        'thread/resume', 3, -32000, `no rollout found for thread id ${currentId}`,
      ),
    )).toBeNull()
    expect(session.invalidateMissingCodexResume(
      ref.sessionId,
      new CodexRpcResponseError(
        'thread/resume', 4, -32600, `prefix: no rollout found for thread id ${currentId}`,
      ),
    )).toBeNull()

    expect(clearedResumes).toEqual([])
    expect(resumeRefs.get(`${session.sessionName}:codex`)).toEqual(ref)
    expect(session.lastSessionId).toBe(ref.sessionId)
  })

  test('legacy cwd-null ghost binding is invalidated during thread/read migration', async () => {
    const session = new Session('codex-legacy-ghost', 'chat_id') as any
    const ghostId = '0198d6fa-1234-7000-8000-000000000099'
    const ghostRef = { provider: 'codex' as const, sessionId: ghostId, cwd: null }
    session.selectedProvider = 'codex'
    session.lastSessionRef = ghostRef
    session.lastSessionId = ghostId
    resumeRefs.set(`${session.sessionName}:codex`, ghostRef)
    session.resolveLegacyResumeRef = async () => {
      const readError = new CodexRpcResponseError(
        'thread/read', 2, -32600, `no rollout found for thread id ${ghostId}`,
      )
      const cleanupError = new Error('catalog kill timeout')
      throw new AggregateError(
        [readError, cleanupError],
        `Codex legacy resume lookup and cleanup failed: read=${readError.message}; cleanup=${cleanupError.message}`,
      )
    }
    let spawnCalls = 0
    session.spawnAgent = () => { spawnCalls++; return new FakeAgentProc('codex') }
    const statuses: string[] = []

    const ok = await session.restart(true, {
      announce: false,
      onStatus: (status: string) => statuses.push(status),
    })

    expect(ok).toBe(false)
    expect(spawnCalls).toBe(0)
    expect(clearedResumes).toContainEqual([session.sessionName, 'codex'])
    expect(session.lastSessionRef).toBeNull()
    expect(session.lastSessionId).toBeNull()
    expect(statuses.join('\n')).toContain('旧会话不可恢复')
    expect(statuses.join('\n')).toContain('已作废无 rollout 的恢复点')
    expect(statuses.join('\n')).toContain('catalog kill timeout')
  })

  test('serializes concurrent restarts so a kill completes before either replacement spawn', async () => {
    const session = new Session('restart-race', 'chat_id') as any
    const initial = new FakeAgentProc('claude', 'session-initial')
    session.proc = initial
    session.selectedProvider = 'claude'
    session.waitForProcEarlyFailure = async () => ({ state: 'ready' })

    let releaseInitialKill: () => void = () => {}
    const initialKillGate = new Promise<void>(resolve => { releaseInitialKill = resolve })
    initial.kill = async () => {
      initial.killCalls++
      await initialKillGate
      initial.alive = false
      initial.emit('exit', { code: 0, signal: null, expected: true })
    }

    const spawned: FakeAgentProc[] = []
    const aliveAtSpawn: number[] = []
    session.spawnAgent = () => {
      aliveAtSpawn.push([initial, ...spawned].filter(proc => proc.alive).length)
      const proc = new FakeAgentProc('claude', `session-${spawned.length + 1}`)
      spawned.push(proc)
      return proc
    }

    const first = session.restart(false, { announce: false })
    const second = session.restart(false, { announce: false })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(initial.killCalls).toBe(1)
    expect(spawned).toHaveLength(0)
    releaseInitialKill()

    expect(await Promise.all([first, second])).toEqual([true, true])
    expect(aliveAtSpawn).toEqual([0, 0])
    expect(spawned).toHaveLength(2)
    expect(spawned[0].killCalls).toBe(1)
    expect(spawned.filter(proc => proc.alive)).toEqual([spawned[1]])
    expect(session.proc).toBe(spawned[1])

    await session.stop('测试收尾', { announce: false })
  })

  test('restart freezes a Codex conversation that materializes while the old process is stopping', async () => {
    const session = new Session('restart-materialize-race', 'chat_id') as any
    session.selectedProvider = 'codex'
    const oldProc = new FakeAgentProc('codex', 'materialized-thread')
    oldProc.launchKind = 'fresh'
    oldProc.conversationResumable = false
    session.proc = oldProc
    session.wireProc(oldProc)
    oldProc.kill = async () => {
      oldProc.killCalls++
      oldProc.conversationResumable = true
      oldProc.emit('conversation_materialized', {
        session_id: oldProc.sessionId,
        source: 'turn/started notification',
      })
      oldProc.alive = false
      oldProc.emit('exit', { code: 0, signal: null, expected: true })
    }
    let resumedRef: any = null
    session.spawnAgent = (ref: any) => {
      resumedRef = ref
      const replacement = new FakeAgentProc('codex', ref?.sessionId ?? null)
      replacement.launchKind = 'resume'
      replacement.conversationResumable = true
      return replacement
    }

    const ok = await session.restart(true, { announce: false })

    expect(ok).toBe(true)
    expect(resumedRef).toEqual({
      provider: 'codex', sessionId: 'materialized-thread', cwd: session.workDir,
    })
    expect(session.lastSessionId).toBe('materialized-thread')
    expect(resumeRefs.get(`${session.sessionName}:codex`)?.sessionId).toBe('materialized-thread')
    await session.stop('测试收尾', { announce: false })
  })

  test('restart waits an in-flight Codex materialization verification before killing its owner', async () => {
    const session = new Session('restart-materialize-barrier', 'chat_id') as any
    session.selectedProvider = 'codex'
    const oldProc = new FakeAgentProc('codex', 'verified-thread')
    oldProc.launchKind = 'fresh'
    oldProc.conversationResumable = false
    let releaseVerification: () => void = () => {}
    oldProc.materializationBarrier = new Promise<void>(resolve => { releaseVerification = resolve })
    session.proc = oldProc
    session.wireProc(oldProc)
    let resumedRef: any = null
    session.spawnAgent = (ref: any) => {
      resumedRef = ref
      const replacement = new FakeAgentProc('codex', ref?.sessionId ?? null)
      replacement.launchKind = 'resume'
      return replacement
    }

    const restarting = session.restart(true, { announce: false })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(oldProc.killCalls).toBe(0)
    session.pendingMidTurnMsgs = [{
      text: 'must not drain', wireText: 'must not drain', userOpenId: '', msgId: '',
    }]
    oldProc.emit('result', { is_error: false, checkpoint: null })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(oldProc.sentTexts).toEqual([])
    expect(session.pendingMidTurnMsgs).toHaveLength(1)

    oldProc.conversationResumable = true
    releaseVerification()
    expect(await restarting).toBe(true)
    expect(oldProc.killCalls).toBe(1)
    expect(resumedRef?.sessionId).toBe('verified-thread')
    await session.stop('测试收尾', { announce: false })
  })

  test('restart preserves an idle fresh Codex process when its only resume point cannot be verified', async () => {
    const session = new Session('restart-materialize-fails-safe', 'chat_id') as any
    session.selectedProvider = 'codex'
    session.status = 'idle'
    const proc = new FakeAgentProc('codex', 'fresh-thread')
    proc.launchKind = 'fresh'
    proc.conversationResumable = false
    proc.materializationBarrier = Promise.reject(new Error('thread/read materialization timeout'))
    session.proc = proc
    session.wireProc(proc)
    session.agentCapability = 'retained-process-capability'
    let spawnCalls = 0
    session.spawnAgent = () => { spawnCalls++; return new FakeAgentProc('codex') }
    const statuses: string[] = []

    const ok = await session.restart(true, {
      announce: false,
      onStatus: (status: string) => statuses.push(status),
    })

    expect(ok).toBe(false)
    expect(proc.killCalls).toBe(0)
    expect(spawnCalls).toBe(0)
    expect(session.proc).toBe(proc)
    expect(session.stoppingProc).toBeNull()
    expect(session.status).toBe('idle')
    expect(session.acceptsAgentCapability('retained-process-capability')).toBe(true)
    expect(statuses.join('\n')).toContain('已保留当前进程')
    proc.materializationBarrier = null
    await session.stop('测试收尾', { announce: false })
  })

  test('stop persists a verified Codex materialization that lands during SIGTERM', async () => {
    const session = new Session('stop-materialize-race', 'chat_id') as any
    session.selectedProvider = 'codex'
    const proc = new FakeAgentProc('codex', 'materialized-thread')
    proc.launchKind = 'fresh'
    proc.conversationResumable = false
    session.proc = proc
    session.wireProc(proc)
    proc.kill = async () => {
      proc.killCalls++
      proc.conversationResumable = true
      proc.emit('conversation_materialized', {
        session_id: proc.sessionId,
        source: 'turn/started notification',
      })
      proc.alive = false
      proc.emit('exit', { code: 0, signal: null, expected: true })
    }

    await session.stop('测试停止', { announce: false })

    expect(session.lastSessionId).toBe('materialized-thread')
    expect(resumeRefs.get(`${session.sessionName}:codex`)?.sessionId).toBe('materialized-thread')
  })

  test('stop fails transparently when the final materialized Codex resume point cannot fsync', async () => {
    const session = new Session('stop-materialize-fsync-fails', 'chat_id') as any
    session.selectedProvider = 'codex'
    const proc = new FakeAgentProc('codex', 'materialized-thread')
    proc.launchKind = 'fresh'
    proc.conversationResumable = false
    session.proc = proc
    session.wireProc(proc)
    proc.kill = async () => {
      proc.killCalls++
      proc.conversationResumable = true
      proc.alive = false
      proc.emit('exit', { code: 0, signal: null, expected: true })
    }
    setResumeWriteError(new Error('final resume-map fsync failed'))

    try {
      await expect(session.stop('测试停止', { announce: false })).rejects.toThrow(
        'final resume-map fsync failed',
      )
      expect(session.status).toBe('stopped')
      expect(session.proc).toBeNull()
      expect(resumeRefs.has(`${session.sessionName}:codex`)).toBe(false)
      expect(sentRawTexts.some(text => text.includes('当前进程可继续'))).toBe(false)
    } finally {
      setResumeWriteError(null)
    }
  })

  test('a blocked Codex process that materializes before its late exit still commits resume and checkpoint', async () => {
    const session = new Session('blocked-late-materialize', 'chat_id') as any
    session.selectedProvider = 'codex'
    const proc = new FakeAgentProc('codex', 'fresh-thread')
    proc.launchKind = 'fresh'
    proc.conversationResumable = false
    session.proc = proc
    session.wireProc(proc)
    const checkpoint = {
      provider: 'codex' as const,
      kind: 'turn' as const,
      id: 'turn-fast',
      source: { provider: 'codex' as const, sessionId: 'fresh-thread', cwd: session.workDir },
    }
    proc.emit('result', { is_error: false, checkpoint })
    proc.kill = async () => {
      proc.killCalls++
      throw new Error('kill timeout')
    }

    await expect(session.stop('测试停止', { announce: false })).rejects.toThrow('kill timeout')
    expect(session.blockedProc).toBe(proc)
    proc.conversationResumable = true
    proc.alive = false
    proc.emit('exit', { code: null, signal: 'SIGKILL', expected: true })

    expect(session.proc).toBeNull()
    expect(resumeRefs.get(`${session.sessionName}:codex`)?.sessionId).toBe('fresh-thread')
    expect(turnAnchorsBySession.get(session.sessionName)?.[0]?.checkpoint).toEqual(checkpoint)
  })

  test('ignores late events from a replaced process generation', async () => {
    const session = new Session('stale-events', 'chat_id') as any
    const oldProc = new FakeAgentProc('claude', 'old-session')
    const currentProc = new FakeAgentProc('claude', 'current-session')
    session.attachProc(oldProc)
    session.attachProc(currentProc)
    session.initCount = 0

    oldProc.emit('init', { session_id: 'old-session' })
    oldProc.emit('assistant_text', { text: 'stale output', parentToolUseId: null })
    oldProc.emit('exit', { code: 0, signal: 'SIGTERM', expected: false })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(session.proc).toBe(currentProc)
    expect(session.initCount).toBe(0)
    expect(session.orphanAssistantCurrent).toBe('')
    expect(sentTexts.some(text => text.includes('异常退出'))).toBe(false)

    await session.stop('测试收尾', { announce: false })
  })

  test('an obsolete main-card open cannot replace a newer process turn or clear its opening owner', async () => {
    const session = new Session('stale-main-open', 'chat_id') as any
    const oldProc = new FakeAgentProc('claude', 'old-session')
    const newProc = new FakeAgentProc('claude', 'new-session')
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = null

    let releaseOldConvert: () => void = () => {}
    const oldConvertGate = new Promise<void>(resolve => { releaseOldConvert = resolve })
    let releaseNewConvert: () => void = () => {}
    const newConvertGate = new Promise<void>(resolve => { releaseNewConvert = resolve })
    let convertCount = 0
    const baseFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/cards/id_convert')) {
        const n = ++convertCount
        if (n === 1) await oldConvertGate
        if (n === 2) await newConvertGate
        return new Response(JSON.stringify({ code: 0, data: { card_id: n === 1 ? 'card_old_open' : 'card_new_open' } }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return baseFetch(input, init)
    }) as typeof fetch

    try {
      session.attachProc(oldProc)
      session.pendingUserMessageCount = 1
      session.pendingTurnInputs = ['old input']
      oldProc.emit('init', { session_id: 'old-session' })
      await waitUntil(() => convertCount === 1)

      session.attachProc(newProc)
      session.pendingUserMessageCount = 1
      session.pendingTurnInputs = ['new input']
      newProc.emit('init', { session_id: 'new-session' })
      await waitUntil(() => convertCount === 2)

      releaseOldConvert()
      await waitUntil(() => calls.some(call =>
        call.method === 'PATCH' && call.path === '/cards/card_old_open/settings'
      ))
      expect(session.currentTurn).toBeNull()
      expect(session.openingTurn).toBe(true)

      releaseNewConvert()
      await waitUntil(() => session.currentTurn?.cardId === 'card_new_open' && !session.openingTurn)
      expect(session.currentTurn.cardId).toBe('card_new_open')
      expect(session.proc).toBe(newProc)
    } finally {
      releaseOldConvert()
      releaseNewConvert()
      if (session.currentTurn) await session.closeTurnCard('测试收尾')
      globalThis.fetch = baseFetch
    }
  })

  test('cold reset failure never leaves a main-card opening owner behind', async () => {
    const session = new Session('cold-reset-failure', 'chat_id') as any
    session.resetFreshConversationState = () => { throw new Error('reset failed') }

    await expect(session.startColdUserTurn('hello', 'hello', 'ou_user')).rejects.toThrow('reset failed')

    expect(session.openingTurn).toBe(false)
    expect(session.openingTurnOwner).toBeNull()
    expect(sentCards).toHaveLength(0)
  })

  test('a throwing cold start stops the boot footer timer', async () => {
    const session = new Session('cold-start-throw', 'chat_id') as any
    session.selectedProvider = 'claude'
    const realTimer = session.startFooterTimer.bind(session)
    const timers: Array<{ stopped: boolean }> = []
    session.startFooterTimer = (...args: any[]) => {
      const timer = realTimer(...args)
      const tracked = { stopped: false }
      timers.push(tracked)
      return { ...timer, stop() { tracked.stopped = true; timer.stop() } }
    }
    session.startUnlocked = async () => { throw new Error('spawn exploded') }
    try {
      await expect(session.startColdUserTurn('hello', 'hello', 'ou_user')).rejects.toThrow('spawn exploded')
      expect(timers.length).toBeGreaterThan(0)
      expect(timers.every(timer => timer.stopped)).toBe(true)
    } finally {
      session.stopFooterStatus(session.currentTurn)
      if (session.currentTurn) await cardkit.dispose(session.currentTurn.cardId)
    }
  })

  test('a throwing resume restart closes its internal status card and stops its timer', async () => {
    const session = new Session('restart-throw', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.lastSessionRef = { provider: 'claude', sessionId: 'resume-me', cwd: session.workDir }
    session.lastSessionId = 'resume-me'
    let timerStopped = false
    const handle = { cardId: 'restart-card', title: 'restart',
      timer: { setStatus() {}, stop() { timerStopped = true }, elapsedSec: () => 0 } }
    const closed: string[] = []
    session.openStatusCard = async () => handle
    session.closeStatusCard = async (card: any, status: string) => { card.timer.stop(); closed.push(status) }
    session.spawnAgent = () => new FakeAgentProc('claude', null)
    session.attachProc = () => { throw new Error('attach exploded') }
    await expect(session.restartUnlocked(true, {})).rejects.toThrow('attach exploded')
    expect(timerStopped).toBe(true)
    expect(closed).toEqual(['❌ 重启失败: attach exploded'])
  })

  test.each([
    ['restart', '❌ 重启失败: restart exploded'],
    ['clear', '❌ 清空失败: restart exploded'],
  ] as const)('a throwing %s ends the command status card instead of leaving it running', async (command, expected) => {
    const session = new Session(`command-${command}-throw`, 'chat_id') as any
    session.selectedProvider = 'claude'
    session.proc = new FakeAgentProc('claude', 'session-1')
    session.status = 'idle'
    const closed: string[] = []
    let card: object | null = { cardId: 'command-card' }
    session.openStatusCard = async () => card
    session.setStatusCard = () => {}
    session.closeStatusCard = async (_card: unknown, status: string) => { closed.push(status) }
    session.restart = async () => { throw new Error('restart exploded') }
    expect(await session.runCommand(command)).toBe(true)
    expect(closed).toEqual([expected])
    // Without a card nothing else would tell the user: the inbound error notice has to.
    card = null
    await expect(session.runCommand(command)).rejects.toThrow('restart exploded')
  })

  test('a card failure after backend init warns about prior submission instead of asking for a blind resend', async () => {
    const session = new Session('started-before-open', 'chat_id') as any
    const owner = session.beginTurnOpen(null, 0, true)
    const send = spyOn(feishu, 'sendCard').mockResolvedValue(null)
    try {
      expect(await session.openTurnCard(owner, '', 'user_message')).toBeNull()
      expect(sentRawTexts.join('\n')).toContain('已开始处理')
      expect(sentRawTexts.join('\n')).not.toContain('尚未送给')
      expect(sentRawTexts.join('\n')).not.toContain('请稍后重发')
    } finally {
      send.mockRestore()
      session.releaseTurnOpen(owner)
    }
  })

  test('opens a mid-turn card before feeding the buffered batch and drops input on card init failure', async () => {
    const session = new Session('midturn-card-first', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'session-1')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.pendingMidTurnMsgs = [{
      text: 'queued input', wireText: 'queued input', userOpenId: 'ou_user', msgId: 'om_queued',
    }]
    session.pendingReactionIds = new Map([['om_queued', 'reaction_waiting']])

    const baseFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/cards/id_convert')) {
        return new Response(JSON.stringify({ code: 99, msg: 'convert failed' }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return baseFetch(input, init)
    }) as typeof fetch

    try {
      await session.drainMidTurnAndOpen()

      expect(proc.sentTexts).toEqual([])
      expect(session.currentTurn).toBeNull()
      expect(session.status).toBe('idle')
      expect(sentRawTexts.join('\n')).toContain('尚未送给 Claude')
      expect(deletedReactions).toContainEqual(['om_queued', 'reaction_waiting'])
    } finally {
      globalThis.fetch = baseFetch
    }
  })

  test('unexpected exit terminalizes the main card, settles tasks, and alerts even for code=0 SIGTERM', async () => {
    const session = new Session('unexpected-exit', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'session-1')
    const turn = turnState('card_unexpected_exit')
    turn.userOpenId = ''
    session.currentTurn = turn
    session.backgroundTasks = [{
      id: 'bg-1', type: 'shell', description: 'still running', status: 'running',
      startedAt: Date.now(), steps: [],
    }]
    cardkit.recordCardCreated(turn.cardId, 1)
    session.attachProc(proc)

    proc.emit('exit', { code: 0, signal: 'SIGTERM', expected: false })
    await session.lifecycleTail

    expect(session.proc).toBeNull()
    expect(session.currentTurn).toBeNull()
    expect(session.backgroundTasks).toEqual([])
    expect(session.status).toBe('stopped')
    expect(sentTexts.some(text =>
      text.includes('异常退出') && text.includes('code=0') && text.includes('SIGTERM')
    )).toBe(true)
    const footerWrites = calls.filter(call =>
      call.method === 'PUT' && call.path === `/cards/${turn.cardId}/elements/footer`
    )
    expect(footerWrites.some(call => JSON.parse(call.body.element).content.includes('异常退出'))).toBe(true)
    expect(calls.some(call =>
      call.method === 'PATCH' && call.path === `/cards/${turn.cardId}/settings`
    )).toBe(true)
  })

  describe('the message after an unexpected exit', () => {
    /** An idle session whose process holds a saved conversation; every spawn records what it was asked to open. */
    function idleConversation(provider: 'codex' | 'claude' | 'dsh' | 'agy', sessionId = `${provider}-talk`) {
      const session = new Session(`crash-${provider}`, 'chat_id') as any
      const proc = new FakeAgentProc(provider, sessionId) as any
      session.selectedProvider = provider
      session.selectedTokenSourceId = null
      Object.defineProperty(session, 'workDir', { value: process.cwd() })
      session.proc = proc
      session.wireProc(proc)
      proc.emit('init', { session_id: sessionId })
      session.status = 'idle'
      session.turnCounter = 3
      turnAnchorsBySession.set(session.sessionName, [{ turn: 3, preview: '上一条' } as any])
      const launches: any[] = [], started: any[] = []
      session.spawnAgent = () => {
        launches.push(session.pendingConversationLaunch)
        const next = new FakeAgentProc(provider, sessionId) as any
        started.push(next)
        return next
      }
      const crash = async (from = session.proc) => {
        from.alive = false
        from.emit('exit', { code: 1, signal: null, expected: false })
        await session.lifecycleTail
      }
      const saved = { kind: 'resume', source: { provider, sessionId, cwd: process.cwd() } }
      return { session, proc, launches, started, crash, saved }
    }
    const lastText = () => sentTexts.at(-1) ?? ''

    for (const provider of ['codex', 'claude', 'dsh', 'agy'] as const) {
      test(`${provider}: continues the same conversation`, async () => {
        const { session, launches, started, crash, saved } = idleConversation(provider)
        await crash()
        expect(lastText()).toContain('直接发消息会接着原来的对话继续，要重新开始请发 hi。')
        await session.onUserMessage('继续', [], 'ou_user', 'om_next')
        expect(launches).toEqual([saved])
        expect(started[0].sentTexts).toEqual(['继续'])
        // Turn numbers and the bk/fk history belong to the conversation that goes on.
        expect(session.turnCounter).toBe(4)
        expect(turnAnchorsBySession.get(session.sessionName)).toHaveLength(1)
        // The replacement process does not replay token totals.
        expect(session.usageTotalsSeedUnknown).toBe(true)
        // One crash continues once: after an explicit kill a message opens a new conversation as before.
        await session.stop('已终止', { announce: false })
        await session.onUserMessage('新话题', [], 'ou_user', 'om_after_kill')
        expect(launches).toEqual([saved, null])
      })
    }

    test('hi, kill or another source chosen after the crash open a new conversation', async () => {
      for (const leave of [
        (session: any) => session.start({ announce: false }),
        (session: any) => session.stop('已终止', { announce: false }),
        (session: any) => session.applyModelSelection('claude', 'other-model', null, 'other-source'),
      ]) {
        const { session, launches, crash } = idleConversation('claude')
        await crash()
        await leave(session)
        if (session.proc) { await session.stop('已终止', { announce: false }) }
        launches.length = 0
        await session.onUserMessage('新话题', [], 'ou_user', 'om_next')
        expect(launches).toEqual([null])
      }
    })

    test('a process that never received a message does not bring back the conversation before it', async () => {
      const { session, launches, crash } = idleConversation('claude')
      await session.stop('已终止', { announce: false })
      await session.start({ announce: false })
      session.proc.sessionId = null
      expect(session.lastSessionId).toBe('claude-talk')
      await crash()
      expect(lastText()).toEndWith('发消息会开始新对话。')
      launches.length = 0
      await session.onUserMessage('新话题', [], 'ou_user', 'om_next')
      expect(launches).toEqual([null])
    })

    test('a failed continuation says so and is tried again, never replaced by a new conversation', async () => {
      const { session, launches, crash, saved } = idleConversation('dsh')
      await crash()
      const spawn = session.spawnAgent
      session.spawnAgent = () => {
        const next = spawn()
        next.initialization = Promise.reject(new Error('会话文件读不出来'))
        next.initialization.catch(() => {})
        return next
      }
      await session.onUserMessage('继续', [], 'ou_user', 'om_first')
      const footers = calls.filter(call => call.path.endsWith('/elements/footer')).map(call => JSON.stringify(call.body))
      expect(footers.at(-1)).toContain('会话文件读不出来')
      expect(footers.at(-1)).toContain('原来的对话没有接上：重发会再试一次，要重新开始请发 hi')
      session.spawnAgent = spawn
      await session.onUserMessage('继续', [], 'ou_user', 'om_again')
      expect(launches).toEqual([saved, saved])
      expect(session.proc.sentTexts).toEqual(['继续'])
    })

    test('counts the messages that were still waiting for the Agent', async () => {
      const { session, crash } = idleConversation('codex')
      const turn = turnState('card_crash_queue')
      session.currentTurn = turn
      cardkit.recordCardCreated(turn.cardId, 1)
      session.pendingMidTurnMsgs = [
        { text: '第二条', wireText: '第二条', userOpenId: 'ou_user', msgId: '' },
        { text: '第三条', wireText: '第三条', userOpenId: 'ou_user', msgId: '' },
      ]
      await crash()
      expect(lastText()).toContain('有 2 条消息还没送给 Agent，请重发。')
    })
  })

  test('a three-hour turn uses hours in both the final footer and chat-list preview', async () => {
    const session = new Session('long-turn-duration', 'chat_id') as any
    const turn = turnState('card_long_turn_duration')
    turn.startedAt = Date.now() - 10_800_000
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    try {
      await session.closeTurnCard(undefined, { hasFreshResult: false })
      const footer = calls.find(call =>
        call.method === 'PUT' && call.path === `/cards/${turn.cardId}/elements/footer`
      )
      expect(JSON.parse(footer?.body.element ?? '{}').content).toContain('✅ ⏱ 3h')
      const settings = calls.find(call =>
        call.method === 'PATCH' && call.path === `/cards/${turn.cardId}/settings`
      )
      expect(JSON.parse(settings?.body.settings ?? '{}').config.summary.content).toBe('✅ · ⏱ 3h')
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
      session.dispose()
    }
  })

  test('a stop after the group is gone only cleans up locally: no card ending or notice is attempted or waited for', async () => {
    const session = new Session('gone-chat-stop', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'thread-gone')
    session.proc = proc
    session.status = 'working'
    const turn = turnState('card_gone_chat')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const { releases, receipts } = holdDriveUploads(session)
    const upload = session.createFileDeliveryForTurn()
    turn.driveDeliveries = [upload]
    session.fileDeliveries.add(upload)
    upload.add('/tmp/video.mp4')
    await waitUntil(() => releases.length === 1)
    // A dissolved group: anything that waited on Feishu output here would never finish.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: String(init?.method ?? 'GET'), path: new URL(String(input)).pathname, body: null })
      return await new Promise<Response>(() => {})
    }) as typeof fetch
    try {
      const outcome = await Promise.race([
        session.stop('群已解散', { announce: true, chatGone: true }).then(() => 'stopped'),
        new Promise(resolve => setTimeout(() => resolve('waiting on Feishu'), 2_000)),
      ])
      expect(outcome).toBe('stopped')
      expect(calls).toEqual([])
      expect(sentTexts).toEqual([])
      expect(sentRawTexts).toEqual([])
      expect(session.currentTurn).toBeNull()
      expect(session.status).toBe('stopped')
      expect(proc.killCalls).toBe(1)
      expect(session.proc).toBeNull()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(cardkit.isDisposed(turn.cardId)).toBe(true)
      expect(upload.snapshot.files[0].status).toBe('failed')
      expect(receipts).toEqual([])
      expect(session.fileDeliveries.size).toBe(0)
    } finally { session.dispose() }
  })

  test('size rejections use short terminal writes, close streaming and preserve the full status in chat', async () => {
    const session = new Session('terminal-short', 'chat_id') as any
    const turn = turnState('card_terminal_short')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    const writes: Record<string, any[]> = { PUT: [], PATCH: [] }
    const baseFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? ''
      if (!String(input).includes(`/cards/${turn.cardId}/`) || !writes[method]) return baseFetch(input, init)
      const body = JSON.parse(String(init?.body))
      writes[method]!.push(JSON.parse(body.element ?? body.settings))
      return Response.json(writes[method]!.length === 1 ? { code: 200860, msg: 'card too large' } : { code: 0, data: {} })
    }) as typeof fetch
    try {
      await session.closeTurnCard('🛑 用户已取消任务')
      expect(writes.PUT).toHaveLength(2)
      expect(writes.PATCH).toHaveLength(2)
      expect(writes.PUT![1].content).toBe('结果见消息')
      expect(writes.PATCH![1].config.streaming_mode).toBe(false)
      expect(cardkit.isDisposed(turn.cardId)).toBe(true)
      expect(sentRawTexts).toHaveLength(1)
      expect(sentRawTexts[0]).toContain('🛑 用户已取消任务')
      expect(sentRawTexts[0]).toContain('gpt-5.6-sol/xhigh')
    } finally { globalThis.fetch = baseFetch }
  })

  test('keeps CardKit state and sends fallback when the terminal footer transaction misses', async () => {
    const session = new Session('terminal-miss', 'chat_id') as any
    const turn = turnState('card_terminal_miss')
    turn.userOpenId = ''
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)

    const baseFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      if (method === 'PUT' && path === `/cards/${turn.cardId}/elements/footer`) {
        calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null })
        return new Response(JSON.stringify({ code: 300121, msg: 'footer rejected' }), {
          headers: { 'Content-Type': 'application/json', 'x-tt-logid': 'terminal-footer-id' },
        })
      }
      return baseFetch(input, init)
    }) as typeof fetch
    const retained = spyOn(cardkit, 'disposeLater')

    try {
      await session.closeTurnCard()

      expect(sentRawTexts.join('\n')).toContain('终态写入失败')
      expect(sentRawTexts.join('\n')).toContain('footer=MISS')
      expect(sentRawTexts.join('\n')).toContain('message=footer rejected')
      expect(sentRawTexts.join('\n')).toContain('log_id=terminal-footer-id')
      // A disposed card returns false immediately. A successful repair PATCH
      // proves closeTurnCard deliberately retained the state after the miss.
      expect(await cardkit.patchSettingsChecked(turn.cardId, { config: { streaming_mode: false } })).toBe(true)
      // 保留有期限：到期回收，不让这一轮与 Session 永久驻留内存。
      expect(retained).toHaveBeenCalledWith(turn.cardId)
    } finally {
      retained.mockRestore()
      globalThis.fetch = baseFetch
      await cardkit.dispose(turn.cardId)
    }
  })

  test('an old close snapshots usage and reactions without clearing the next turn', async () => {
    const session = new Session('close-snapshot', 'chat_id') as any
    const oldProc = new FakeAgentProc('codex', 'old-session')
    oldProc.lastUsage = { input_tokens: 100, output_tokens: 11, total_tokens: 111 }
    ;(oldProc as any).lastContextWindow = 1000
    session.proc = oldProc
    session.selectedProvider = 'codex'
    session.selectedTokenSourceId = null
    const oldTurn = turnState('card_close_snapshot_old')
    oldTurn.userOpenId = ''
    session.currentTurn = oldTurn
    session.lastTurnUsage = { input_tokens: 100, output_tokens: 11, total_tokens: 111 }
    session.lastTurnDelta = { tokens: 111, costUsd: 1.234, durationMs: 1000 }
    session.currentBatchReactionIds = new Map([['om_old_batch', 'rid_old_batch']])
    session.pendingReactionIds = new Map([['om_old_pending', 'rid_old_pending']])
    cardkit.recordCardCreated(oldTurn.cardId, 1)

    let signalFlushStarted: () => void = () => {}
    const flushStarted = new Promise<void>(resolve => { signalFlushStarted = resolve })
    let releaseFlush: () => void = () => {}
    const flushGate = new Promise<void>(resolve => { releaseFlush = resolve })
    const realFlush = cardkit.flush
    const flushSpy = spyOn(cardkit, 'flush').mockImplementation(async (cardId: string) => {
      if (cardId === oldTurn.cardId) {
        signalFlushStarted()
        await flushGate
      }
      await realFlush(cardId)
    })

    try {
      const closing = session.closeTurnCard(undefined, { hasFreshResult: true })
      await flushStarted

      const newProc = new FakeAgentProc('codex', 'new-session')
      newProc.lastUsage = { input_tokens: 9000, output_tokens: 999, total_tokens: 9999 }
      session.attachProc(newProc)
      const newTurn = turnState('card_close_snapshot_new')
      session.currentTurn = newTurn
      session.lastTurnUsage = { input_tokens: 9000, output_tokens: 999, total_tokens: 9999 }
      session.lastTurnDelta = { tokens: 9999, costUsd: 9.999, durationMs: 9000 }
      session.currentBatchReactionIds = new Map([['om_new_batch', 'rid_new_batch']])
      session.pendingReactionIds = new Map([['om_new_pending', 'rid_new_pending']])

      releaseFlush()
      await closing

      expect(session.currentTurn).toBe(newTurn)
      expect([...session.currentBatchReactionIds.entries()]).toEqual([['om_new_batch', 'rid_new_batch']])
      expect([...session.pendingReactionIds.entries()]).toEqual([['om_new_pending', 'rid_new_pending']])
      expect(deletedReactions).toContainEqual(['om_old_batch', 'rid_old_batch'])
      expect(deletedReactions).toContainEqual(['om_old_pending', 'rid_old_pending'])
      expect(deletedReactions).not.toContainEqual(['om_new_batch', 'rid_new_batch'])

      const footer = calls.find(call =>
        call.method === 'PUT' && call.path === `/cards/${oldTurn.cardId}/elements/footer`
      )
      const footerContent = JSON.parse(footer?.body.element ?? '{}').content as string
      expect(footerContent).toContain('$1.234')
      expect(footerContent).not.toContain('$9.999')
      const settingsCall = calls.find(call =>
        call.method === 'PATCH' && call.path === `/cards/${oldTurn.cardId}/settings`
      )
      const settings = JSON.parse(settingsCall?.body.settings ?? '{}')
      expect(settings.config.summary.content).toContain('📶 11')
      expect(settings.config.summary.content).not.toContain('999')
    } finally {
      releaseFlush()
      flushSpy.mockRestore()
      if (session.currentTurn) session.stopFooterStatus(session.currentTurn)
      session.currentTurn = null
      await cardkit.dispose(oldTurn.cardId)
    }
  })

  test('restart waits for a close that already removed currentTurn before spawning', async () => {
    const session = new Session('restart-close-owner', 'chat_id') as any
    const oldProc = new FakeAgentProc('claude', 'old-session')
    const oldTurn = turnState('card_restart_close_owner')
    oldTurn.provider = 'claude'
    oldTurn.userOpenId = ''
    session.proc = oldProc
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = null
    session.currentTurn = oldTurn
    cardkit.recordCardCreated(oldTurn.cardId, 1)

    let signalFlushStarted: () => void = () => {}
    const flushStarted = new Promise<void>(resolve => { signalFlushStarted = resolve })
    let releaseFlush: () => void = () => {}
    const flushGate = new Promise<void>(resolve => { releaseFlush = resolve })
    const realFlush = cardkit.flush
    const flushSpy = spyOn(cardkit, 'flush').mockImplementation(async (cardId: string) => {
      if (cardId === oldTurn.cardId) {
        signalFlushStarted()
        await flushGate
      }
      await realFlush(cardId)
    })
    const spawned: FakeAgentProc[] = []
    session.spawnAgent = () => {
      const proc = new FakeAgentProc('claude', `new-session-${spawned.length + 1}`)
      spawned.push(proc)
      return proc
    }
    session.waitForProcEarlyFailure = async () => ({ state: 'ready' })

    try {
      const oldClose = session.closeTurnCard('旧轮收尾')
      await flushStarted
      expect(session.currentTurn).toBeNull()

      const restarting = session.restart(false, { announce: false })
      await waitUntil(() => oldProc.killCalls === 1)
      expect(spawned).toHaveLength(0)

      releaseFlush()
      await oldClose
      expect(await restarting).toBe(true)
      expect(spawned).toHaveLength(1)
      expect(session.proc).toBe(spawned[0])
    } finally {
      releaseFlush()
      flushSpy.mockRestore()
      if (session.proc?.isAlive()) await session.stop('测试收尾', { announce: false })
      await cardkit.dispose(oldTurn.cardId)
    }
  })

  test('Claude pending precommit failure leaves the old binding untouched and never starts replacement', async () => {
    const session = new Session('rollback-anchor-commit', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = null
    session.lastSessionId = 'old-session'
    session.lastSessionRef = { provider: 'claude', sessionId: 'old-session', cwd: session.workDir }
    const oldAnchor = {
      checkpoint: {
        provider: 'claude', kind: 'assistant-message', id: 'assistant-old',
        source: { provider: 'claude', sessionId: 'old-session', cwd: session.workDir },
      },
      preview: 'old input', ts: 1, writes: [],
    } as any
    const nextAnchor = {
      checkpoint: {
        provider: 'claude', kind: 'assistant-message', id: 'assistant-next',
        source: { provider: 'claude', sessionId: 'source-session', cwd: session.workDir },
      },
      preview: 'next input', ts: 2, writes: [],
    } as any
    turnAnchorsBySession.set(session.sessionName, [oldAnchor])
    branchBaseBySession.set(session.sessionName, { kind: 'fresh' })

    const replacement = new FakeAgentProc('claude', 'replacement-session')
    session.restartUnlocked = async () => {
      session.proc = replacement
      session.lastSessionId = 'replacement-session'
      session.lastSessionRef = { provider: 'claude', sessionId: 'replacement-session', cwd: session.workDir }
      session.status = 'idle'
      return true
    }
    const realReplace = feishu.replaceTurnAnchors
    let replaceCalls = 0
    const replaceSpy = spyOn(feishu, 'replaceTurnAnchors').mockImplementation((sessionName, anchors, base) => {
      replaceCalls++
      if (replaceCalls === 1) throw new Error('turn-map fsync failed')
      return realReplace(sessionName, anchors, base)
    })

    try {
      await expect(session.rollbackTo(
        {
          kind: 'fork',
          source: { provider: 'claude', sessionId: 'source-session', cwd: session.workDir },
          through: nextAnchor.checkpoint,
        },
        { anchors: [nextAnchor], base: { kind: 'fresh' } },
        { announce: false },
      )).rejects.toThrow('turn-map fsync failed')

      expect(replacement.killCalls).toBe(0)
      expect(session.proc).toBeNull()
      expect(session.status).toBe('stopped')
      expect(session.lastSessionId).toBe('old-session')
      expect(turnAnchorsBySession.get(session.sessionName)).toEqual([oldAnchor])
      expect(branchBaseBySession.get(session.sessionName)).toEqual({ kind: 'fresh' })
      expect(boundResumes).not.toContainEqual([session.sessionName, 'old-session', 'claude'])
      expect(replaceCalls).toBe(1)
    } finally {
      replaceSpy.mockRestore()
    }
  })

  test('Codex rollback stops replacement and restores state when post-start branch commit fails', async () => {
    const session = new Session('codex-rollback-anchor-commit', 'chat_id') as any
    session.selectedProvider = 'codex'
    session.selectedTokenSourceId = null
    session.lastSessionId = 'old-thread'
    session.lastSessionRef = { provider: 'codex', sessionId: 'old-thread', cwd: session.workDir }
    const oldAnchor = {
      checkpoint: {
        provider: 'codex', kind: 'turn', id: 'turn-old',
        source: { provider: 'codex', sessionId: 'old-thread', cwd: session.workDir },
      },
      preview: 'old input', ts: 1, writes: [],
    } as any
    const nextAnchor = {
      checkpoint: {
        provider: 'codex', kind: 'turn', id: 'turn-next',
        source: { provider: 'codex', sessionId: 'source-thread', cwd: session.workDir },
      },
      preview: 'next input', ts: 2, writes: [],
    } as any
    turnAnchorsBySession.set(session.sessionName, [oldAnchor])
    branchBaseBySession.set(session.sessionName, { kind: 'fresh' })

    const replacement = new FakeAgentProc('codex', 'replacement-thread')
    session.restartUnlocked = async () => {
      session.proc = replacement
      session.lastSessionId = 'replacement-thread'
      session.lastSessionRef = { provider: 'codex', sessionId: 'replacement-thread', cwd: session.workDir }
      session.status = 'idle'
      return true
    }
    const realReplace = feishu.replaceTurnAnchors
    let replaceCalls = 0
    const replaceSpy = spyOn(feishu, 'replaceTurnAnchors').mockImplementation((sessionName, anchors, base, pending) => {
      replaceCalls++
      if (replaceCalls === 1) throw new Error('turn-map fsync failed')
      return realReplace(sessionName, anchors, base, pending)
    })

    try {
      await expect(session.rollbackTo(
        {
          kind: 'fork',
          source: { provider: 'codex', sessionId: 'source-thread', cwd: session.workDir },
          through: nextAnchor.checkpoint,
        },
        { anchors: [nextAnchor], base: { kind: 'fresh' } },
        { announce: false },
      )).rejects.toThrow('turn-map fsync failed')

      expect(replacement.killCalls).toBe(1)
      expect(session.proc).toBeNull()
      expect(session.status).toBe('stopped')
      expect(session.lastSessionId).toBe('old-thread')
      expect(turnAnchorsBySession.get(session.sessionName)).toEqual([oldAnchor])
      expect(branchBaseBySession.get(session.sessionName)).toEqual({ kind: 'fresh' })
      expect(boundResumes).toContainEqual([session.sessionName, 'old-thread', 'codex'])
      expect(replaceCalls).toBe(2)
    } finally {
      replaceSpy.mockRestore()
    }
  })

  test('rollback never resurrects a previous Codex binding that app-server confirmed has no rollout', async () => {
    const session = new Session('codex-rollback-ghost', 'chat_id') as any
    const ghostId = '0198d6fa-1234-7000-8000-000000000077'
    const ghostRef = { provider: 'codex' as const, sessionId: ghostId, cwd: session.workDir }
    session.selectedProvider = 'codex'
    session.selectedTokenSourceId = null
    session.lastSessionId = ghostId
    session.lastSessionRef = ghostRef
    resumeRefs.set(`${session.sessionName}:codex`, ghostRef)
    const oldAnchor = {
      checkpoint: {
        provider: 'codex', kind: 'turn', id: 'turn-old', source: ghostRef,
      },
      preview: 'old input', ts: 1, writes: [],
    } as any
    turnAnchorsBySession.set(session.sessionName, [oldAnchor])
    branchBaseBySession.set(session.sessionName, { kind: 'fresh' })
    const replacement = new FakeAgentProc('codex', null)
    replacement.launchKind = 'fork'
    replacement.initialization = Promise.reject(new CodexRpcResponseError(
      'thread/fork', 2, -32600, `no rollout found for thread id ${ghostId}`,
    ))
    session.spawnAgent = () => replacement

    const ok = await session.rollbackTo(
      { kind: 'fork', source: ghostRef },
      { anchors: [], base: { kind: 'fork', source: ghostRef } },
      { announce: false },
    )

    expect(ok).toBe(false)
    expect(replacement.killCalls).toBe(1)
    expect(resumeRefs.has(`${session.sessionName}:codex`)).toBe(false)
    expect(session.lastSessionRef).toBeNull()
    expect(session.lastSessionId).toBeNull()
    expect(turnAnchorsBySession.get(session.sessionName)).toEqual([oldAnchor])
    expect(branchBaseBySession.get(session.sessionName)).toEqual({ kind: 'fresh' })
  })

  test('rollback retains the prior binding when confirmed-ghost cleanup itself fails', async () => {
    const session = new Session('codex-rollback-ghost-clear-fails', 'chat_id') as any
    const ghostId = '0198d6fa-1234-7000-8000-000000000078'
    const ghostRef = { provider: 'codex' as const, sessionId: ghostId, cwd: session.workDir }
    session.selectedProvider = 'codex'
    session.selectedTokenSourceId = null
    session.lastSessionId = ghostId
    session.lastSessionRef = ghostRef
    resumeRefs.set(`${session.sessionName}:codex`, ghostRef)
    const replacement = new FakeAgentProc('codex', null)
    replacement.launchKind = 'fork'
    replacement.initialization = Promise.reject(new CodexRpcResponseError(
      'thread/fork', 2, -32600, `no rollout found for thread id ${ghostId}`,
    ))
    session.spawnAgent = () => replacement
    const clearSpy = spyOn(feishu, 'clearSessionResumeChecked').mockImplementation(() => {
      throw new Error('ghost cleanup fsync failed')
    })

    try {
      const ok = await session.rollbackTo(
        { kind: 'fork', source: ghostRef },
        { anchors: [], base: { kind: 'fork', source: ghostRef } },
        { announce: false },
      )

      expect(ok).toBe(false)
      expect(session.lastSessionRef).toEqual(ghostRef)
      expect(session.lastSessionId).toBe(ghostId)
      expect(resumeRefs.get(`${session.sessionName}:codex`)).toEqual(ghostRef)
    } finally {
      clearSpy.mockRestore()
    }
  })

  test('rollback stops an attached replacement when restart throws after it became ready', async () => {
    const session = new Session('rollback-ready-throw', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = null
    session.lastSessionId = 'old-session'
    session.lastSessionRef = { provider: 'claude', sessionId: 'old-session', cwd: session.workDir }
    const oldAnchor = {
      checkpoint: {
        provider: 'claude', kind: 'assistant-message', id: 'assistant-old',
        source: { provider: 'claude', sessionId: 'old-session', cwd: session.workDir },
      },
      preview: 'old input', ts: 1, writes: [],
    } as any
    turnAnchorsBySession.set(session.sessionName, [oldAnchor])
    branchBaseBySession.set(session.sessionName, { kind: 'fresh' })
    const replacement = new FakeAgentProc('claude', 'replacement-session')
    session.restartUnlocked = async () => {
      session.proc = replacement
      session.lastSessionId = 'replacement-session'
      session.lastSessionRef = { provider: 'claude', sessionId: 'replacement-session', cwd: session.workDir }
      session.status = 'idle'
      throw new Error('ready callback failed')
    }

    await expect(session.rollbackTo({
      kind: 'resume',
      source: { provider: 'claude', sessionId: 'source-session', cwd: session.workDir },
    })).rejects.toThrow('ready callback failed')

    expect(replacement.killCalls).toBe(1)
    expect(session.proc).toBeNull()
    expect(session.status).toBe('stopped')
    expect(session.lastSessionId).toBe('old-session')
    expect(turnAnchorsBySession.get(session.sessionName)).toEqual([oldAnchor])
    expect(branchBaseBySession.get(session.sessionName)).toEqual({ kind: 'fresh' })
  })

  test('Claude rs precommits pending fork intent before restart and restores it on failure', async () => {
    const session = new Session('pending-rollback', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.lastSessionId = 'previous-session'
    session.lastSessionRef = {
      provider: 'claude', sessionId: 'previous-session', cwd: session.workDir,
    }
    const launch = {
      kind: 'fork' as const,
      source: { provider: 'claude' as const, sessionId: 'source-session', cwd: session.workDir },
    }
    let sawPrecommit = false
    session.restartUnlocked = async () => {
      sawPrecommit = pendingConversationLaunchBySession.get(session.sessionName)?.launch.source.sessionId === 'source-session'
      return false
    }

    const ok = await session.rollbackTo(launch, {
      anchors: [], base: launch,
    })

    expect(ok).toBe(false)
    expect(sawPrecommit).toBe(true)
    expect(pendingConversationLaunchBySession.has(session.sessionName)).toBe(false)
    expect(session.pendingConversationMaterialization).toBeNull()
  })

  test('Claude startForked persists pending intent before startup grace', async () => {
    const session = new Session('pending-start-forked', 'chat_id') as any
    session.selectedProvider = 'claude'
    session.lastSessionId = null
    const launch = {
      kind: 'fork' as const,
      source: { provider: 'claude' as const, sessionId: 'source-session', cwd: session.workDir },
    }
    let sawPrecommit = false
    session.startUnlocked = async () => {
      sawPrecommit = pendingConversationLaunchBySession.has(session.sessionName)
      return true
    }

    expect(await session.startForked(launch)).toBe(true)
    expect(sawPrecommit).toBe(true)
    expect(pendingConversationLaunchBySession.get(session.sessionName)).toEqual({
      launch,
      previousSessionId: null,
    })
  })

  test('constructor restores pending fork or materialized resume without silent fresh start', () => {
    const pendingName = 'pending-reload'
    const pendingCwd = `/tmp/lodestar-projects/${pendingName}`
    const pending = {
      launch: {
        kind: 'fork' as const,
        source: { provider: 'claude' as const, sessionId: 'source-session', cwd: pendingCwd },
      },
      previousSessionId: 'previous-session',
    }
    modelSelections.set(pendingName, {
      provider: 'claude', model: 'claude-opus-4-6', effort: 'high', tokenSourceId: 'claude-sub',
    })
    resumeRefs.set(`${pendingName}:claude`, {
      provider: 'claude', sessionId: 'previous-session', cwd: pendingCwd,
    })
    pendingConversationLaunchBySession.set(pendingName, pending)
    const beforeInit = new Session(pendingName, 'chat_pending') as any
    expect(beforeInit.pendingMaterializationLaunch()).toEqual(pending.launch)

    const materializedName = 'pending-materialized-reload'
    const materializedCwd = `/tmp/lodestar-projects/${materializedName}`
    const materializedPending = {
      launch: {
        kind: 'fork' as const,
        source: { provider: 'claude' as const, sessionId: 'source-session', cwd: materializedCwd },
      },
      previousSessionId: 'previous-session',
    }
    modelSelections.set(materializedName, {
      provider: 'claude', model: 'claude-opus-4-6', effort: 'high', tokenSourceId: 'claude-sub',
    })
    resumeRefs.set(`${materializedName}:claude`, {
      provider: 'claude', sessionId: 'new-materialized-session', cwd: materializedCwd,
    })
    pendingConversationLaunchBySession.set(materializedName, materializedPending)
    const afterInit = new Session(materializedName, 'chat_materialized') as any
    expect(afterInit.pendingMaterializationLaunch()).toEqual({
      kind: 'resume',
      source: {
        provider: 'claude', sessionId: 'new-materialized-session', cwd: materializedCwd,
      },
    })
  })

  test('Claude init binds the new id and first result consumes the durable pending marker', () => {
    const session = new Session('pending-materialize', 'chat_id') as any
    session.selectedProvider = 'claude'
    const launch = {
      kind: 'fork' as const,
      source: { provider: 'claude' as const, sessionId: 'source-session', cwd: session.workDir },
    }
    const pending = { launch, previousSessionId: 'previous-session' }
    session.lastSessionId = 'previous-session'
    session.lastSessionRef = {
      provider: 'claude', sessionId: 'previous-session', cwd: session.workDir,
    }
    session.pendingConversationMaterialization = pending
    pendingConversationLaunchBySession.set(session.sessionName, pending)
    session.proc = new FakeAgentProc('claude', 'new-session')

    expect(session.persistResumableSessionId(true)).toBeNull()
    expect(resumeRefs.get(`${session.sessionName}:claude`)?.sessionId).toBe('new-session')
    expect(pendingConversationLaunchBySession.has(session.sessionName)).toBe(true)
    expect(session.pendingMaterializationLaunch()).toEqual({
      kind: 'resume',
      source: { provider: 'claude', sessionId: 'new-session', cwd: session.workDir },
    })

    expect(session.consumePendingConversationMaterialization()).toBeNull()
    expect(pendingConversationLaunchBySession.has(session.sessionName)).toBe(false)
    expect(session.pendingConversationMaterialization).toBeNull()
  })

  test('Claude init rejects a fork that reuses source or previous session id', () => {
    const session = new Session('pending-same-id', 'chat_id') as any
    session.selectedProvider = 'claude'
    const launch = {
      kind: 'fork' as const,
      source: { provider: 'claude' as const, sessionId: 'source-session', cwd: session.workDir },
    }
    const pending = { launch, previousSessionId: 'source-session' }
    session.lastSessionId = 'source-session'
    session.pendingConversationMaterialization = pending
    pendingConversationLaunchBySession.set(session.sessionName, pending)
    session.proc = new FakeAgentProc('claude', 'source-session')

    expect(() => session.persistResumableSessionId(true)).toThrow('did not materialize an independent session id')
    expect(pendingConversationLaunchBySession.has(session.sessionName)).toBe(true)
  })

  test('Claude result without a session id keeps the durable fork intent', () => {
    const session = new Session('pending-missing-session-id', 'chat_id') as any
    session.selectedProvider = 'claude'
    const launch = {
      kind: 'fork' as const,
      source: { provider: 'claude' as const, sessionId: 'source-session', cwd: session.workDir },
    }
    const pending = { launch, previousSessionId: 'previous-session' }
    session.lastSessionId = 'previous-session'
    session.lastSessionRef = {
      provider: 'claude', sessionId: 'previous-session', cwd: session.workDir,
    }
    session.pendingConversationMaterialization = pending
    pendingConversationLaunchBySession.set(session.sessionName, pending)
    session.proc = new FakeAgentProc('claude', null)

    expect(session.persistResumableSessionId()).toContain('did not provide a materialized session id')
    expect(session.consumePendingConversationMaterialization()).toContain('保留 pending marker')
    expect(pendingConversationLaunchBySession.has(session.sessionName)).toBe(true)
  })

  test('Codex constructor clears stale Claude pending before validating its old cwd', () => {
    const sessionName = 'codex-clears-stale-claude-pending'
    modelSelections.set(sessionName, {
      provider: 'codex', model: 'gpt-5.6-sol', effort: 'low', tokenSourceId: 'codex-sub',
    })
    pendingConversationLaunchBySession.set(sessionName, {
      launch: {
        kind: 'fork',
        source: { provider: 'claude', sessionId: 'source-session', cwd: '/srv/old-claude-project' },
      },
      previousSessionId: null,
    })

    expect(() => new Session(sessionName, 'chat_id')).not.toThrow()
    expect(pendingConversationLaunchBySession.has(sessionName)).toBe(false)
  })

  test('explicit fresh and provider switch clear pending intent before changing routing', async () => {
    const session = new Session('pending-clear', 'chat_id') as any
    session.selectedProvider = 'claude'
    const launch = {
      kind: 'fork' as const,
      source: { provider: 'claude' as const, sessionId: 'source-session', cwd: session.workDir },
    }
    const pending = { launch, previousSessionId: null }
    session.pendingConversationMaterialization = pending
    pendingConversationLaunchBySession.set(session.sessionName, pending)
    session.startUnlocked = async () => true

    expect(await session.restartUnlocked(false, { announce: false })).toBe(true)
    expect(pendingConversationLaunchBySession.has(session.sessionName)).toBe(false)
    expect(session.pendingConversationMaterialization).toBeNull()

    session.selectedProvider = 'claude'
    session.pendingConversationMaterialization = pending
    pendingConversationLaunchBySession.set(session.sessionName, pending)
    setTurnAnchorWriteError(new Error('turn state fsync failed'))
    await expect(session.applyModelSelectionUnlocked('codex', 'gpt-5.6-sol', 'low', 'codex-sub'))
      .rejects.toThrow('turn state fsync failed')
    expect(session.selectedProvider).toBe('claude')
    expect(pendingConversationLaunchBySession.has(session.sessionName)).toBe(true)
    setTurnAnchorWriteError(null)
  })

  test('result still terminalizes the turn when resume-map persistence fails', async () => {
    const session = new Session('resume-write-result', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'thread-current')
    session.selectedProvider = 'codex'
    session.proc = proc
    session.wireProc(proc)
    const turn = turnState('card_resume_write_result')
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    proc.lastResult = {
      cost_usd: null, cost_delta_usd: null, duration_ms: 1, num_turns: 1,
      usage: null, subtype: 'success', is_error: false,
    }
    setResumeWriteError(new Error('resume-map fsync failed'))

    proc.emit('result', {
      subtype: 'success', is_error: false, duration_ms: 1, usage: null,
      checkpoint: {
        provider: 'codex', kind: 'turn', id: 'turn-1',
        source: { provider: 'codex', sessionId: 'thread-current', cwd: session.workDir },
      },
    })

    await waitUntil(() => session.currentTurn === null)
    expect(session.status).toBe('idle')
    expect(session.lastSessionId).toBe('thread-current')
    expect(sentRawTexts.some(text => text.includes('resume-map fsync failed'))).toBe(true)
    setResumeWriteError(null)
  })

  test('result exposes checkpoint persistence failure and does not retain an in-memory-only anchor', async () => {
    const session = new Session('anchor-write-result', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'thread-current')
    session.selectedProvider = 'codex'
    session.proc = proc
    session.wireProc(proc)
    proc.lastResult = {
      cost_usd: null, cost_delta_usd: null, duration_ms: 1, num_turns: 1,
      usage: null, subtype: 'success', is_error: false,
    }
    setTurnAnchorWriteError(new Error('turn-map fsync failed'))

    proc.emit('result', {
      subtype: 'success', is_error: false, duration_ms: 1, usage: null,
      checkpoint: {
        provider: 'codex', kind: 'turn', id: 'turn-1',
        source: { provider: 'codex', sessionId: 'thread-current', cwd: session.workDir },
      },
    })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(session.status).toBe('idle')
    expect(turnAnchorsBySession.has(session.sessionName)).toBe(false)
    expect(sentRawTexts.some(text => text.includes('turn-map fsync failed'))).toBe(true)
    setTurnAnchorWriteError(null)
  })

  test('result racing card open carries checkpoint persistence failure into deferred close', () => {
    const session = new Session('anchor-write-open-race', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'thread-current')
    session.selectedProvider = 'codex'
    session.proc = proc
    session.wireProc(proc)
    proc.lastResult = {
      cost_usd: null, cost_delta_usd: null, duration_ms: 1, num_turns: 1,
      usage: null, subtype: 'success', is_error: false,
    }
    const owner = session.beginTurnOpen(proc, session.procEpoch)
    setTurnAnchorWriteError(new Error('turn-map race failed'))

    proc.emit('result', {
      subtype: 'success', is_error: false, duration_ms: 1, usage: null,
      checkpoint: {
        provider: 'codex', kind: 'turn', id: 'turn-race',
        source: { provider: 'codex', sessionId: 'thread-current', cwd: session.workDir },
      },
    })

    expect(owner.sawResult).toBe(true)
    expect(owner.terminalSuffix).toContain('turn-map race failed')
    expect(owner.terminalForcePush).toBe(true)
    session.releaseTurnOpen(owner)
    setTurnAnchorWriteError(null)
  })

  test('stop clears visible state but keeps an unconfirmed process blocked until its real exit', async () => {
    const session = new Session('stop-kill-failure', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'session-1')
    const lifecycleSnapshots: Array<{ shouldRevive: boolean; status: string }> = []
    session.opts.onLifecycleChange = () => {
      lifecycleSnapshots.push({ shouldRevive: session.shouldRevive(), status: session.status })
    }
    proc.kill = async () => {
      // The persisted alive marker callback must run before the first kill
      // await, while the explicit stop intent already excludes this process.
      expect(lifecycleSnapshots[0]).toEqual({ shouldRevive: false, status: 'stopped' })
      throw new Error('kill timeout')
    }
    session.proc = proc
    session.wireProc(proc)
    session.currentTurn = turnState('card_stop_kill_failure')
    session.pendingMidTurnMsgs = [{ text: 'queued', wireText: 'queued', userOpenId: '', msgId: '' }]
    session.backgroundTasks = [{
      id: 'bg', type: 'shell', description: 'running', status: 'running', startedAt: Date.now(), steps: [],
    }]

    await expect(session.stop('测试', { announce: false })).rejects.toThrow('kill timeout')
    expect(session.proc).toBe(proc)
    expect(session.blockedProc).toBe(proc)
    expect(session.shouldRevive()).toBe(false)
    expect(session.currentTurn).toBeNull()
    expect(session.pendingMidTurnMsgs).toEqual([])
    expect(session.backgroundTasks).toEqual([])
    expect(session.status).toBe('stopped')
    expect(lifecycleSnapshots.length).toBeGreaterThanOrEqual(2)
    await session.onUserMessage('must not spawn or feed')
    expect(proc.sentTexts).toEqual([])
    expect(sentTexts.some(text => text.includes('会话已阻断'))).toBe(true)

    proc.alive = false
    proc.emit('exit', { code: 0, signal: 'SIGKILL', expected: true })
    expect(session.proc).toBeNull()
    expect(session.blockedProc).toBeNull()
  })

  test.each(['stop', 'restart'] as const)('%s closes delegation admission before awaiting child cancellation', async action => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const cancelling = new Promise<void>(resolve => { entered = resolve })
    const session = new Session(`delegation-${action}`, 'chat_id', {
      onCancelAgentRuns: async () => { entered(); await gate },
    }) as any
    const proc = new FakeAgentProc('claude', 'session-1')
    session.proc = proc
    session.wireProc(proc)
    session.agentCapability = 'old-capability'
    let starts = 0
    session.startUnlocked = async () => { starts++; return true }

    expect(session.acceptsAgentCapability('old-capability')).toBe(true)
    const operation = action === 'stop'
      ? session.stop('cancel children', { announce: false })
      : session.restart(false, { announce: false })
    await cancelling
    expect(session.acceptsAgentCapability('old-capability')).toBe(false)
    expect(proc.killCalls).toBe(0)
    expect(starts).toBe(0)
    release()
    await operation
    expect(proc.killCalls).toBe(1)
    expect(starts).toBe(action === 'restart' ? 1 : 0)
  })

  test.each(['stop', 'restart'] as const)('%s still stops its main process and exposes delegated cancellation failure', async action => {
    const session = new Session(`delegation-failed-${action}`, 'chat_id', {
      onCancelAgentRuns: async () => { throw new Error('delegated process exit unconfirmed') },
    }) as any
    const proc = new FakeAgentProc('claude', 'session-1')
    session.proc = proc
    session.wireProc(proc)
    session.agentCapability = 'old-capability'
    let starts = 0
    session.startUnlocked = async () => { starts++; return true }
    const statuses: string[] = []

    if (action === 'stop') {
      await expect(session.stop('cancel children', { announce: false }))
        .rejects.toThrow('delegated process exit unconfirmed')
    } else {
      expect(await session.restart(false, {
        announce: false,
        onStatus: (status: string) => statuses.push(status),
      })).toBe(false)
      expect(statuses.join('\n')).toContain('agents=delegated process exit unconfirmed')
    }
    expect(proc.killCalls).toBe(1)
    expect(starts).toBe(0)
    expect(session.proc).toBeNull()
    expect(session.acceptsAgentCapability('old-capability')).toBe(false)
  })

  test('restart does not spawn after kill failure and still clears stale lifecycle state', async () => {
    const session = new Session('restart-kill-failure', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'session-1')
    proc.kill = async () => { throw new Error('kill timeout') }
    let spawnCalls = 0
    session.proc = proc
    session.wireProc(proc)
    session.currentTurn = turnState('card_restart_kill_failure')
    session.pendingUserMessageCount = 1
    session.spawnAgent = () => { spawnCalls++; return new FakeAgentProc('claude') }

    expect(await session.restart(false, { announce: false })).toBe(false)
    expect(spawnCalls).toBe(0)
    expect(session.proc).toBe(proc)
    expect(session.blockedProc).toBe(proc)
    expect(session.currentTurn).toBeNull()
    expect(session.pendingUserMessageCount).toBe(0)
    expect(session.status).toBe('stopped')

    expect(await session.start({ announce: false })).toBe(false)
    expect(spawnCalls).toBe(0)
    proc.alive = false
    proc.emit('exit', { code: 0, signal: 'SIGKILL', expected: true })
    expect(session.proc).toBeNull()
  })

  test('legacy resume cwd verification fails before an existing process is killed', async () => {
    const session = new Session('legacy-resume-cwd', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'running-thread')
    session.selectedProvider = 'codex'
    session.proc = proc
    session.status = 'idle'
    session.lastSessionId = 'legacy-thread'
    session.lastSessionRef = { provider: 'codex', sessionId: 'legacy-thread', cwd: null }
    session.resolveLegacyResumeRef = async () => { throw new Error('stored cwd mismatch') }

    expect(await session.restart(true, { announce: false })).toBe(false)
    expect(proc.killCalls).toBe(0)
    expect(session.proc).toBe(proc)
    expect(session.status).toBe('idle')
  })

  test('process ownership still becomes blocked when kill and terminal cleanup both fail', async () => {
    const session = new Session('stop-double-failure', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'session-1')
    proc.kill = async () => { throw new Error('kill timeout') }
    session.proc = proc
    session.wireProc(proc)
    session.resetBackgroundTasks = async () => { throw new Error('background cleanup failed') }

    await expect(session.stop('测试', { announce: false })).rejects.toThrow(
      /stop failed: kill timeout; background cleanup failed/,
    )

    expect(session.proc).toBe(proc)
    expect(session.stoppingProc).toBeNull()
    expect(session.blockedProc).toBe(proc)
    expect(session.shouldRevive()).toBe(false)
    await session.onUserMessage('must remain blocked')
    expect(proc.sentTexts).toEqual([])

    proc.alive = false
    proc.emit('exit', { code: 0, signal: 'SIGKILL', expected: true })
  })

  test('restart surfaces cleanup separately and never spawns after a failed stop transaction', async () => {
    const session = new Session('restart-double-failure', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'session-1')
    const statuses: string[] = []
    let spawnCalls = 0
    proc.kill = async () => { throw new Error('kill timeout') }
    session.proc = proc
    session.wireProc(proc)
    session.resetBackgroundTasks = async () => { throw new Error('background cleanup failed') }
    session.spawnAgent = () => { spawnCalls++; return new FakeAgentProc('claude') }

    expect(await session.restart(false, {
      announce: false,
      onStatus: (status: string) => statuses.push(status),
    })).toBe(false)

    expect(spawnCalls).toBe(0)
    expect(session.blockedProc).toBe(proc)
    expect(statuses.join('\n')).toContain('kill=kill timeout')
    expect(statuses.join('\n')).toContain('cleanup=background cleanup failed')

    proc.alive = false
    proc.emit('exit', { code: 0, signal: 'SIGKILL', expected: true })
  })

  test('kill command terminalizes its status card with the blocked-process failure', async () => {
    const session = new Session('kill-command-failure', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'session-1')
    proc.kill = async () => { throw new Error('kill timeout') }
    session.proc = proc
    session.wireProc(proc)

    await expect(session.runCommand('kill')).resolves.toBe(true)

    const footerContents = calls
      .filter(call => call.method === 'PUT' && call.path.includes('/elements/footer'))
      .map(call => JSON.parse(call.body.element).content as string)
    expect(footerContents.some(content =>
      content.includes('未确认终止') && content.includes('会话已阻断') && content.includes('kill timeout')
    )).toBe(true)
    const terminalSettings = calls
      .filter(call => call.method === 'PATCH' && call.path.endsWith('/settings'))
      .map(call => JSON.parse(call.body.settings))
    expect(terminalSettings.some(settings => settings?.config?.streaming_mode === false)).toBe(true)

    proc.alive = false
    proc.emit('exit', { code: 0, signal: 'SIGKILL', expected: true })
  })

  test('retains static card state when mutation reopens streaming and close also fails', async () => {
    const session = new Session('static-card-miss', 'chat_id') as any
    const cardId = 'card_static_miss'
    cardkit.recordCardCreated(cardId, 1)
    const baseFetch = globalThis.fetch
    let replaceAttempts = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace('/open-apis/cardkit/v1', '')
      const method = String(init?.method ?? 'GET')
      if (method === 'PUT' && path.includes('/elements/')) {
        replaceAttempts++
        return new Response(JSON.stringify(replaceAttempts === 1
          ? { code: 300309, msg: 'stream closed' }
          : { code: 300121, msg: 'replace rejected' }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (method === 'PATCH' && path.endsWith('/settings')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        const settings = JSON.parse(String(body.settings ?? '{}'))
        const reopening = settings?.config?.streaming_mode === true
        return new Response(JSON.stringify(reopening
          ? { code: 0, data: {} }
          : { code: 300121, msg: 'close rejected' }), {
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return baseFetch(input, init)
    }) as typeof fetch

    try {
      const landed = await session.mutateStaticCard(cardId, 'test static', async () => {
        const replaced = await cardkit.replaceElementChecked(cardId, 'panel', {
          tag: 'markdown', element_id: 'panel', content: 'new',
        }, { notifyCardFailure: false })
        if (!replaced) throw new Error('replace failed')
      })
      expect(landed).toBe(false)
    } finally {
      globalThis.fetch = baseFetch
    }
    // A disposed/tombstoned card would return false without an HTTP call.
    expect(await cardkit.patchSettingsChecked(cardId, { config: { streaming_mode: false } })).toBe(true)
    await cardkit.dispose(cardId)
  })

  test('retains static card state when the checked mutation misses even if streaming-off lands', async () => {
    const session = new Session('static-mutation-miss', 'chat_id') as any
    const cardId = 'card_static_mutation_miss'
    cardkit.recordCardCreated(cardId, 1)

    expect(await session.mutateStaticCard(cardId, 'test static', async () => {
      throw new Error('mutation MISS')
    })).toBe(false)

    // A disposed card returns false immediately; true proves the failed
    // mutation retained repairable CardKit state.
    expect(await cardkit.patchSettingsChecked(cardId, { config: { streaming_mode: false } })).toBe(true)
    await cardkit.dispose(cardId)
  })

  test('hard stop terminalizes an active main card before releasing lifecycle ownership', async () => {
    const session = new Session('stop-active-card', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'session-1')
    const turn = turnState('card_stop_active')
    turn.userOpenId = ''
    session.proc = proc
    session.wireProc(proc)
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)

    await session.stop('测试停止', { announce: false })

    const footer = calls.find(call =>
      call.method === 'PUT' && call.path === `/cards/${turn.cardId}/elements/footer`
    )
    expect(JSON.parse(footer?.body.element ?? '{}').content).toContain('🛑 测试停止')
    expect(calls.some(call =>
      call.method === 'PATCH' && call.path === `/cards/${turn.cardId}/settings`
    )).toBe(true)
  })

  test('a user message owns the lifecycle mutex before a subsequently queued restart', async () => {
    const session = new Session('message-lifecycle-mutex', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'session-1')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = null
    session.initCount = 1
    session.status = 'idle'

    let signalOpenStarted: () => void = () => {}
    const openStarted = new Promise<void>(resolve => { signalOpenStarted = resolve })
    let releaseOpen: () => void = () => {}
    const openGate = new Promise<void>(resolve => { releaseOpen = resolve })
    session.openTurnCard = async () => {
      signalOpenStarted()
      await openGate
      const turn = turnState('card_message_mutex')
      turn.userOpenId = ''
      session.currentTurn = turn
      cardkit.recordCardCreated(turn.cardId, 1)
      return turn
    }
    const spawned: FakeAgentProc[] = []
    session.spawnAgent = () => {
      const next = new FakeAgentProc('claude', `session-next-${spawned.length}`)
      spawned.push(next)
      return next
    }
    session.waitForProcEarlyFailure = async () => ({ state: 'ready' })

    const message = session.onUserMessage('first')
    await openStarted
    const restart = session.restart(false, { announce: false })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(proc.killCalls).toBe(0)

    releaseOpen()
    await message
    expect(proc.sentTexts).toEqual(["first"])
    expect(await restart).toBe(true)
    expect(proc.killCalls).toBe(1)
    expect(session.proc).toBe(spawned[0])
    await session.stop('测试收尾', { announce: false })
  })

  test('persisted model selection cannot mutate Session state while a user message owns lifecycle', async () => {
    const session = new Session('model-lifecycle-mutex', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'session-1')
    session.proc = proc
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = null
    session.initCount = 1

    let signalOpenStarted: () => void = () => {}
    const openStarted = new Promise<void>(resolve => { signalOpenStarted = resolve })
    let releaseOpen: () => void = () => {}
    const openGate = new Promise<void>(resolve => { releaseOpen = resolve })
    session.openTurnCard = async () => {
      signalOpenStarted()
      await openGate
      const turn = turnState('card_model_mutex')
      turn.userOpenId = ''
      session.currentTurn = turn
      cardkit.recordCardCreated(turn.cardId, 1)
      return turn
    }

    const message = session.onUserMessage('first')
    await openStarted
    const selection = session.applyModelSelection('codex', 'gpt-5.6-sol', 'xhigh', 'codex-sub')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(session.selectedProvider).toBe('claude')

    releaseOpen()
    await message
    await selection
    expect(session.selectedProvider).toBe('codex')
    await session.stop('测试收尾', { announce: false })
  })

  test('card action helpers report stale, invalid, and internal failures explicitly', async () => {
    const session = new Session('action-outcomes', 'chat_id') as any

    expect(await session.onPermissionDecision('missing', 'allow', 'ou_user')).toEqual({
      ok: false,
      message: '此权限请求已失效或已处理',
    })
    const proc = new FakeAgentProc('claude', 'session-1')
    proc.sendPermissionResponse = () => { throw new Error('pipe closed') }
    session.proc = proc
    session.pendingPermissions.set('perm-1', { toolUseId: 'tool-1' })
    const failedPermission = await session.onPermissionDecision('perm-1', 'allow', 'ou_user')
    expect(failedPermission.ok).toBe(false)
    expect(failedPermission.message).toContain('pipe closed')
    expect(session.pendingPermissions.has('perm-1')).toBe(true)

    expect(await session.onAskAnswer('missing', 0, 0, 'ou_user')).toBe(false)
    session.pendingAsks.set('ask-1', {
      questions: [{ question: 'Pick?', options: [{ label: 'A' }] }],
      i: 0,
      answers: {},
      answered: new Map(),
      currentIdx: 0,
    })
    expect(await session.onAskAnswer('ask-1', 1, 0, 'ou_user')).toBe(false)
    expect(await session.onAskAnswer('ask-1', 0, 9, 'ou_user')).toBe(false)
    expect(await session.onAskAnswer('ask-1', 0, 0, 'ou_user')).toBe(true)

    session.selectedProvider = 'codex'
    expect((await session.onForkSelect(0, 'ou_user')).ok).toBe(false)
    expect((await session.onBackSelect(0)).ok).toBe(false)
    expect((await session.onResumeSelect('session-1')).ok).toBe(false)
  })
})

describe('Session workload shown by hi and bl', () => {
  test('counts the task card rows when the backend has no live set of its own (DSH)', async () => {
    const session = new Session('probe-workload-tracked', 'chat_workload_tracked') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1') as any
    session.proc = proc
    session.wireProc(proc)
    try {
      proc.emit('bg_task_started', { task_id: 'agent-1', tool_use_id: 'tool-1', description: '审查', task_type: 'local_agent' })
      proc.emit('bg_task_started', { task_id: 'flow-1', description: 'spec', task_type: 'local_workflow' })
      // An ordinary command stays in the observation pool: it is still the main turn's own work.
      proc.emit('bg_task_started', { task_id: 'bash-1', description: 'npm test', task_type: 'local_bash' })
      await session.backgroundSync
      expect(await session.workload()).toEqual({ background: 1, subagents: 1 })

      proc.emit('bg_task_settled', { task_id: 'agent-1', status: 'completed' })
      await session.backgroundSync
      expect(await session.workload()).toEqual({ background: 1, subagents: 0 })
    } finally { session.dispose() }
  })

  test('prefers the backend live set and shows MISS when it cannot be read', async () => {
    const session = new Session('probe-workload-native', 'chat_workload_native') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1') as any
    session.proc = proc
    session.wireProc(proc)
    const logged = spyOn(logModule, 'logError').mockImplementation(() => {})
    try {
      proc.emit('bg_task_started', { task_id: 'agent-1', tool_use_id: 'tool-1', description: '审查', task_type: 'local_agent' })
      proc.emit('bg_task_started', { task_id: 'flow-1', description: 'spec', task_type: 'local_workflow' })
      await session.backgroundSync

      proc.backgroundProcessCount = async () => 3
      expect(await session.workload()).toEqual({ background: 3, subagents: 1 })
      proc.backgroundProcessCount = async () => 0
      expect(await session.workload()).toEqual({ background: 0, subagents: 1 })
      // No level from the backend yet: fall back to the task card's own rows.
      proc.backgroundProcessCount = async () => undefined
      expect(await session.workload()).toEqual({ background: 1, subagents: 1 })

      proc.backgroundProcessCount = async () => { throw new Error('list unavailable') }
      expect(await session.workload()).toEqual({ background: null, subagents: 1 })
      expect(logged).toHaveBeenCalledWith('session: background process count failed', expect.any(Error))

      proc.alive = false
      expect(await session.workload()).toEqual({ background: 0, subagents: 0 })
    } finally {
      logged.mockRestore()
      session.dispose()
    }
  })

  test('bl peers carry the workload of running temporary sessions only', async () => {
    const running = new Session('probe-workload*运行', 'chat_workload_running') as any
    const idle = new Session('probe-workload*未启动', 'chat_workload_idle') as any
    const otherProject = new Session('other-project*运行', 'chat_workload_other_project') as any
    const proc = new FakeAgentProc('codex', 'codex-thread-1') as any
    proc.backgroundProcessCount = async () => 2
    running.proc = proc
    running.wireProc(proc)
    running.status = 'idle'
    try {
      const peers = await running.tempSessionPeers()
      expect(peers.find((peer: any) => peer.chatId === 'chat_workload_running')).toMatchObject({
        running: true, workload: { background: 2, subagents: 0 },
      })
      expect(peers.find((peer: any) => peer.chatId === 'chat_workload_idle')).toMatchObject({
        running: false, workload: null,
      })
      // 别的项目的临时群不属于本群的项目，`bl` 也不会替它读 workload。
      expect(peers.some((peer: any) => peer.chatId === 'chat_workload_other_project')).toBe(false)
      expect((await running.tempSessionPeers('other-project')).map((peer: any) => peer.chatId))
        .toEqual(['chat_workload_other_project'])
      // WT 群 `<项目>[分支]` 与主项目 `<项目>` 是不同项目，互不混列。
      expect(await running.tempSessionPeers('probe-workload[feature]')).toEqual([])
    } finally {
      running.dispose()
      idle.dispose()
      otherProject.dispose()
    }
  })
})

describe('Session phone notifications', () => {
  async function closeWith(session: any, turn: any, suffix?: string, opts: any = { hasFreshResult: true }) {
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 1)
    try {
      await session.closeTurnCard(suffix, opts)
    } finally {
      session.stopFooterStatus(turn)
      await cardkit.dispose(turn.cardId)
    }
  }

  /** 一个接好 Claude 进程、处于空闲的会话。 */
  function wiredClaude(name: string) {
    const session = new Session(name, 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1') as any
    session.proc = proc
    session.selectedProvider = 'claude'
    session.wireProc(proc)
    proc.emit('init', { session_id: 'claude-session-1' })
    const say = (text: string) => {
      proc.emit('assistant_text', { text, parentToolUseId: null })
      proc.emit('assistant_block_stop', { parentToolUseId: null })
    }
    const settled = () => waitUntil(() => session.currentTurn === null && !session.openingTurn && session.turnCloseInflight.size === 0)
    const ask = async (text: string): Promise<any> => {
      await session.onUserMessage(text, [], 'ou_user', `om_${text}`)
      await waitUntil(() => session.currentTurn !== null)
      proc.emit('init', { session_id: 'claude-session-1' }) // 每一轮开始原生都发 init
      return session.currentTurn
    }
    return { session, proc, say, settled, ask }
  }

  /** 按发生顺序记下摘要写入与加急；手机显示的是加急那一刻的卡片摘要。 */
  const summaries = (cardId: string) => calls
    .filter(call => call.method === 'PATCH' && call.path === `/cards/${cardId}/settings`)
    .map(call => JSON.parse(call.body.settings).config.summary?.content)
    .filter(content => content !== undefined)

  /** 某张卡上写过的全部元素。 */
  const written = (cardId: string): string => JSON.stringify(calls
    .filter(call => call.path.startsWith(`/cards/${cardId}/elements`)).map(call => call.body))

  /** 某张卡上依次插入的内容：正文写原文，通知框写成 `🔔 文字`，其他面板写标签名。 */
  const inserted = (cardId: string): string[] => calls
    .filter(call => call.method === 'POST' && call.path === `/cards/${cardId}/elements`)
    .flatMap(call => JSON.parse(call.body.elements))
    .map((element: any) => {
      if (element.tag === 'column_set') return element.columns[0].elements[0].content // 带公式的正文
      if (element.tag !== 'interactive_container') return element.content ?? element.tag
      const [bell, words] = element.elements[0].columns.map((column: any) => column.elements[0].content)
      return `${bell} ${words.match(/^<font color='orange-500'>\*\*(.+)\*\*<\/font>$/)[1]}`
    })

  /** 记下每次加急发给谁、手机上显示什么：显示的是飞书处理加急那一刻的卡片摘要，所以处理前后各看一次。 */
  function recordPushes(handling: () => Promise<unknown> = () => new Promise(resolve => setTimeout(resolve, 5))) {
    const pushes: Array<{ messageId: string; to: string[]; shown: string }> = []
    const cardOf = (messageId: string) => `card_status_${calls.findIndex(call =>
      call.path === '/cards/id_convert' && call.body.message_id === messageId) + 1}`
    const spy = spyOn(feishu, 'urgentApp').mockImplementation(async (messageId: string, to: string[]) => {
      const before = summaries(cardOf(messageId)).at(-1)
      await handling()
      const after = summaries(cardOf(messageId)).at(-1)
      pushes.push({ messageId, to, shown: before === after ? before : `${before} → ${after}` })
      return true
    })
    return { pushes, restore: () => spy.mockRestore() }
  }

  /** 只缩短等待收尾的那 2 秒（和群列表预览的节流），其余计时照旧。 */
  function shortWaits() {
    const realSetTimeout = globalThis.setTimeout
    const delays: number[] = []
    const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((run: any, ms?: number, ...args: any[]) => {
      if (ms === 2_000) delays.push(ms)
      return realSetTimeout(run, ms === 2_000 ? 30 : ms === 1_500 ? 1 : ms, ...args)
    }) as any)
    return { delays, restore: () => spy.mockRestore() }
  }

  /** 卡片最后一次写入的页脚文字。 */
  const footerOf = (cardId: string): string => calls
    .filter(call => call.method === 'PUT' && call.path === `/cards/${cardId}/elements/footer`)
    .map(call => JSON.parse(call.body.element).content)
    .at(-1) ?? ''

  test('an ordinary end never pushes by itself, whatever is still running', async () => {
    const { session, proc, say, settled, ask } = wiredClaude('probe-quiet')
    try {
      await ask('普通问答')
      say('答完了')
      proc.emit('result', {})
      await settled()
      // 启动后台命令的一轮、后台结束、续跑轮汇报：没写标签就都不推送。
      await ask('后台编译')
      proc.emit('bg_task_started', { task_id: 'build', description: '编译', task_type: 'local_bash' })
      proc.emit('bg_task_updated', { task_id: 'build', patch: { is_backgrounded: true } })
      say('已在后台编译')
      proc.emit('result', {})
      await settled()
      proc.emit('bg_task_settled', { task_id: 'build', status: 'completed' })
      proc.emit('init', { session_id: 'claude-session-1' })
      await waitUntil(() => session.currentTurn !== null)
      expect(session.currentTurn.trigger).toBe('bg_task_resume')
      say('编译完成')
      proc.emit('result', {})
      await settled()
      // 换卡失败、因排队消息转交新卡的收尾也一样。
      const sendSpy = spyOn(feishu, 'sendCard').mockResolvedValue(null)
      try { await closeWith(session, { ...turnState('card_rotation_failed'), cardRotationFailed: true }) }
      finally { sendSpy.mockRestore() }
      await closeWith(session, turnState('card_handoff'), '📨 转交新卡')
      expect(urgentPushes).toEqual([])
      // 不推送的收尾不去读聊天记录找接收人。
      await closeWith(session, { ...turnState('card_no_sender'), userOpenId: '', trigger: 'bg_task_resume' })
      expect(lastUserMessageSenderCalls).toEqual([])
    } finally {
      session.dispose()
    }
  })

  test('a tagged reply is pushed once the turn has closed, with the text as the card summary', async () => {
    const { session, proc, say, settled, ask } = wiredClaude('probe[fix-bell]*修铃铛')
    const summaryAtPush: string[] = []
    const push = spyOn(feishu, 'urgentApp').mockImplementation(async (messageId: string, openIds: string[]) => {
      urgentPushes.push([messageId, openIds])
      summaryAtPush.push(summaries(cardId).at(-1))
      return true
    })
    let cardId = ''
    try {
      const turn = await ask('跑测试')
      cardId = turn.cardId
      // 后台任务还在跑也照模型的判断推送。
      proc.emit('bg_task_started', { task_id: 'srv', description: '开发服务器', task_type: 'local_bash' })
      proc.emit('bg_task_updated', { task_id: 'srv', patch: { is_backgrounded: true } })
      say('[[notice: 先别看]]\n全部通过。\n\n[[notice: 测试全部通过]]')
      expect(urgentPushes).toEqual([])
      proc.emit('result', {})
      await settled()
      expect(urgentPushes).toEqual([[turn.messageId, ['ou_user']]])
      // 一条消息里写了几个标签以最后一个为准。
      expect(summaryAtPush).toEqual(['测试全部通过（probe[fix-bell]*修铃铛）'])
      // 卡片上换成正文后面一条单独的通知框，标签那一行和没用上的标签都不显示，页脚没有铃铛。
      // 请求顺序中后台面板最先插入，位置在 footer 后，不挤进正文和通知框之间。
      expect(inserted(cardId)).toEqual(['collapsible_panel', '全部通过。', '🔔 测试全部通过'])
      expect(calls.find(call => call.path === `/cards/${cardId}/elements`
        && String(call.body?.elements).includes('background_tasks'))?.body)
        .toMatchObject({ type: 'insert_after', target_element_id: 'footer' })
      expect(footerOf(cardId)).toMatch(/^✅ ⏱ [^\n🔔]+\n└ 入 [^\n🔔]+$/u)
      for (const hidden of ['[[notice', '先别看']) expect(written(cardId)).not.toContain(hidden)
      // 收尾不会把已经写好的通知框再写一遍。
      expect(calls.filter(call => call.path.startsWith(`/cards/${cardId}/elements`)
        && JSON.stringify(call.body).includes('测试全部通过'))).toHaveLength(1)
      // 推送过的标签不留到下一轮。
      const next = await ask('再问一句')
      say('普通回答')
      proc.emit('result', {})
      await settled()
      expect(urgentPushes).toHaveLength(1)
      expect(written(next.cardId)).toContain('普通回答')
      expect(written(next.cardId)).not.toContain('🔔')
    } finally {
      push.mockRestore()
      session.dispose()
    }
  })

  test('a tag in a final paragraph that never got its block stop still pushes', async () => {
    const { session, proc, settled, ask } = wiredClaude('probe-unfinished-block')
    try {
      const turn = await ask('收尾')
      proc.emit('assistant_text', { text: '完成。\n[[notice: 可以验收了]]', parentToolUseId: null })
      proc.emit('result', {})
      await settled()
      expect(urgentPushes).toEqual([[turn.messageId, ['ou_user']]])
      expect(summaries(turn.cardId).at(-1)).toBe('可以验收了（probe-unfinished-block）')
      expect(inserted(turn.cardId)).toEqual(['完成。', '🔔 可以验收了'])
    } finally {
      session.dispose()
    }
  })

  test('a segment that is only the tag shows just the notice box and is never sent as text, whether or not its block stop arrived', async () => {
    for (const blockStop of [true, false]) {
      urgentPushes.length = 0
      sentTexts.length = 0
      const { session, proc, say, settled, ask } = wiredClaude(`probe-tag-only-${blockStop}`)
      try {
        const turn = await ask('公式')
        say('结论是 $x$。')
        proc.emit('tool_use', { id: 'tool-1', name: 'Bash', input: { command: 'true' }, parentToolUseId: null })
        proc.emit('tool_result', { tool_use_id: 'tool-1', content: 'ok', is_error: false, parentToolUseId: null })
        if (blockStop) say('[[notice: 已完成]]')
        else proc.emit('assistant_text', { text: '[[notice: 已完成]]\n', parentToolUseId: null })
        proc.emit('result', {})
        await settled()
        expect(inserted(turn.cardId)).toEqual(['结论是 $x$。', 'collapsible_panel', '🔔 已完成'])
        expect(footerOf(turn.cardId)).not.toContain('🔔')
        expect(sentTexts).toEqual([])
        expect(urgentPushes).toEqual([[turn.messageId, ['ou_user']]])
      } finally {
        session.dispose()
      }
    }
  })

  test('the notice box shows the whole text as written, while the push is cut to 40 characters', async () => {
    const { session, proc, say, settled, ask } = wiredClaude('probe-long-notice')
    const math = spyOn(mathRender, 'renderMathInText')
    try {
      const turn = await ask('核对')
      say('核对完了。\n[[notice: 费用 $x^2$ 里 *第一项* 偏高，请核对 <总表> 再提交，三张附表的合计也要跟着重新算一遍，算完再发给大家]]')
      proc.emit('result', {})
      await settled()
      // 公式、加粗和尖括号都不生效，照原样显示。
      expect(inserted(turn.cardId)).toEqual(['核对完了。', '🔔 费用 $x^2$ 里 &#42;第一项&#42; 偏高，请核对 &#60;总表&#62; 再提交，三张附表的合计也要跟着重新算一遍，算完再发给大家'])
      expect(math).not.toHaveBeenCalled()
      expect(summaries(turn.cardId).at(-1)).toBe('费用 $x^2$ 里 *第一项* 偏高，请核对 <总表> 再提交，三张附表的合计也要跟着重新算…（probe-long-notice）')
      expect(urgentPushes).toHaveLength(1)
    } finally {
      math.mockRestore()
      session.dispose()
    }
  })

  test('a notice box that no longer fits moves to the next card, and the push goes to that card', async () => {
    const { session, proc, say, settled, ask } = wiredClaude('probe-bar-overflow')
    const { pushes, restore } = recordPushes()
    try {
      const turn = await ask('长任务')
      const { cardId: oldCard } = turn
      // 把卡写到只剩约 300 字节：放得下一句正文，放不下通知框。
      let filler = 0
      for (let step = 16_384; step >= 1; step /= 2) {
        const element = { tag: 'markdown', element_id: 'assistant_0', content: '长'.repeat(filler + step) }
        if (!cardkit.needsPageForFinalElement(oldCard, element)) filler += step
      }
      say('长'.repeat(filler - 100))
      say('好了。\n[[notice: 已完成]]')
      proc.emit('result', {})
      await settled()
      await waitUntil(() => pushes.length === 1)
      expect(turn.cardId).not.toBe(oldCard)
      expect(inserted(oldCard).at(-1)).toBe('好了。')
      expect(inserted(turn.cardId)).toEqual(['🔔 已完成'])
      expect(pushes).toEqual([{ messageId: turn.messageId, to: ['ou_user'], shown: '已完成（probe-bar-overflow）' }])
      expect(sentTexts).toEqual([])
    } finally {
      restore()
      session.dispose()
    }
  })

  test('a notice box the card rejects is sent as text, without the raw tag', async () => {
    const { session, proc, say, settled, ask } = wiredClaude('probe-bar-rejected')
    const baseFetch = globalThis.fetch
    try {
      await ask('收尾')
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST' && String(init.body).includes('🔔')) return Response.json({ code: 300121, msg: 'rejected' })
        return baseFetch(input, init)
      }) as typeof fetch
      say('改完了。\n[[notice: 已完成]]')
      proc.emit('result', {})
      await settled()
      const kept = sentTexts.filter(text => text.includes('对话卡片正文写入失败'))
      expect(kept).toHaveLength(1)
      expect(kept[0]).toEndWith('\n\n🔔 已完成')
      expect(urgentPushes).toHaveLength(1)
    } finally {
      globalThis.fetch = baseFetch
      session.dispose()
    }
  })

  test('a tagged reply with a file is pushed after the file arrived', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-notify-file-'))
    const file = join(dir, 'report.txt')
    writeFileSync(file, 'report')
    const { session, proc, say, settled, ask } = wiredClaude('probe-tagged-file')
    let release!: () => void
    const uploaded = new Promise<void>(resolve => { release = resolve })
    const upload = spyOn(feishu, 'uploadAndSend').mockImplementation(async () => { await uploaded; return true })
    try {
      const turn = await ask('把文件发我')
      say(`这是报告\n[[send: ${file}]]\n[[notice: 报告已发出]]`)
      proc.emit('result', {})
      await waitUntil(() => upload.mock.calls.length === 1)
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(urgentPushes).toEqual([])
      release()
      await settled()
      expect(urgentPushes).toEqual([[turn.messageId, ['ou_user']]])
    } finally {
      release()
      upload.mockRestore()
      session.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a turn that keeps going after the tag is notified without waiting for its end, and only once', async () => {
    const { session, proc, say, settled, ask } = wiredClaude('probe-mid-turn')
    const timers = shortWaits()
    try {
      const turn = await ask('部署')
      say('先备份了，需要你确认窗口。\n[[notice: 请确认窗口]]')
      proc.emit('tool_use', { id: 'tool-1', name: 'Bash', input: { command: 'sleep 1' }, parentToolUseId: null })
      expect(timers.delays).toEqual([2_000])
      await waitUntil(() => urgentPushes.length === 1)
      expect(session.currentTurn).toBe(turn)
      expect(urgentPushes).toEqual([[turn.messageId, ['ou_user']]])
      expect(summaries(turn.cardId).at(-1)).toBe('请确认窗口（probe-mid-turn）')
      // 之后正常收尾：已经推过，不重复，摘要恢复成普通终态。
      proc.emit('tool_result', { tool_use_id: 'tool-1', content: 'ok', is_error: false, parentToolUseId: null })
      say('继续完成了')
      proc.emit('result', {})
      await settled()
      expect(urgentPushes).toHaveLength(1)
      expect(summaries(turn.cardId).at(-1)).toStartWith('✅')
      // 通知框留在它那段正文后面，后来的输出接着往下排。
      expect(inserted(turn.cardId)).toEqual(['先备份了，需要你确认窗口。', '🔔 请确认窗口', 'collapsible_panel', '继续完成了'])
      expect(footerOf(turn.cardId)).not.toContain('🔔')
    } finally {
      timers.restore()
      session.dispose()
    }
  })

  test('a question answered in the middle of a task is pushed right away, and the final summary pushes again', async () => {
    const { session, proc, say, settled, ask } = wiredClaude('probe-mid-answer')
    const timers = shortWaits()
    const { pushes, restore } = recordPushes()
    const inputIds: string[] = []
    proc.steerUserText = async (_text: string, _files: string[], id: string) => { inputIds.push(id); return true }
    try {
      const turn = await ask('重构登录模块')
      const firstCard = turn.cardId
      // 发起人自己也插了话，通知仍只发一份。
      await session.onUserMessage('先别动数据库', [], 'ou_user', 'om_remark')
      await session.steeringSend
      await session.onUserMessage('端口是多少？', [], 'ou_colleague', 'om_question')
      await waitUntil(() => inputIds.length === 2)
      for (const inputId of inputIds) proc.emit('user_input_consumed', { inputId })
      say('端口是 8080。\n[[notice: 端口是 8080]]')
      proc.emit('tool_use', { id: 'tool-1', name: 'Bash', input: { command: 'bun test' }, parentToolUseId: null })
      await waitUntil(() => pushes.length === 1)
      // 任务还在继续，回答已经在为这句提问新开的卡上；发起人和提问的人都收到。
      expect(session.currentTurn).toBe(turn)
      expect(turn.cardId).not.toBe(firstCard)
      expect(written(turn.cardId)).toContain('端口是 8080。')
      const answered = { messageId: turn.messageId, to: ['ou_user', 'ou_colleague'] }
      expect(pushes).toEqual([{ ...answered, shown: '端口是 8080（probe-mid-answer）' }])
      proc.emit('tool_result', { tool_use_id: 'tool-1', content: 'ok', is_error: false, parentToolUseId: null })
      say('重构完成。\n[[notice: 登录模块已重构]]')
      proc.emit('result', {})
      await settled()
      await waitUntil(() => pushes.length === 2)
      expect(pushes[1]).toEqual({ ...answered, shown: '登录模块已重构（probe-mid-answer）' })
      expect(inserted(turn.cardId)).toEqual(['端口是 8080。', '🔔 端口是 8080', 'collapsible_panel', '重构完成。', '🔔 登录模块已重构'])
      expect(written(turn.cardId)).not.toContain('[[notice')
      expect(footerOf(turn.cardId)).not.toContain('🔔')
    } finally {
      restore()
      timers.restore()
      session.dispose()
    }
  })

  test('when the card for an interjected question cannot be sent, the answer goes to the current card and is pushed right away', async () => {
    const { session, proc, say, settled, ask } = wiredClaude('probe-steer-failed')
    const timers = shortWaits()
    const { pushes, restore } = recordPushes()
    let send: ReturnType<typeof spyOn> | undefined
    let inputId = ''
    proc.steerUserText = async (_text: string, _files: string[], id: string) => { inputId = id; return true }
    try {
      const turn = await ask('重构登录模块')
      const { cardId, messageId } = turn
      await session.onUserMessage('端口是多少？', [], 'ou_user', 'om_question')
      await waitUntil(() => !!inputId)
      send = spyOn(feishu, 'sendCard').mockResolvedValue(null)
      proc.emit('user_input_consumed', { inputId })
      say('端口是 8080。\n[[notice: 端口是 8080]]')
      await waitUntil(() => pushes.length === 1)
      expect(session.currentTurn).toBe(turn)
      expect(turn.cardId).toBe(cardId)
      expect(written(cardId)).toContain('端口是 8080。')
      expect(pushes).toEqual([{ messageId, to: ['ou_user'], shown: '端口是 8080（probe-steer-failed）' }])
      proc.emit('result', {})
      await settled()
      expect(pushes).toHaveLength(1)
    } finally {
      send?.mockRestore()
      restore()
      timers.restore()
      session.dispose()
    }
  })

  test('messages tagged in quick succession are each pushed with their own words, even when the turn ends meanwhile', async () => {
    const { session, proc, say, settled, ask } = wiredClaude('probe-quick')
    const { pushes, restore } = recordPushes()
    try {
      const turn = await ask('部署')
      say('可以回滚。\n[[notice: 可以回滚]]')
      say('旧版本已备份。\n[[notice: 旧版本已备份]]')
      proc.emit('tool_use', { id: 'tool-1', name: 'Bash', input: { command: 'true' }, parentToolUseId: null })
      proc.emit('tool_result', { tool_use_id: 'tool-1', content: 'ok', is_error: false, parentToolUseId: null })
      say('部署完成。\n[[notice: 部署完成]]')
      proc.emit('result', {})
      await settled()
      await waitUntil(() => pushes.length === 3)
      expect(pushes).toEqual(['可以回滚', '旧版本已备份', '部署完成']
        .map(text => ({ messageId: turn.messageId, to: ['ou_user'], shown: `${text}（probe-quick）` })))
      expect(inserted(turn.cardId)).toEqual(['可以回滚。', '🔔 可以回滚', '旧版本已备份。', '🔔 旧版本已备份',
        'collapsible_panel', '部署完成。', '🔔 部署完成'])
      // 中途那条没等到自己的计时，这一轮就结束了：由收尾推送。
      const next = await ask('再部署')
      say('先说结论。\n[[notice: 先看结论]]')
      say('没有别的了。')
      proc.emit('result', {})
      await settled()
      await waitUntil(() => pushes.length === 4)
      expect(pushes[3]).toEqual({ messageId: next.messageId, to: ['ou_user'], shown: '先看结论（probe-quick）' })
    } finally {
      restore()
      session.dispose()
    }
  })

  test('the running preview does not replace the words of a push that is still being delivered', async () => {
    const { session, proc, say, settled, ask } = wiredClaude('probe-preview')
    const timers = shortWaits()
    let deliver!: () => void
    const delivered = new Promise<void>(resolve => { deliver = resolve })
    const { pushes, restore } = recordPushes(() => delivered)
    try {
      const turn = await ask('巡检')
      say('磁盘快满了。\n[[notice: 磁盘快满了]]')
      await waitUntil(() => summaries(turn.cardId).at(-1) === '磁盘快满了（probe-preview）')
      proc.emit('tool_use', { id: 'tool-1', name: 'Bash', input: { command: 'df -h' }, parentToolUseId: null })
      proc.emit('assistant_text', { text: '继续清理日志', parentToolUseId: null })
      await new Promise(resolve => setTimeout(resolve, 30))
      deliver()
      await waitUntil(() => pushes.length === 1)
      expect(pushes[0]!.shown).toBe('磁盘快满了（probe-preview）')
      // 推完以后群列表照常显示进展。
      proc.emit('assistant_text', { text: '，已完成一半', parentToolUseId: null })
      await waitUntil(() => summaries(turn.cardId).at(-1) === '继续清理日志，已完成一半')
      proc.emit('result', {})
      await settled()
      expect(pushes).toHaveLength(1)
    } finally {
      deliver()
      restore()
      timers.restore()
      session.dispose()
    }
  })

  test('a tagged message that needs a new card appears there above the next tool and is pushed there, without waiting for more output', async () => {
    const { session, proc, say, settled, ask } = wiredClaude('probe-rotate')
    const timers = shortWaits()
    const { pushes, restore } = recordPushes()
    const count = spyOn(cardkit, 'getElementCount')
    try {
      const turn = await ask('长任务')
      const oldCard = turn.cardId
      count.mockReturnValue(50)
      // Claude 的一段文字整段到达，换卡刚开始它就写完了；紧接着又写了一段，再去干活。
      say('第一条回答。\n[[notice: 第一条]]')
      count.mockRestore()
      expect(turn.rotating).not.toBeNull()
      say('第二条回答。\n[[notice: 第二条]]')
      proc.emit('tool_use', { id: 'tool-1', name: 'Bash', input: { command: 'sleep 600' }, parentToolUseId: null })
      await waitUntil(() => pushes.length === 2)
      expect(session.currentTurn).toBe(turn)
      expect(turn.cardId).not.toBe(oldCard)
      const to = { messageId: turn.messageId, to: ['ou_user'] }
      expect(pushes).toEqual([{ ...to, shown: '第一条（probe-rotate）' }, { ...to, shown: '第二条（probe-rotate）' }])
      // 换卡期间两段正文攒在一起，通知框仍各在自己那段后面。
      expect(inserted(turn.cardId)).toEqual(['第一条回答。', '🔔 第一条', '第二条回答。', '🔔 第二条', 'collapsible_panel'])
      expect(written(turn.cardId)).toContain('sleep 600')
      expect(written(oldCard)).not.toContain('回答')
      expect(written(turn.cardId)).not.toContain('[[notice')
      proc.emit('result', {})
      await settled()
      expect(pushes).toHaveLength(2)
    } finally {
      count.mockRestore()
      restore()
      timers.restore()
      session.dispose()
    }
  })

  test('a message that is only a tag and ends while the new card opens still gets its box there, above what follows', async () => {
    for (const more of [true, false]) {
      const { session, proc, say, settled, ask } = wiredClaude(`probe-rotate-tag-${more}`)
      const { pushes, restore } = recordPushes()
      const count = spyOn(cardkit, 'getElementCount')
      try {
        const turn = await ask('长任务')
        const oldCard = turn.cardId
        count.mockReturnValue(50)
        say('[[notice: 先看这个]]')
        count.mockRestore()
        expect(turn.rotating).not.toBeNull()
        // 换卡没结束就接着写了一段；或者就此没有别的正文。
        if (more) say('\n\n接着干活。')
        proc.emit('tool_use', { id: 'tool-1', name: 'Bash', input: { command: 'true' }, parentToolUseId: null })
        proc.emit('tool_result', { tool_use_id: 'tool-1', content: 'ok', is_error: false, parentToolUseId: null })
        proc.emit('result', {})
        await settled()
        await waitUntil(() => pushes.length === 1)
        expect(turn.cardId).not.toBe(oldCard)
        expect(inserted(turn.cardId).filter(element => element !== 'collapsible_panel'))
          .toEqual(['🔔 先看这个', ...(more ? ['接着干活。'] : [])])
        expect(written(oldCard)).not.toContain('先看这个')
      } finally {
        count.mockRestore()
        restore()
        session.dispose()
      }
    }
  })

  test('once the new card has taken over, finished messages no longer wait for the old card to close', async () => {
    const { session, proc, say, settled, ask } = wiredClaude('probe-takeover')
    const count = spyOn(cardkit, 'getElementCount')
    const baseFetch = globalThis.fetch
    let closeOld!: () => void
    const oldClosed = new Promise<void>(resolve => { closeOld = resolve })
    try {
      const turn = await ask('长任务')
      const oldCard = turn.cardId
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes(`/cards/${oldCard}/settings`)) await oldClosed
        return baseFetch(input, init)
      }) as typeof fetch
      count.mockReturnValue(50)
      say('换卡前的一段。')
      count.mockRestore()
      await waitUntil(() => turn.cardId !== oldCard)
      say('换卡后的一段。')
      await waitUntil(() => written(turn.cardId).includes('换卡后的一段。'))
      expect(turn.rotating).not.toBeNull()
      expect(written(turn.cardId).indexOf('换卡前的一段。')).toBeLessThan(written(turn.cardId).indexOf('换卡后的一段。'))
      closeOld()
      proc.emit('result', {})
      await settled()
    } finally {
      closeOld()
      count.mockRestore()
      globalThis.fetch = baseFetch
      session.dispose()
    }
  })

  test('a message finished while a new card failed to open is still written and pushed when the turn closes', async () => {
    const { session, proc, say, settled, ask } = wiredClaude('probe-rotate-failed')
    const { pushes, restore } = recordPushes()
    const count = spyOn(cardkit, 'getElementCount')
    let send: ReturnType<typeof spyOn> | undefined
    try {
      const turn = await ask('长任务')
      const { cardId, messageId } = turn
      send = spyOn(feishu, 'sendCard').mockResolvedValue(null)
      count.mockReturnValue(50)
      say('最终结论。\n[[notice: 请看结论]]')
      count.mockRestore()
      await waitUntil(() => turn.cardRotationFailed)
      proc.emit('result', {})
      await settled()
      expect(turn.cardId).toBe(cardId)
      expect(inserted(cardId)).toEqual(['最终结论。', '🔔 请看结论'])
      expect(written(cardId)).not.toContain('[[notice')
      await waitUntil(() => pushes.length === 1)
      expect(pushes).toEqual([{ messageId, to: ['ou_user'], shown: '请看结论（probe-rotate-failed）' }])
    } finally {
      send?.mockRestore()
      count.mockRestore()
      restore()
      session.dispose()
    }
  })

  test('a tag followed by a question or an approval leaves the push to that prompt', async () => {
    for (const kind of ['question', 'approval'] as const) {
      urgentPushes.length = 0
      const { session, proc, say, settled, ask } = wiredClaude(`probe-tag-${kind}`)
      try {
        const turn = await ask('发布')
        say('准备好了。\n[[notice: 请选环境]]')
        if (kind === 'question') {
          const input = { questions: [{ question: '发到哪个环境？', header: '环境', options: [{ label: '预发', description: '' }, { label: '生产', description: '' }] }] }
          proc.emit('tool_use', { id: 'ask-1', name: 'AskUserQuestion', input, parentToolUseId: null })
          proc.emit('can_use_tool', { request_id: 'req-1', tool_name: 'AskUserQuestion', input, tool_use_id: 'ask-1' })
        } else {
          proc.emit('tool_use', { id: 'bash-1', name: 'Bash', input: { command: 'rm -rf dist' }, parentToolUseId: null })
          proc.emit('can_use_tool', { request_id: 'req-1', tool_name: 'Bash', input: { command: 'rm -rf dist' }, tool_use_id: 'bash-1' })
        }
        await waitUntil(() => urgentPushes.length === 1)
        // 计时到点：提问或审批正等着用户，它已经推过，摘要也是它的。
        session.pushAgentNotice(turn)
        expect(turn.agentNotice).toBeUndefined()
        expect(turn.agentNoticePush).toBeUndefined()
        expect(urgentPushes).toEqual([[turn.messageId, ['ou_user']]])
        expect(summaries(turn.cardId).at(-1)).toBe(kind === 'question'
          ? '❓ 发到哪个环境？（probe-tag-question）' : '🔐 等审批: Bash · rm -rf dist（probe-tag-approval）')
        expect(summaries(turn.cardId).join('\n')).not.toContain('请选环境')
        expect(inserted(turn.cardId).slice(0, 2)).toEqual(['准备好了。', '🔔 请选环境'])
        await session.closeTurnCard('🛑 打断')
        await settled()
        expect(urgentPushes).toHaveLength(1)
        expect(footerOf(turn.cardId)).toContain('🛑 打断')
      } finally {
        session.dispose()
      }
    }
  })

  test('a tag does not push when the turn was interrupted, failed or exited; an error pushes exactly once', async () => {
    const session = new Session('probe-abnormal', 'chat_id') as any
    session.lastUserOpenId = 'ou_user'
    const tagged = (cardId: string) => ({ ...turnState(cardId), messageId: `om_${cardId}`, agentNotice: '已完成' })
    try {
      await closeWith(session, tagged('stopped'), '🛑 打断', {})
      await closeWith(session, tagged('exited'), '🛑 Claude Code 已退出', {})
      await closeWith(session, tagged('intervened'), '⚠️ Claude Code 出错,用户已介入')
      // 打断时还有一段没写完、里面也带标签：同样都作废，写过的话照样留在卡上。
      await closeWith(session, { ...tagged('cut_off'), assistantSegmentCount: 1, currentAssistantSegmentId: 'assistant_0',
        currentAssistantText: '写到一半。\n[[notice: 半截]]' }, '🛑 打断', {})
      expect(inserted('cut_off')).toEqual(['写到一半。', '🔔 半截'])
      expect(urgentPushes).toEqual([])
      expect(lastUserMessageSenderCalls).toEqual([])
      await closeWith(session, tagged('failed'), '⚠️ Claude Code 撞限额', { hasFreshResult: true, forcePush: true })
      expect(urgentPushes).toEqual([['om_failed', ['ou_user']]])
      expect(summaries('failed').at(-1)).toBe('⚠️ Claude Code 撞限额（probe-abnormal）')
      // 排队消息没接上时会补推「用户已介入」那张卡，所以也写群名；打断不推，不写。
      expect(summaries('intervened').at(-1)).toBe('⚠️ Claude Code 出错,用户已介入（probe-abnormal）')
      expect(summaries('stopped').at(-1)).toStartWith('🛑 打断 · ⏱')
      // 报错又长又有多行：摘要截短，末尾的群名不会被挤掉，全文留在页脚。
      const detail = '错误详情'.repeat(30)
      await closeWith(session, tagged('long_error'), `⚠️ Claude Code API Error: 400\n${detail}`, { hasFreshResult: true, forcePush: true })
      expect(summaries('long_error').at(-1)).toBe(`⚠️ Claude Code API Error: 400 ${'错误详情'.repeat(6)}…（probe-abnormal）`)
      expect(footerOf('long_error')).toContain(detail)
    } finally {
      session.dispose()
    }
  })

  test('a reply that hands over to queued messages still pushes its tag', async () => {
    const session = new Session('probe-handoff', 'chat_id') as any
    try {
      await closeWith(session, { ...turnState('card_handoff'), agentNotice: '请看结论' }, '📨 转交新卡')
      expect(urgentPushes).toEqual([['om_session_turn', ['ou_user']]])
      expect(summaries('card_handoff').at(-1)).toBe('请看结论（probe-handoff）')
    } finally {
      session.dispose()
    }
  })

  test('a notice is dropped while the session is being stopped', async () => {
    const session = new Session('probe-stopping', 'chat_id') as any
    const wanted: Array<boolean | undefined> = []
    const push = spyOn(feishu, 'urgentApp').mockImplementation(async (_messageId: string, _openIds: string[], stillRelevant?: () => boolean) => {
      wanted.push(stillRelevant?.())
      return true
    })
    try {
      await closeWith(session, { ...turnState('card_running'), agentNotice: '已完成' })
      session.stoppingProc = new FakeAgentProc('codex', 'codex-thread')
      await closeWith(session, { ...turnState('card_stopping'), agentNotice: '已完成' })
      // 报错推送不受停止影响，与之前一致。
      await closeWith(session, turnState('card_failed'), '⚠️ Codex 出错', { hasFreshResult: true, forcePush: true })
      expect(wanted).toEqual([true, false, undefined])
    } finally {
      session.stoppingProc = null
      push.mockRestore()
      session.dispose()
    }
  })

  test('a resume turn that continues without a card pushes its text report only when tagged', async () => {
    const plain = '📄 后台轮输出(未能建卡,纯文本兜底):\n\n编译完成'
    for (const [report, sent, tagged] of [
      ['编译完成\n[[notice: 可以看了]]', `可以看了（probe-cardless）\n${plain}`, true],
      ['编译完成', plain, false],
      ['[[notice: 可以看了]]', '可以看了（probe-cardless）', true],
    ] as const) {
      urgentPushes.length = 0
      sentTexts.length = 0
      const { session, proc, say, settled } = wiredClaude('probe-cardless')
      session.lastUserOpenId = 'ou_user'
      const convert = spyOn(cardkit, 'convertMessageToCard').mockImplementation(async () => { throw new Error('id_convert failed') })
      try {
        proc.emit('bg_task_started', { task_id: 'sh-1', description: 'build', task_type: 'local_bash' })
        proc.emit('bg_task_updated', { task_id: 'sh-1', patch: { is_backgrounded: true } })
        proc.emit('bg_task_settled', { task_id: 'sh-1', status: 'completed' })
        proc.emit('init', { session_id: 'claude-session-1' }) // SDK 自发恢复轮，开卡失败
        await waitUntil(() => !session.openingTurn)
        expect(session.bgResumeCardless).toBe(true)
        say(report)
        proc.emit('result', {})
        await settled()
        expect(session.bgResumeCardless).toBe(false)
        expect(sentTexts).toEqual([sent])
        expect(urgentPushes).toEqual(tagged ? [['om_text', ['ou_user']]] : [])
      } finally {
        convert.mockRestore()
        session.dispose()
      }
    }
  })

  test('stop keeps the sender in memory only while backgrounded work goes on', async () => {
    // 真正后台化的命令不随 stop 停下，结束后续跑的那一轮还要通知这个人；前台子 Agent 随这一轮一起被打断。
    for (const [provider, isBackgrounded, sender] of [['claude', true, 'ou_user'], ['claude', false, ''], ['codex', false, '']] as const) {
      const session = new Session('probe-stop-sender', 'chat_id') as any
      session.lastUserOpenId = 'ou_user'
      session.backgroundTasks = [{
        id: 't1', type: isBackgrounded ? 'shell' : 'subagent', description: '任务', status: 'running', startedAt: Date.now(), steps: [],
        ...(isBackgrounded ? { isBackgrounded } : {}),
      }]
      const turn = { ...turnState('card_stopped'), provider, agentNotice: '已完成' }
      session.currentTurn = turn
      cardkit.recordCardCreated(turn.cardId, 1)
      try {
        expect(await session.runCommand('stop', 'ou_user')).toBe(true)
        expect(session.currentTurn).toBeNull()
        expect(session.lastUserOpenId).toBe(sender)
        expect(urgentPushes).toEqual([])
      } finally {
        session.stopFooterStatus(turn)
        await cardkit.dispose(turn.cardId)
        session.dispose()
      }
    }
  })

  test('switching source while idle settles the killed process\'s background tasks', async () => {
    const session = new Session('probe-bg-idle-switch', 'chat_bg_idle_switch') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1', 'glm') as any
    session.proc = proc
    session.wireProc(proc)
    session.initCount = 1
    session.status = 'idle'
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'glm'
    session.selectedModel = 'GLM-5.2'
    session.selectedEffort = 'max'
    // A native subagent that outlives its already closed turn.
    proc.emit('bg_task_started', { task_id: 'native-id', tool_use_id: 'agent-tool', description: '长任务', task_type: 'local_agent' })
    await session.backgroundSync
    expect(session.hasActiveConversationWork()).toBe(true)
    session.modelPanels.set('panel-ds', { models: [{
      provider: 'claude', sourceId: 'deepseek', model: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro',
      efforts: [{ effort: 'high', isDefault: true }],
    }] })

    const result = await session.onModelEffortSelect('deepseek-v4-pro', 'high', 'panel-ds', 'ou_user', 'claude')
    expect(result.ok).toBe(true)
    expect(proc.killCalls).toBe(1)
    expect(session.proc).toBeNull()
    // The subagent died with its process: nothing may keep counting as running work.
    expect(session.backgroundTasks.filter((entry: any) => entry.status === 'running')).toHaveLength(0)
    expect(session.hasActiveConversationWork()).toBe(false)
    expect(session.activeSubagents()).toBe(0)
    session.dispose()
  })

  test('a backend-started continuation turn pings the user who asked for the work', async () => {
    // resume、⏰ 唤醒、DSH「继续执行」的卡没有自己的发送者，通知发给最后发消息的人。
    for (const trigger of ['bg_task_resume', 'scheduled_wakeup'] as const) {
      urgentPushes.length = 0
      const session = new Session('probe', 'chat_id') as any
      session.lastUserOpenId = 'ou_user'
      const turn = { ...turnState(`card_${trigger}`), userOpenId: '', trigger, agentNotice: '已完成' }
      session.currentTurn = turn
      cardkit.recordCardCreated(turn.cardId, 1)
      try {
        await session.closeTurnCard(undefined, { hasFreshResult: true })
      } finally {
        await cardkit.dispose(turn.cardId)
        session.dispose()
      }
      expect(urgentPushes).toEqual([['om_session_turn', ['ou_user']]])
    }
  })

  test('rate-limit or turn error pushes immediately even with active background tasks and cleans up foreground Claude subagents', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1') as any
    session.proc = proc
    session.selectedProvider = 'claude'
    session.wireProc(proc)
    proc.emit('init', { session_id: 'claude-session-1' })
    try {
      // 第一轮启动了后台命令 + 前台子 Agent，随后撞限额直接返回 is_error result（无 task_notification）。
      await session.onUserMessage('跑任务', [], 'ou_user', 'om_u1')
      await waitUntil(() => session.currentTurn !== null)
      const firstMsgId = session.currentTurn.messageId
      proc.emit('bg_task_started', { task_id: 'bg-bash-1', description: '长耗时脚本', task_type: 'local_bash' })
      proc.emit('bg_task_updated', { task_id: 'bg-bash-1', patch: { is_backgrounded: true } })
      proc.emit('tool_use', { id: 'toolu_sub_1', name: 'Agent', input: { description: '前台排查' }, parentToolUseId: null })
      proc.emit('bg_task_started', { task_id: 'sub-1', tool_use_id: 'toolu_sub_1', description: '前台排查', task_type: 'subagent' })
      proc.lastResult = { is_error: true, subtype: 'error_during_execution' }
      proc.emit('result', { is_error: true, error: "You've hit your limit · resets 3pm" })
      await waitUntil(() => session.currentTurn === null && session.turnCloseInflight.size === 0)
      // 撞限额立即推加急，不看后台任务；前台子 Agent 已随错误轮结算。
      expect(urgentPushes).toEqual([[firstMsgId, ['ou_user']]])
      expect(session.backgroundTasks.find((entry: any) => entry.id === 'sub-1')?.status).toBe('failed')
    } finally {
      session.dispose()
    }
  })

  test('Claude bg_tasks_level settles background tasks that disappeared from the live list', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1') as any
    session.proc = proc
    session.selectedProvider = 'claude'
    session.wireProc(proc)
    proc.emit('init', { session_id: 'claude-session-1' })
    try {
      await session.onUserMessage('后台编译', [], 'ou_user', 'om_u1')
      await waitUntil(() => session.currentTurn !== null)
      proc.emit('bg_task_started', { task_id: 'bg-compile', description: '编译', task_type: 'local_bash' })
      proc.emit('bg_task_updated', { task_id: 'bg-compile', patch: { is_backgrounded: true } })
      proc.lastResult = { is_error: false, subtype: 'success' }
      proc.emit('result', { is_error: false })
      await waitUntil(() => session.currentTurn === null && session.turnCloseInflight.size === 0)
      expect(session.backgroundTasks.find((entry: any) => entry.id === 'bg-compile')?.status).toBe('running')

      // task_notification 未到达，但 background_tasks_changed 权威列表已清空：自动对账结算。
      proc.emit('bg_tasks_level', { activeTaskIds: [] })
      expect(session.backgroundTasks.find((entry: any) => entry.id === 'bg-compile')?.status).toBe('completed')
    } finally {
      session.dispose()
    }
  })

  test('Codex quota wait notifies once per wait cycle and resets after model progress resumes', async () => {
    const session = new Session('probe', 'chat_id') as any
    const proc = new FakeAgentProc('codex', 'codex-thread-1') as any
    session.proc = proc
    session.selectedProvider = 'codex'
    session.wireProc(proc)
    proc.emit('init', { session_id: 'codex-thread-1' })
    try {
      await session.onUserMessage('跑长任务', [], 'ou_user', 'om_u1')
      await waitUntil(() => session.currentTurn !== null)
      const turnMsgId = session.currentTurn.messageId
      const waitingRetry = {
        reason: 'quota' as const,
        phase: 'waiting' as const,
        attempt: 1,
        delayMs: 60_000,
        message: '暂无可用账号 · 自动等待恢复',
      }
      proc.turnRetry = waitingRetry
      proc.emit('turn_retry', waitingRetry)
      await waitUntil(() => urgentPushes.length === 1)
      expect(urgentPushes).toEqual([[turnMsgId, ['ou_user']]])
      expect(summaries(session.currentTurn.cardId).at(-1)).toBe('⏳ Codex 暂无可用账号 · 自动等待恢复（probe）')

      // 同一等待周期每分钟轮询再次发 turn_retry，不重复轰炸。
      proc.emit('turn_retry', { ...waitingRetry, attempt: 2 })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(urgentPushes).toHaveLength(1)

      // 账号恢复产出真实进度后复位；若同一长回合再次全部耗尽进入等待，会再次通知。
      proc.turnRetry = null
      proc.emit('assistant_text', { text: '已恢复继续执行', parentToolUseId: null })
      expect(session.currentTurn.quotaWaitNotified).toBe(false)
      proc.turnRetry = waitingRetry
      proc.emit('turn_retry', waitingRetry)
      await waitUntil(() => urgentPushes.length === 2)
      expect(urgentPushes).toEqual([[turnMsgId, ['ou_user']], [turnMsgId, ['ou_user']]])
    } finally {
      if (session.currentTurn) {
        session.stopFooterStatus(session.currentTurn)
        await cardkit.dispose(session.currentTurn.cardId)
      }
      session.dispose()
    }
  })

  test('unexpected process exit, cardless error result, cardRotationFailed, mid-turn error fallback, and senderless ask/permission all push urgent notifications', async () => {
    // 1. 进程在回合进行中异常退出（含 userOpenId 为空的唤醒轮，依靠快照保留的 lastUserOpenId）
    {
      const session = new Session('probe-exit', 'chat_id') as any
      const proc = new FakeAgentProc('claude', 'claude-session-1') as any
      session.proc = proc
      session.selectedProvider = 'claude'
      session.wireProc(proc)
      session.lastUserOpenId = 'ou_user'
      const turn = { ...turnState('card_crash'), messageId: 'om_crash_card', userOpenId: '', trigger: 'scheduled_wakeup' }
      session.currentTurn = turn
      cardkit.recordCardCreated(turn.cardId, 1)
      try {
        proc.alive = false
        proc.emit('exit', { code: 1, signal: null, expected: false, reason: 'OOM' })
        await waitUntil(() => urgentPushes.length === 1)
        expect(urgentPushes).toEqual([['om_crash_card', ['ou_user']]])
        expect(summaries('card_crash').at(-1)).toBe('⚠️ Claude 异常退出 (code=1, signal=null)：OOM（probe-exit）')
      } finally {
        await cardkit.dispose(turn.cardId)
        session.dispose()
      }
    }

    // 2. 无卡回合撞限额（如首轮尚未发 init 即返回 is_error result）
    urgentPushes.length = 0
    sentRawTexts.length = 0
    {
      const session = new Session('probe-cardless-err', 'chat_id') as any
      const proc = new FakeAgentProc('claude', null) as any
      session.proc = proc
      session.selectedProvider = 'claude'
      session.wireProc(proc)
      session.lastUserOpenId = 'ou_user'
      try {
        proc.lastResult = { is_error: true, subtype: 'error_during_execution' }
        proc.emit('result', { is_error: true, error: 'Rate limit exceeded' })
        await waitUntil(() => urgentPushes.length === 1)
        expect(sentRawTexts).toEqual(['⚠️ Claude Rate limit exceeded（probe-cardless-err）'])
        expect(urgentPushes).toEqual([['om_raw', ['ou_user']]])
      } finally {
        session.dispose()
      }
    }

    // 3. 中途续卡失败（cardRotationFailed = true）不屏蔽模型要求的通知
    urgentPushes.length = 0
    {
      const session = new Session('probe-rot-failed', 'chat_id') as any
      session.lastUserOpenId = 'ou_user'
      const turn = { ...turnState('card_rot_failed'), messageId: 'om_rot_failed', cardRotationFailed: true, agentNotice: '已完成' }
      const sendSpy = spyOn(feishu, 'sendCard').mockResolvedValue(null)
      try {
        await closeWith(session, turn)
        expect(urgentPushes).toEqual([['om_rot_failed', ['ou_user']]])
        expect(summaries('card_rot_failed').at(-1)).toBe('已完成（probe-rot-failed）')
      } finally {
        sendSpy.mockRestore()
        session.dispose()
      }
    }

    // 4. 中途有排队消息时撞限额（「用户已介入」），若后续排队消息开卡失败，补推刚关闭的错误卡
    urgentPushes.length = 0
    {
      const session = new Session('probe-midturn-err', 'chat_id') as any
      const proc = new FakeAgentProc('claude', 'claude-session-1') as any
      session.proc = proc
      session.selectedProvider = 'claude'
      session.wireProc(proc)
      proc.emit('init', { session_id: 'claude-session-1' })
      try {
        await session.onUserMessage('第一条', [], 'ou_user', 'om_1')
        await waitUntil(() => session.currentTurn !== null)
        const { messageId: errCardMsgId, cardId: errCardId } = session.currentTurn
        session.pendingMidTurnMsgs.push({ text: '第二条', wireText: '第二条', userOpenId: 'ou_user', msgId: 'om_2' })
        const sendSpy = spyOn(feishu, 'sendCard').mockResolvedValue(null)
        try {
          proc.lastResult = { is_error: true, subtype: 'error_during_execution' }
          proc.emit('result', { is_error: true, error: 'Quota exceeded' })
          await waitUntil(() => urgentPushes.length === 1)
          expect(urgentPushes).toEqual([[errCardMsgId, ['ou_user']]])
          expect(summaries(errCardId).at(-1)).toBe('⚠️ Claude Quota exceeded,用户已介入（probe-midturn-err）')

          // 这一轮本来就没有卡：错误以文字发出，同样补推。
          urgentPushes.length = 0
          sentRawTexts.length = 0
          session.lastUserOpenId = 'ou_user'
          session.pendingMidTurnMsgs.push({ text: '第三条', wireText: '第三条', userOpenId: 'ou_user', msgId: 'om_3' })
          proc.emit('result', { is_error: true, error: 'Quota exceeded' })
          await waitUntil(() => urgentPushes.length === 1)
          expect(sentRawTexts[0]).toBe('⚠️ Claude Quota exceeded,用户已介入（probe-midturn-err）')
          expect(urgentPushes).toEqual([['om_raw', ['ou_user']]])
        } finally {
          sendSpy.mockRestore()
        }
      } finally {
        session.dispose()
      }
    }

    // 5. 无发送者的唤醒轮触发提问（AskUserQuestion）与权限审批（can_use_tool）照常回退接收人发加急
    urgentPushes.length = 0
    {
      const session = new Session('probe-wakeup-ask-perm', 'chat_id') as any
      const proc = new FakeAgentProc('codex', 'codex-thread-1') as any
      session.proc = proc
      session.selectedProvider = 'codex'
      session.wireProc(proc)
      setLastUserMessageSender('ou_tail_user')
      const turn = { ...turnState('card_wakeup_perm'), messageId: 'om_wakeup_perm', userOpenId: '', trigger: 'scheduled_wakeup' }
      session.currentTurn = turn
      cardkit.recordCardCreated(turn.cardId, 2)
      try {
        proc.emit('tool_use', {
          id: 'ask_1',
          name: 'AskUserQuestion',
          input: { questions: [{ question: '是否继续部署？', header: '确认', options: [{ label: '继续', description: '立即部署' }] }] },
          parentToolUseId: null,
        })
        await waitUntil(() => urgentPushes.length === 1)
        expect(urgentPushes[0]).toEqual(['om_wakeup_perm', ['ou_tail_user']])
        expect(summaries('card_wakeup_perm').at(-1)).toBe('❓ 是否继续部署？（probe-wakeup-ask-perm）')

        proc.emit('tool_use', { id: 'bash_perm_1', name: 'Bash', input: { command: 'rm -rf dist' }, parentToolUseId: null })
        proc.emit('can_use_tool', { request_id: 'req_perm_1', tool_name: 'Bash', input: { command: 'rm -rf dist' }, tool_use_id: 'bash_perm_1' })
        await waitUntil(() => urgentPushes.length === 2)
        expect(urgentPushes[1]).toEqual(['om_wakeup_perm', ['ou_tail_user']])
        expect(summaries('card_wakeup_perm').at(-1)).toBe('🔐 等审批: Bash · rm -rf dist（probe-wakeup-ask-perm）')
      } finally {
        session.stopFooterStatus(turn)
        await cardkit.dispose(turn.cardId)
        session.dispose()
      }
    }

    // 6. 空闲时异常退出：还有等着结果的后台工作才推，推的那条文字写群名；没有就只在群里说明
    for (const waiting of [true, false]) {
      urgentPushes.length = 0
      sentTexts.length = 0
      const session = new Session('probe-idle-crash', 'chat_id') as any
      const proc = new FakeAgentProc('claude', 'claude-session-1') as any
      session.proc = proc
      session.selectedProvider = 'claude'
      session.wireProc(proc)
      session.lastUserOpenId = 'ou_user'
      try {
        if (waiting) {
          proc.emit('bg_task_started', { task_id: 'build', description: '编译', task_type: 'local_bash' })
          proc.emit('bg_task_updated', { task_id: 'build', patch: { is_backgrounded: true } })
        }
        proc.alive = false
        proc.emit('exit', { code: 1, signal: null, expected: false })
        await waitUntil(() => sentTexts.length === 1 && urgentPushes.length === Number(waiting))
        expect(sentTexts).toEqual([
          `⚠️ Claude 异常退出 (code=1, signal=null)。发消息会开始新对话。${waiting ? '（probe-idle-crash）' : ''}`,
        ])
        expect(urgentPushes).toEqual(waiting ? [['om_text', ['ou_user']]] : [])
      } finally {
        session.dispose()
      }
    }
  })

  test('Claude Monitor (local_bash) is a standing task, parallel foreground Bash stays off the card, and a custom async subagent runs on until its report', async () => {
    urgentPushes.length = 0
    const session = new Session('probe-claude-real-bg', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1') as any
    session.proc = proc
    session.selectedProvider = 'claude'
    session.wireProc(proc)
    proc.emit('init', { session_id: 'claude-session-1' })
    try {
      // Turn 1: Parallel foreground Bash (is_backgrounded: false) + Monitor tool (task_type: local_bash)
      await session.onUserMessage('启动监控并检查状态', [], 'ou_user', 'om_u1')
      await waitUntil(() => session.currentTurn !== null)
      proc.emit('init', { session_id: 'claude-session-1' })

      proc.emit('tool_use', { id: 'tu_bash_1', name: 'Bash', input: { command: '# desc: 检查\ngit status' }, parentToolUseId: null })
      proc.emit('bg_task_started', {
        task_id: 'b_fg_1', tool_use_id: 'tu_bash_1', task_type: 'local_bash',
        description: '检查', is_backgrounded: false,
      })
      // Parallel second tool advances main thread while first foreground Bash is still running
      proc.emit('tool_use', { id: 'tu_mon_1', name: 'Monitor', input: { command: 'watch_logs', timeout_ms: 1_800_000 }, parentToolUseId: null })
      proc.emit('bg_task_started', {
        task_id: 'b_mon_1', tool_use_id: 'tu_mon_1', task_type: 'local_bash',
        description: '监控渲染进度', is_backgrounded: true,
      })
      proc.emit('bg_task_settled', { task_id: 'b_fg_1', tool_use_id: 'tu_bash_1', status: 'completed' })
      proc.emit('tool_result', { tool_use_id: 'tu_bash_1', content: 'clean', is_error: false, parentToolUseId: null })
      proc.emit('tool_result', { tool_use_id: 'tu_mon_1', content: 'Monitor started', is_error: false, parentToolUseId: null })
      proc.emit('assistant_text', { text: '监控已启动。', parentToolUseId: null })
      proc.emit('assistant_block_stop', { parentToolUseId: null })
      proc.emit('result', {})
      await waitUntil(() => session.currentTurn === null && session.turnCloseInflight.size === 0)
      expect(session.backgroundTasks).toMatchObject([{ id: 'b_mon_1', type: 'monitor', daemon: true, status: 'running' }])

      // Turn 2: Custom background Agent (no run_in_background in input, SDK reports is_backgrounded: true)
      await session.onUserMessage('派异步工人制作角色', [], 'ou_user', 'om_u2')
      await waitUntil(() => session.currentTurn !== null)
      proc.emit('init', { session_id: 'claude-session-1' })
      proc.emit('tool_use', {
        id: 'tu_agent_1', name: 'Agent',
        input: { subagent_type: 'monster-worker', description: '制作野猪怪', prompt: 'build boar' },
        parentToolUseId: null,
      })
      proc.emit('bg_task_started', {
        task_id: 'a_worker_1', tool_use_id: 'tu_agent_1', task_type: 'local_agent',
        subagent_type: 'monster-worker', description: '制作野猪怪', is_backgrounded: true,
      })
      proc.emit('tool_result', { tool_use_id: 'tu_agent_1', content: 'Async agent launched', is_error: false, parentToolUseId: null })
      proc.emit('result', {})
      await waitUntil(() => session.currentTurn === null && session.turnCloseInflight.size === 0)
      // Custom async subagent must NOT be falsely settled at parent turn end.
      expect(session.backgroundTasks.find((t: any) => t.id === 'a_worker_1')?.status).toBe('running')

      // Custom async subagent finishes -> SDK starts bg_task_resume turn -> the tagged final report pushes.
      proc.emit('bg_task_settled', { task_id: 'a_worker_1', tool_use_id: 'tu_agent_1', status: 'completed', summary: '野猪怪完成' })
      expect(session.bgResumePending).toBe('completed')
      proc.emit('init', { session_id: 'claude-session-1' })
      await waitUntil(() => session.currentTurn !== null)
      const resumeMsgId = session.currentTurn.messageId
      expect(session.currentTurn.trigger).toBe('bg_task_resume')
      expect(urgentPushes).toEqual([])
      proc.emit('assistant_text', { text: '角色已验收完毕。\n[[notice: 角色已验收]]', parentToolUseId: null })
      proc.emit('assistant_block_stop', { parentToolUseId: null })
      proc.emit('result', {})
      await waitUntil(() => session.currentTurn === null && session.turnCloseInflight.size === 0)
      expect(urgentPushes).toEqual([[resumeMsgId, ['ou_user']]])
    } finally {
      session.dispose()
    }
  })

  test('autonomous Claude turns (<agent-message>, <cross-session-message>, Monitor event) without bg_task_settled open a resume card, deliver >30 MiB files and push urgentApp', async () => {
    urgentPushes.length = 0
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-autonomous-claude-'))
    const bigZip = join(dir, 'bundle.zip')
    const fd = openSync(bigZip, 'w')
    try { ftruncateSync(fd, feishu.MAX_UPLOAD_BYTES + 4096) } finally { closeSync(fd) }

    const session = new Session('probe-claude-autonomous', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-auto') as any
    session.proc = proc
    session.selectedProvider = 'claude'
    session.lastUserOpenId = 'ou_user'
    const deliveredToDrive: string[] = []
    session.createFileDeliveryForTurn = () => ({
      add: (path: string) => deliveredToDrive.push(path),
      finish: async () => [...deliveredToDrive],
      cancel: () => false,
    })
    session.wireProc(proc)
    try {
      // Bare boot init with no activity opens NO card
      proc.emit('init', { session_id: 'claude-session-auto' })
      expect(session.currentTurn).toBeNull()
      expect(session.openingTurn).toBe(false)

      // Later autonomous <agent-message> / <cross-session-message> turn starts without bg_task_settled:
      // init -> thinking_progress -> tool_use -> assistant_text with [[send: bigZip]] -> result
      proc.emit('init', { session_id: 'claude-session-auto' })
      expect(session.currentTurn).toBeNull()
      proc.emit('thinking_progress', { estimatedTokens: 120 })
      expect(session.openingTurn).toBe(true)
      proc.emit('tool_use', { id: 'tu_auto_1', name: 'Bash', input: { command: '# desc: 打包\nls' }, parentToolUseId: null })
      proc.emit('tool_result', { tool_use_id: 'tu_auto_1', content: 'ok', is_error: false, parentToolUseId: null })
      proc.emit('assistant_text', { text: `打包完成，立即交付：\n[[send: ${bigZip}]]\n[[notice: 安装包已交付]]`, parentToolUseId: null })
      proc.emit('assistant_block_stop', { parentToolUseId: null })
      await waitUntil(() => session.currentTurn !== null)
      const autoCardMsgId = session.currentTurn.messageId
      expect(session.currentTurn.trigger).toBe('bg_task_resume')
      expect(deliveredToDrive).toEqual([bigZip])

      proc.emit('result', {})
      await waitUntil(() => session.currentTurn === null && session.turnCloseInflight.size === 0)
      expect(urgentPushes).toEqual([[autoCardMsgId, ['ou_user']]])
      expect(sentTexts.some(text => text.includes('当前没有可关联的交付轮次'))).toBe(false)
    } finally {
      session.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Claude safety refusal notices', () => {
  const fallback = {
    kind: 'fallback' as const, scope: 'session' as const, originalModel: 'claude-opus-5-5',
    fallbackModel: 'claude-opus-4-8', category: 'cyber', explanation: 'Cyber safeguards flagged this message.',
    uuid: 'notice-1', retracted: [] as string[],
  }

  function wired(name: string) {
    const session = new Session(name, 'chat_id') as any
    session.selectedProvider = 'claude'
    const proc = new FakeAgentProc('claude', 'claude-session') as any
    session.proc = proc
    session.wireProc(proc)
    return { session, proc }
  }

  test('a session fallback sends its own card and the running turn footer shows the fallback model', async () => {
    const { session, proc } = wired('refusal-session')
    const turn = turnState('card_refusal')
    turn.provider = 'claude'; turn.model = 'claude-opus-5-5'; turn.effort = 'max'
    session.currentTurn = turn
    try {
      proc.emit('model_refusal', fallback)
      await waitUntil(() => sentCards.length === 1)
      const card = sentCards[0] as any
      expect(card.header.title.content).toBe('⚠️ 安全拦截 · 已降级为 Opus 4.8')
      expect(JSON.stringify(card)).toContain('Claude Code 已改由 Opus 4.8 接着回答')
      expect(turn.model).toBe('claude-opus-4-8')
      expect(session.modelLine()).toBe('claude · claude-opus-4-8/max')
      expect(sentRawTexts).toEqual([])
    } finally { session.dispose() }
  })

  test('local fallbacks alert once per turn and model pair; a refusal without a fallback always alerts', async () => {
    const { session, proc } = wired('refusal-local')
    const turn = turnState('card_refusal_local')
    turn.provider = 'claude'; turn.model = 'claude-opus-5-5'
    session.currentTurn = turn
    try {
      const local = { ...fallback, scope: 'local' as const }
      proc.emit('model_refusal', local)
      proc.emit('model_refusal', local)
      proc.emit('model_refusal', { ...local, fallbackModel: 'claude-sonnet-5-5' })
      proc.emit('model_refusal', { kind: 'no_fallback', scope: 'session', originalModel: 'claude-opus-5-5',
        fallbackModel: null, category: null, explanation: null, uuid: 'notice-stop', retracted: [] })
      await waitUntil(() => sentCards.length === 3)
      await new Promise(resolve => setTimeout(resolve, 5))
      expect(sentCards.map((card: any) => card.header.title.content)).toEqual([
        '⚠️ 安全拦截 · 子 Agent 改用 Opus 4.8',
        '⚠️ 安全拦截 · 子 Agent 改用 Sonnet 5.5',
        '⚠️ 安全拦截 · 本轮已终止',
      ])
      // Neither a local fallback nor a terminated turn changes the session's model.
      expect(turn.model).toBe('claude-opus-5-5')
    } finally { session.dispose() }
  })

  test('a failed card send falls back to the same notice as text with the Feishu diagnosis', async () => {
    const { session, proc } = wired('refusal-text-fallback')
    const send = spyOn(feishu, 'sendCard').mockImplementation(async (_chatId, _card, onFailure) => {
      onFailure?.(Object.assign(new Error('card rejected'), { code: 230099 }))
      return null
    })
    try {
      proc.emit('model_refusal', fallback)
      await waitUntil(() => sentRawTexts.length === 1)
      expect(sentRawTexts[0]).toStartWith('⚠️ 安全拦截 · 已降级为 Opus 4.8\nOpus 5.5 的安全分类器拦下了本轮回复（类别 cyber）')
      expect(sentRawTexts[0]).toContain('（提醒卡发送失败，改发文字：code=230099')
    } finally {
      send.mockRestore()
      session.dispose()
    }
  })

  test('reselecting the saved model after a session fallback really switches the live process back', async () => {
    buildTokenSourcesFromConfig()
    const glm = getTokenSource('glm')!
    glm.enabled = true
    glm.models = [{ model: 'GLM-5.2', display: 'GLM-5.2', efforts: ['max'], defaultEffort: 'max' }]
    glm.defaultModel = 'GLM-5.2'
    glm.modelCatalogState = { status: 'ready', updatedAt: 1 }
    const session = new Session('refusal-reselect', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-1', 'glm') as any
    session.proc = proc
    session.selectedProvider = 'claude'
    session.selectedTokenSourceId = 'glm'
    session.selectedModel = 'GLM-5.2'
    session.selectedEffort = 'max'
    proc.refusalFallback = { originalModel: 'GLM-5.2', fallbackModel: 'GLM-4.7' }
    session.modelPanels.set('panel-glm', { models: [{
      provider: 'claude', sourceId: 'glm', model: 'GLM-5.2', displayName: 'GLM-5.2',
      efforts: [{ effort: 'max', isDefault: true, selected: true }],
    }] })
    try {
      const result = await session.onModelEffortSelect('GLM-5.2', 'max', 'panel-glm', 'ou_user', 'claude')
      expect(result.ok).toBe(true)
      expect(result.message).not.toContain('当前已是')
      expect(proc.setModelSettingsCalls).toHaveLength(1)
      expect(proc.setModelSettingsCalls[0]![1]).toBe('max')
      expect(proc.killCalls).toBe(0)
      expect(session.proc).toBe(proc)
      // Without a fallback the same reselection stays a no-op.
      proc.refusalFallback = null
      session.modelPanels.set('panel-glm-again', { models: [{
        provider: 'claude', sourceId: 'glm', model: 'GLM-5.2', displayName: 'GLM-5.2',
        efforts: [{ effort: 'max', isDefault: true, selected: true }],
      }] })
      const again = await session.onModelEffortSelect('GLM-5.2', 'max', 'panel-glm-again', 'ou_user', 'claude')
      expect(again.message).toContain('当前已是')
      expect(proc.setModelSettingsCalls).toHaveLength(1)
    } finally {
      session.dispose()
      resetTokenSourceRegistry()
    }
  })

  test('reselecting while a turn is running still switches back, effective from the next turn', async () => {
    buildTokenSourcesFromConfig()
    const glm = getTokenSource('glm')!
    glm.enabled = true
    glm.models = [{ model: 'GLM-5.2', display: 'GLM-5.2', efforts: ['max'], defaultEffort: 'max' }]
    glm.defaultModel = 'GLM-5.2'
    glm.modelCatalogState = { status: 'ready', updatedAt: 1 }
    const session = new Session('refusal-reselect-busy', 'chat_id') as any
    const proc = new FakeAgentProc('claude', 'claude-session-busy', 'glm') as any
    session.proc = proc
    session.selectedProvider = 'claude'; session.selectedTokenSourceId = 'glm'
    session.selectedModel = 'GLM-5.2'; session.selectedEffort = 'max'
    session.currentTurn = turnState('card_refusal_busy')
    proc.refusalFallback = { originalModel: 'GLM-5.2', fallbackModel: 'GLM-4.7' }
    session.modelPanels.set('panel-busy', { models: [{
      provider: 'claude', sourceId: 'glm', model: 'GLM-5.2', displayName: 'GLM-5.2',
      efforts: [{ effort: 'max', isDefault: true, selected: true }],
    }] })
    try {
      const result = await session.onModelEffortSelect('GLM-5.2', 'max', 'panel-busy', 'ou_user', 'claude')
      expect(result.ok).toBe(true)
      expect(proc.setModelSettingsCalls).toHaveLength(1)
      expect(JSON.stringify(result.card)).toContain('当前 turn 不变')
    } finally {
      session.currentTurn = null
      session.dispose()
      resetTokenSourceRegistry()
    }
  })

  test('a notice arriving while an input batch waits survives stop', async () => {
    const { session, proc } = wired('refusal-steering-stop')
    session.initCount = 1; session.turnCounter = 1; session.status = 'working'
    const turn = turnState('card_refusal_steering')
    turn.provider = 'claude'; turn.model = 'claude-opus-5-5'
    session.currentTurn = turn
    cardkit.recordCardCreated(turn.cardId, 2)
    proc.steerUserText = async () => true
    try {
      await session.onUserMessage('waiting input', [], 'ou_user', 'om_waiting')
      await session.steeringSend
      proc.emit('user_input_consumed', { inputId: [...session.submittedSteering.keys()][0] })
      expect(session.steeringBoundary.collecting).toBe(true)
      proc.emit('model_refusal', fallback)
      // The fallback already applies to this turn even though output events are buffered.
      expect(turn.model).toBe('claude-opus-4-8')
      await session.runCommand('stop')
      expect(session.steeringBoundary).toBeNull()
      await waitUntil(() => sentCards.length === 1)
      expect((sentCards[0] as any).header.title.content).toBe('⚠️ 安全拦截 · 已降级为 Opus 4.8')
    } finally { session.dispose() }
  })

  test('a later fallback that retracts the earlier notice rewrites that card instead of adding one', async () => {
    const { session, proc } = wired('refusal-superseded')
    const turn = turnState('card_refusal_superseded')
    turn.provider = 'claude'; turn.model = 'claude-opus-5-5'
    session.currentTurn = turn
    try {
      proc.emit('model_refusal', fallback)
      await waitUntil(() => sentCards.length === 1)
      proc.emit('model_refusal', { ...fallback, fallbackModel: 'claude-sonnet-5-5[1m]', uuid: 'notice-2',
        retracted: ['partial-1', 'notice-1'] })
      await waitUntil(() => updatedCards.length === 1)
      expect(sentCards).toHaveLength(1)
      expect(updatedCards[0]![0]).toBe('om_status_1')
      expect((updatedCards[0]![1] as any).header.title.content).toBe('⚠️ 安全拦截 · 已降级为 Sonnet 5.5')
      // Same display form as the rest of the footer: no [1m] accounting suffix.
      expect(turn.model).toBe('claude-sonnet-5-5')
      // A third notice retracting the second still lands on the same card.
      proc.emit('model_refusal', { ...fallback, fallbackModel: 'claude-haiku-5-5', uuid: 'notice-3', retracted: ['notice-2'] })
      await waitUntil(() => updatedCards.length === 2)
      expect(updatedCards[1]![0]).toBe('om_status_1')
      expect(sentCards).toHaveLength(1)
    } finally { session.dispose() }
  })

  test('if rewriting the earlier card fails, the newer notice is still sent', async () => {
    const { session, proc } = wired('refusal-superseded-fallback')
    setUpdateCardHandler(async () => { throw new Error('message.patch rejected') })
    try {
      proc.emit('model_refusal', fallback)
      await waitUntil(() => sentCards.length === 1)
      proc.emit('model_refusal', { ...fallback, fallbackModel: 'claude-sonnet-5-5', uuid: 'notice-2', retracted: ['notice-1'] })
      await waitUntil(() => sentCards.length === 2)
      expect((sentCards[1] as any).header.title.content).toBe('⚠️ 安全拦截 · 已降级为 Sonnet 5.5')
    } finally {
      setUpdateCardHandler(null)
      session.dispose()
    }
  })
})

describe('Session with Antigravity CLI', () => {
  const agyRoot = mkdtempSync(join(tmpdir(), 'lodestar-session-agy-'))
  afterAll(() => rmSync(agyRoot, { recursive: true, force: true }))

  const acpText = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  const acpTool = (id: string, name: string, input: object) =>
    ({ sessionUpdate: 'tool_call', toolCallId: id, name, args: input, rawInput: input, status: 'in_progress', kind: 'execute', title: name })
  const acpToolDone = (id: string, name: string, input: object, output: string) =>
    ({ sessionUpdate: 'tool_call_update', toolCallId: id, name, args: input, rawInput: input, status: 'completed', kind: 'execute', title: name,
      rawOutput: { output }, content: [{ type: 'content', content: { type: 'text', text: output } }] })
  const textOf = (blocks: any[]) => blocks.filter(block => block.type === 'text').map(block => block.text).join('')

  /** 场景要引用自己的目录（fakeAgyCase 会创建它）。agy 报告的会话目录是真实路径。`timing` 覆盖 AgyProcess 的时序。 */
  async function realAgySession(name: string, spec: (dir: string, realDir: string) => object, timing: Record<string, number> = {}) {
    const { AgyProcess } = await import('./agy-process')
    const { fakeAgyCase, writeFakeAgy } = await import('./agy-test-fake')
    const command = writeFakeAgy(agyRoot)
    const fake = fakeAgyCase(agyRoot, name, spec(join(agyRoot, name), join(realpathSync(agyRoot), name)))
    const source = {
      id: 'agy', kind: 'agy', agent: 'agy' as const, display: 'Antigravity', enabled: true, agyCommand: command,
      models: [{ model: 'gemini-4-neon', display: 'Gemini 4 Neon', efforts: ['xhigh'], defaultEffort: 'xhigh',
        effortModelIds: { xhigh: 'gemini-4-neon-xhigh' } }],
      defaultModel: 'gemini-4-neon', modelCatalogState: { status: 'ready' as const, updatedAt: 1 },
      // 列会话用的环境与 AgyProcess 同源：来源的 spawnEnv 带上假 agy 的场景。
      spawnEnv: (env: Record<string, string | undefined>) => ({ ...env, ...fake.env }), resolveSpawnModel: (model: string) => model,
      refreshModels: async () => {}, readUsage: async () => ({ state: 'not_applicable' as const, windows: [] }),
    }
    const session = new Session(name, 'chat_id') as any
    Object.defineProperty(session, 'workDir', { value: fake.dir })
    session.selectedProvider = 'agy'
    session.selectedTokenSourceId = 'agy'
    session.selectedModel = 'gemini-4-neon'
    session.selectedEffort = 'xhigh'
    session.currentTokenSource = () => source
    session.spawnAgent = (resumeRef?: any, explicitLaunch?: any) => new AgyProcess({
      workDir: fake.dir, tokenSourceId: 'agy', command, model: 'gemini-4-neon', effort: 'xhigh', modelSlug: 'gemini-4-neon-xhigh',
      resolveModelSlug: () => 'gemini-4-neon-xhigh', developerInstructions: session.spawnDeveloperInstructions(),
      launch: explicitLaunch ?? (resumeRef ? { kind: 'resume', source: resumeRef } : { kind: 'fresh' }),
      hostEnv: fake.env, timing: { interruptGraceMs: 1_500, stopGraceMs: 300, closeAfterExitMs: 200, ...timing },
    })
    const prompts = () => fake.log().filter(entry => entry.type === 'acp-prompt').map(entry => textOf(entry.prompt!))
    // 会话进程（带 --dangerously-skip-permissions）；rs 列会话另起的 `agy acp` 不算。
    const spawns = () => fake.log().filter(entry => entry.type === 'acp' && entry.argv!.includes('--dangerously-skip-permissions'))
    const requests = (method: string) => fake.log().filter(entry => entry.type === 'acp-message' && entry.message.method === method)
      .map(entry => entry.message)
    const idle = () => session.status === 'idle' && session.currentTurn === null && session.turnCloseInflight.size === 0
    return { session, fake, prompts, spawns, requests, idle }
  }

  test('drives a real AgyProcess over ACP end to end: cold start, streamed reply, a tool turn, stop keeps the process, then continue in it', async () => {
    const { session, fake, prompts, spawns, requests, idle } = await realAgySession('e2e', () => ({ acp: { newSessionId: 'conv-e2e', prompts: [
      { events: [acpText('正在'), acpText('检查。')] },
      { events: [acpTool('call_ls', 'run_command', { CommandLine: '# desc: 列出文件\nls' }),
        acpToolDone('call_ls', 'run_command', { CommandLine: '# desc: 列出文件\nls' }, 'a.txt\n'), acpText('目录里有 a.txt。')] },
      { events: [{ waitForCancel: true }] },
      { events: [acpText('继续完成。')] },
    ] } }))
    const cardWrites = () => JSON.stringify(calls)
    try {
      await session.onUserMessage('看看项目', [], 'ou_user', 'om_agy_1')
      await waitUntil(() => idle() && prompts().length === 1, 10_000)
      expect(session.proc.provider).toBe('agy')
      expect(session.proc.sessionId).toBe('conv-e2e')
      expect(boundResumes).toContainEqual([session.sessionName, 'conv-e2e', 'agy'])
      // 宿主约定经 ACP 系统提示追加下发；第一条消息就是用户的话（agy 以它作会话标题）。
      expect(prompts()[0]).toBe('看看项目')
      expect(requests('session/new')[0].params._meta.antigravity.systemPrompt.append).toBe(session.spawnDeveloperInstructions().trim())
      expect(cardWrites()).toContain('正在检查。')
      expect(cardWrites()).toContain('agy · gemini-4-neon/xhigh')

      await session.onUserMessage('列一下文件', [], 'ou_user', 'om_agy_2')
      await waitUntil(() => idle() && prompts().length === 2, 10_000)
      expect(prompts()[1]).toBe('列一下文件')
      expect(cardWrites()).toContain('列出文件')
      expect(cardWrites()).toContain('目录里有 a.txt。')

      await session.onUserMessage('跑个很久的任务', [], 'ou_user', 'om_agy_3')
      await waitUntil(() => prompts().length === 3 && session.currentTurn !== null, 10_000)
      expect(await session.runCommand('stop', 'ou_user')).toBe(true)
      await waitUntil(() => fake.log().some(entry => entry.type === 'acp-cancel'), 10_000)
      await waitUntil(() => idle() && session.userInterrupted === false, 10_000)
      expect(cardWrites()).toContain('🛑 打断')

      await session.onUserMessage('继续', [], 'ou_user', 'om_agy_4')
      await waitUntil(() => idle() && prompts().length === 4, 10_000)
      expect(cardWrites()).toContain('继续完成。')
      // session/cancel 只结束本轮：同一个进程接着用。
      expect(spawns()).toHaveLength(1)
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('after hi agy is initialized but no agy conversation exists yet: the first message opens it, gets its own card and publishes the session id', async () => {
    const { session, prompts, requests, idle } = await realAgySession('agy-hi', () => ({ acp: { newSessionId: 'conv-hi', prompts: [
      { events: [{ delayMs: 50 }, acpText('你好，已就绪。')] },
    ] } }))
    try {
      expect(await session.start({ announce: false })).toBe(true)
      expect(session.initCount).toBe(1)
      // 没收到消息的启动不在 agy 历史里留下空会话；会话 ID 也还没有（不能当续接点）。
      expect(requests('session/new')).toEqual([])
      expect(session.proc.sessionId).toBeNull()
      await session.onUserMessage('你好', [], 'ou_user', 'om_agy_hi')
      await waitUntil(() => idle() && prompts().length === 1 && JSON.stringify(calls).includes('你好，已就绪。'), 10_000)
      expect(sentCards).toHaveLength(1)
      expect(JSON.stringify(sentCards[0])).toContain('你好')
      expect(session.proc.sessionId).toBe('conv-hi')
      expect(requests('session/new')).toHaveLength(1)
      expect(session.pendingUserMessageCount).toBe(0)
      expect(boundResumes).toContainEqual([session.sessionName, 'conv-hi', 'agy'])
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('a message sent while a turn runs is steered into it: agy takes it, the card switches to 📥 追加, and nothing is left unconfirmed', async () => {
    const { session, prompts, spawns, idle } = await realAgySession('agy-steer', () => ({ acp: { prompts: [
      { events: [acpText('先看看。'), acpTool('call_t', 'run_command', { CommandLine: 'sleep 5' }), { waitForSteer: true },
        acpToolDone('call_t', 'run_command', { CommandLine: 'sleep 5' }, 'done\n'), acpText('已按补充处理。')] },
      { events: [acpText('测试也跑了。')] },
    ] } }))
    try {
      await session.onUserMessage('跑任务', [], 'ou_user', 'om_agy_run')
      await waitUntil(() => prompts().length === 1 && JSON.stringify(calls).includes('sleep 5'), 10_000)
      await session.onUserMessage('补充：顺便跑一下测试', [], 'ou_user', 'om_agy_followup')
      await waitUntil(() => idle() && prompts().length === 2 && JSON.stringify(calls).includes('测试也跑了。'), 10_000)
      expect(prompts()[1]).toBe(noted('补充：顺便跑一下测试'))
      const written = JSON.stringify(calls) + JSON.stringify(sentCards)
      expect(written).toContain('📥 追加')
      expect(written).toContain('已按补充处理。')
      expect(sentRawTexts.some(text => text.includes('缺少原生处理位置确认'))).toBe(false)
      expect(session.pendingMidTurnMsgs).toEqual([])
      expect(spawns()).toHaveLength(1)
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('a steer agy rejects is reported once as not delivered (and not resent), released, and never warned about as unconfirmed', async () => {
    const { session, prompts, idle } = await realAgySession('agy-steer-rejected', () => ({ acp: { prompts: [
      { events: [acpText('处理中。'), { waitForSteer: true }, acpText('完成。')] },
      { reject: { code: -32602, message: 'invalid prompt content' } },
    ] } }))
    try {
      await session.onUserMessage('跑任务', [], 'ou_user', 'om_agy_rejected_1')
      await waitUntil(() => prompts().length === 1 && JSON.stringify(calls).includes('处理中。'), 10_000)
      await session.onUserMessage('补充', [], 'ou_user', 'om_agy_rejected_2')
      await waitUntil(() => idle() && JSON.stringify(calls).includes('完成。'), 10_000)
      const warnings = sentRawTexts.filter(text => text.includes('追加消息'))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toStartWith('⚠️ Antigravity 追加消息未送达，未自动重发：')
      expect(warnings[0]).toContain('invalid prompt content (code -32602)')
      expect(sentRawTexts.some(text => text.includes('缺少原生处理位置确认'))).toBe(false)
      expect(session.submittedSteering.size).toBe(0)
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('an answer the agy question form cannot carry is declined: the panel turns ❌ with the reason instead of ✅, and the turn goes on', async () => {
    const optionsOnly = { type: 'object', properties: { q1: { type: 'string', title: '选哪个？', oneOf: [{ const: '1', title: '甲' }, { const: '2', title: '乙' }] } } }
    const { session, fake, idle } = await realAgySession('agy-ask-declined', () => ({ acp: { prompts: [{ events: [
      { request: { method: 'elicitation/create', params: { toolCallId: 'call_q', mode: 'form', message: 'q', requestedSchema: optionsOnly } } },
      acpText('没有收到回答，按默认继续。'),
    ] }] } }))
    try {
      await session.onUserMessage('问我一个问题', [], 'ou_user', 'om_agy_ask')
      await waitUntil(() => session.hasPendingAsk(), 10_000)
      await session.onAskMessageAnswer('丙', 'ou_user', 'om_agy_answer')
      await waitUntil(() => idle() && JSON.stringify(calls).includes('没有收到回答，按默认继续。'), 10_000)
      const answers = fake.log().filter(entry => entry.type === 'acp-answer').map(entry => entry.message.result)
      expect(answers).toEqual([{ action: 'decline' }])
      const written = JSON.stringify(calls)
      expect(written).toContain('❌ 回答未送达 · 1/1')
      expect(written).not.toContain('已回答 · 1/1')
      expect(sentRawTexts).toContain('⚠️ Antigravity 回答未送达，已拒绝该提问：「选哪个？」只能从选项中选择，没有自由回答：丙')
      expect(addedReactions.some(([messageId]) => messageId === 'om_agy_answer')).toBe(false)
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('🧠 for Antigravity is the plain share of the real context window reported by usage_update (no Codex baseline)', async () => {
    const { session, prompts, idle } = await realAgySession('agy-context', () => ({ acp: { prompts: [
      { events: [acpText('看完了。'), { sessionUpdate: 'usage_update', used: 100_000, size: 1_048_576 }] },
    ] } }))
    try {
      await session.onUserMessage('看看', [], 'ou_user', 'om_agy_context')
      await waitUntil(() => idle() && prompts().length === 1 && JSON.stringify(calls).includes('🧠'), 10_000)
      // 100K / 1M：纯除法是 10%；扣 Codex 的 12K 基线会变成 8%。
      expect(JSON.stringify(calls)).toContain('🧠 10% · 100K/1M')
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('a daemon restart restores the saved conversation with session/resume and the continuation runs in it', async () => {
    const { session, fake, prompts, requests, idle } = await realAgySession('agy-restore', () => ({ acp: { prompts: [
      { events: [acpText('续接完成。')] },
    ] } }))
    session.lastSessionRef = { provider: 'agy', sessionId: 'conv-saved', cwd: fake.dir }
    session.lastSessionId = 'conv-saved'
    try {
      expect(await session.restoreAfterDaemonRestart()).toBe(true)
      expect(session.status).toBe('idle')
      expect(session.proc.sessionId).toBe('conv-saved')
      expect(requests('session/resume')[0].params.sessionId).toBe('conv-saved')
      await session.continueAfterDaemonRestart()
      await waitUntil(() => idle() && prompts().length === 1 && JSON.stringify(calls).includes('续接完成。'), 10_000)
      expect(prompts()[0]).toContain('[宿主重启自动续接]')
      expect(boundResumes).toContainEqual([session.sessionName, 'conv-saved', 'agy'])
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('a model chosen while agy runs is saved only after agy takes it: a rejected one is not saved and restart resumes on the confirmed model', async () => {
    const { session, fake, prompts, spawns, requests, idle } = await realAgySession('agy-model-mid-turn', () => ({ acp: {
      newSessionId: 'conv-model', badModels: ['typo-model-xhigh'],
      prompts: [{ events: [acpText('处理中。'), { delayMs: 500 }, acpText('完成。')] }],
    } }))
    const { AgyProcess } = await import('./agy-process')
    const source = session.currentTokenSource()
    // 进程按会话保存的选择启动（restart 用的就是它）；补录的 typo-model 在目录里，agy 却不认。
    session.spawnAgent = (resumeRef?: any, explicitLaunch?: any) => new AgyProcess({
      workDir: fake.dir, tokenSourceId: 'agy', command: source.agyCommand, model: session.selectedModel,
      effort: session.selectedEffort, modelSlug: `${session.selectedModel}-${session.selectedEffort}`,
      resolveModelSlug: (model: string, effort: string) => `${model}-${effort}`,
      launch: explicitLaunch ?? (resumeRef ? { kind: 'resume', source: resumeRef } : { kind: 'fresh' }),
      hostEnv: fake.env, timing: { interruptGraceMs: 1_500, stopGraceMs: 300, closeAfterExitMs: 200 },
    })
    session.modelPanels.set('agy-models', { models: [{ provider: 'agy', sourceId: 'agy', model: 'typo-model',
      displayName: 'typo-model', efforts: [{ effort: 'xhigh' }] }] })
    const save = spyOn(feishu, 'bindSessionModelChecked')
    const setModel = () => requests('session/set_model').map(message => message.params.modelId)
    try {
      await session.onUserMessage('跑任务', [], 'ou_user', 'om_agy_model_1')
      await waitUntil(() => prompts().length === 1 && session.currentTurn !== null, 10_000)
      const result = await session.onModelEffortSelect('typo-model', 'xhigh', 'agy-models', '', 'agy')
      // 本轮结束后才下发，agy 拒绝：选择不保存，进程留在确认过的模型上。
      expect(result.ok).toBe(false)
      expect(result.message).toContain('Unknown model ID: typo-model-xhigh')
      expect(result.message).toContain('本次完整设置未保存')
      expect(save.mock.calls.some(call => call[2] === 'typo-model')).toBe(false)
      expect(session.selectedModel).toBe('gemini-4-neon')
      expect(session.proc.lastModel).toBe('gemini-4-neon')
      expect(setModel()).toEqual(['gemini-4-neon-xhigh', 'typo-model-xhigh'])
      await waitUntil(() => idle(), 10_000)
      expect(await session.restart(true, { announce: false })).toBe(true)
      expect(spawns()).toHaveLength(2)
      expect(requests('session/resume')[0].params.sessionId).toBe('conv-model')
      expect(setModel()).toEqual(['gemini-4-neon-xhigh', 'typo-model-xhigh', 'gemini-4-neon-xhigh'])
      expect(session.proc.isAlive()).toBe(true)
      expect(session.proc.sessionId).toBe('conv-model')
    } finally {
      save.mockRestore()
      await session.stop('测试收尾', { announce: false })
    }
  }, 20_000)

  test('a catalog model chosen while agy runs is saved at once and holds no message; it goes out right before the next turn', async () => {
    const { session, fake, prompts, requests, idle } = await realAgySession('agy-model-catalog-mid-turn', () => ({ acp: {
      newSessionId: 'conv-catalog',
      prompts: [{ events: [acpText('处理中。'), { waitForSteer: true }, acpText('已按补充处理。')] }, {}, { events: [acpText('换模型后回答。')] }],
    } }))
    const { AgyProcess } = await import('./agy-process')
    const source = session.currentTokenSource()
    session.spawnAgent = (resumeRef?: any, explicitLaunch?: any) => new AgyProcess({
      workDir: fake.dir, tokenSourceId: 'agy', command: source.agyCommand, model: session.selectedModel,
      effort: session.selectedEffort, modelSlug: `${session.selectedModel}-${session.selectedEffort}`,
      resolveModelSlug: (model: string, effort: string) => `${model}-${effort}`,
      // gemini-4-carbon/low 是 agy models 列出的目录项（来源的 effortModelIds 里有它）。
      isCatalogModel: (model: string) => model === 'gemini-4-carbon',
      launch: explicitLaunch ?? (resumeRef ? { kind: 'resume', source: resumeRef } : { kind: 'fresh' }),
      hostEnv: fake.env, timing: { interruptGraceMs: 1_500, stopGraceMs: 300, closeAfterExitMs: 200 },
    })
    session.modelPanels.set('agy-models', { models: [{ provider: 'agy', sourceId: 'agy', model: 'gemini-4-carbon',
      displayName: 'Gemini 4 Carbon', efforts: [{ effort: 'low' }] }] })
    const save = spyOn(feishu, 'bindSessionModelChecked')
    const setModel = () => requests('session/set_model').map(message => message.params.modelId)
    try {
      await session.onUserMessage('跑任务', [], 'ou_user', 'om_agy_catalog_1')
      await waitUntil(() => prompts().length === 1 && session.currentTurn !== null, 10_000)
      const result = await session.onModelEffortSelect('gemini-4-carbon', 'low', 'agy-models', '', 'agy')
      expect(result.ok).toBe(true)
      expect(result.pending).toBeUndefined()
      expect(save.mock.calls.some(call => call[2] === 'gemini-4-carbon')).toBe(true)
      expect(session.selectedModel).toBe('gemini-4-carbon')
      expect(session.modelSettingsBlockReason()).toBeNull()
      // 本轮还在用原模型，没有下发；这时发的消息照常追加进本轮，不被「确认中」拦下。
      expect(setModel()).toEqual(['gemini-4-neon-xhigh'])
      await session.onUserMessage('补充', [], 'ou_user', 'om_agy_catalog_2')
      await waitUntil(() => idle() && prompts().length === 2 && JSON.stringify(calls).includes('已按补充处理。'), 10_000)
      expect(prompts()[1]).toBe(noted('补充'))
      expect(setModel()).toEqual(['gemini-4-neon-xhigh'])
      await session.onUserMessage('下一条', [], 'ou_user', 'om_agy_catalog_3')
      await waitUntil(() => idle() && prompts().length === 3 && JSON.stringify(calls).includes('换模型后回答。'), 10_000)
      expect(setModel()).toEqual(['gemini-4-neon-xhigh', 'gemini-4-carbon-low'])
      expect(session.proc.lastModel).toBe('gemini-4-carbon')
    } finally {
      save.mockRestore()
      await session.stop('测试收尾', { announce: false })
    }
  }, 20_000)

  function agySession(name: string) {
    const session = new Session(name, 'chat_id') as any
    const proc = new FakeAgentProc('agy', 'conv-agy', 'agy') as any
    session.selectedProvider = 'agy'
    session.selectedTokenSourceId = 'agy'
    session.selectedModel = 'gemini-4-neon'
    session.selectedEffort = 'xhigh'
    return { session, proc }
  }

  test('restart continuation still reaches a restored conversation that is identified only by its resumed session id', async () => {
    const session = new Session('daemon-continue-agy', 'chat_id') as any
    const ref = { provider: 'agy' as const, sessionId: 'saved-agy-conversation', cwd: session.workDir }
    session.selectedProvider = 'agy'
    session.selectedTokenSourceId = null
    session.lastSessionRef = ref
    session.lastSessionId = ref.sessionId
    const proc = new FakeAgentProc('agy', null)
    proc.resumedSessionId = ref.sessionId
    let spawned = 0
    session.spawnAgent = (source: unknown) => {
      expect(source).toEqual(ref)
      spawned++
      return proc
    }
    try {
      expect(await session.restoreAfterDaemonRestart()).toBe(true)
      expect(session.status).toBe('idle')
      expect(session.initCount).toBe(0)
      await session.continueAfterDaemonRestart()
      expect(proc.sentTexts).toHaveLength(1)
      expect(proc.sentTexts[0]).toContain('[宿主重启自动续接]')
      await expect(session.continueAfterDaemonRestart()).rejects.toThrow('未发送自动续接请求')
      proc.sessionId = ref.sessionId
      proc.emit('init', { session_id: ref.sessionId })
      await waitUntil(() => session.currentTurn !== null)
      expect(spawned).toBe(1)
      expect(session.lastSessionId).toBe(ref.sessionId)
      expect(boundResumes).toContainEqual([session.sessionName, ref.sessionId, 'agy'])
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('an unexpected exit tells the group the reason the CLI gave', async () => {
    const { session, proc } = agySession('agy-exit-reason')
    session.proc = proc
    session.wireProc(proc)
    session.status = 'idle'
    const reason = 'Antigravity CLI 已退出（退出码 1）：authentication required。请在运行 Lodestar 的本机执行一次 agy 完成登录'
    proc.alive = false
    proc.emit('exit', { code: 1, signal: null, expected: false, reason })
    await waitUntil(() => sentTexts.some(text => text.includes('authentication required')))
    expect(sentTexts.find(text => text.includes('authentication required')))
      .toBe(`⚠️ Antigravity 异常退出 (code=1, signal=null)：${reason}。发消息会开始新对话。`)
    expect(session.status).toBe('stopped')
    session.dispose()
  })

  test('fk and bk explain that agy itself cannot fork or rewind', async () => {
    const { session } = agySession('agy-no-fork')
    try {
      expect(await session.runCommand('fk', 'ou_user')).toBe(true)
      expect(await session.runCommand('bk', 'ou_user')).toBe(true)
      expect(sentTexts).toHaveLength(2)
      expect(sentTexts[0]).toStartWith('❌ fk 不可用：')
      expect(sentTexts[1]).toStartWith('❌ bk 不可用：')
      for (const text of sentTexts) {
        expect(text).toContain('Antigravity CLI 本身不支持分叉或回退会话')
        expect(text).toContain('无头模式拒绝 /fork、/rewind')
        expect(text).toContain('ACP 也没有 fork 能力')
      }
      expect(sentCards).toEqual([])
    } finally { session.dispose() }
  })

  /** rs 选择卡上某一行的 panel/choice（回调只带这两个不透明 id）。 */
  function resumePick(card: any, preview: string): { panelId: string; choiceId: string } {
    for (const element of card?.body?.elements ?? []) {
      if (element?.tag !== 'column_set') continue
      if (!String(element.columns?.[0]?.elements?.[0]?.content ?? '').includes(preview)) continue
      const value = element.columns?.[1]?.elements?.[0]?.behaviors?.[0]?.value
      return { panelId: value.panel_id, choiceId: value.choice_id }
    }
    throw new Error(`picker row not found: ${preview}`)
  }

  test('rs on a stopped group lists the same-directory agy conversations; picking one resumes it in place with session/resume and the next message runs in it', async () => {
    const { session, fake, prompts, spawns, requests, idle } = await realAgySession('agy-rs-pick', (dir, realDir) => ({ acp: {
      sessions: [
        { sessionId: 'conv-old', cwd: realDir, title: '修复登录流程', updatedAt: '2026-11-29T07:40:00Z' },
        { sessionId: 'conv-host', cwd: dir, title: '<lodestar-host-instructions>\n以下内容来自宿主 Lodestar…', updatedAt: '2026-11-29T07:30:00Z' },
        { sessionId: 'conv-elsewhere', cwd: '/lodestar-other-project', title: '别的项目', updatedAt: '2026-11-29T07:50:00Z' },
      ],
      prompts: [{ events: [acpText('接着上次的工作继续。')] }],
    } }))
    session.lastSessionRef = { provider: 'agy', sessionId: 'conv-mine', cwd: fake.dir }
    session.lastSessionId = 'conv-mine'
    try {
      expect(await session.runCommand('rs', 'ou_user')).toBe(true)
      expect(spawns()).toEqual([])
      expect(sentCards).toHaveLength(1)
      const picker = JSON.stringify(sentCards[0])
      expect(picker).toContain('rs 续接会话')
      expect(picker).toContain('就地续接')
      expect(picker).toContain('修复登录流程')
      expect(picker).toContain('（Lodestar 会话，开头为宿主约定）')
      expect(picker).not.toContain('lodestar-host-instructions')
      expect(picker).not.toContain('别的项目')
      expect(picker).not.toContain('创建独立对话分支')

      const pick = resumePick(sentCards[0], '修复登录流程')
      const result = await session.onResumeSelect(pick.panelId, pick.choiceId, 'ou_user')
      expect(result.ok).toBe(true)
      expect(result.message).toContain('已就地续接该会话（agy 不支持分叉，本群直接接着写这个会话）')
      // session/resume 成功即由 agy 确认了所选会话，不用等第一条消息。
      expect(result.message).not.toContain('发送下一条消息时')
      expect(result.resumePresentation).toMatchObject({
        provider: 'agy', sourceSessionId: 'conv-old', previousSessionId: 'conv-mine', newSessionId: 'conv-old',
        bindingState: 'changed', inPlace: true, selectedPreview: '修复登录流程',
      })
      // 就地续接：同一个会话 ID，本群的续接点立即改绑。
      expect(spawns()).toHaveLength(1)
      expect(requests('session/resume').map(message => message.params.sessionId)).toEqual(['conv-old'])
      expect(session.proc.resumedSessionId).toBe('conv-old')
      expect(session.proc.sessionId).toBe('conv-old')
      expect(session.lastSessionId).toBe('conv-old')
      expect(boundResumes).toContainEqual([session.sessionName, 'conv-old', 'agy'])
      expect(session.agyConversationHolder('conv-old')).toBeNull()

      await session.onUserMessage('接着做', [], 'ou_user', 'om_agy_rs')
      await waitUntil(() => idle() && prompts().length === 1, 10_000)
      expect(prompts()).toEqual(['接着做'])
      expect(JSON.stringify(calls)).toContain('接着上次的工作继续。')
      expect(spawns()).toHaveLength(1)
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('rs refuses a conversation another group is bound to or running, leaving this group unchanged; its own binding is fine', async () => {
    const { session, fake, spawns, requests } = await realAgySession('agy-rs-guard', dir => ({ acp: {
      sessions: [
        { sessionId: 'conv-bound', cwd: dir, title: '另一个群保存的会话', updatedAt: '2026-11-29T07:40:00Z' },
        { sessionId: 'conv-live', cwd: dir, title: '另一个群正在跑的会话', updatedAt: '2026-11-29T07:41:00Z' },
        { sessionId: 'conv-mine', cwd: dir, title: '本群自己的会话', updatedAt: '2026-11-29T07:42:00Z' },
      ],
    } }))
    resumeRefs.set('agy-other-group:agy', { provider: 'agy', sessionId: 'conv-bound', cwd: fake.dir })
    preferredChatForSession.set('agy-other-group', 'chat_other')
    resumeRefs.set('agy-rs-guard:agy', { provider: 'agy', sessionId: 'conv-mine', cwd: fake.dir })
    session.lastSessionRef = { provider: 'agy', sessionId: 'conv-mine', cwd: fake.dir }
    session.lastSessionId = 'conv-mine'
    const peer = new Session('agy-live-peer', 'chat_peer') as any
    const peerProc = new FakeAgentProc('agy', null, 'agy') as any
    peerProc.resumedSessionId = 'conv-live'
    peer.proc = peerProc
    try {
      for (const [preview, holder] of [['另一个群保存的会话', 'agy-other-group'], ['另一个群正在跑的会话', 'agy-live-peer']] as const) {
        expect(await session.runCommand('rs', 'ou_user')).toBe(true)
        const pick = resumePick(sentCards.at(-1), preview)
        const result = await session.onResumeSelect(pick.panelId, pick.choiceId, 'ou_user')
        expect(result.ok).toBe(false)
        expect(result.message).toContain(`该会话已在群「${holder}」中使用`)
        expect(result.message).toContain('不能分叉')
        expect(result.resumePresentation).toMatchObject({ bindingState: 'unchanged', inPlace: true, previousSessionId: 'conv-mine' })
      }
      expect(spawns()).toEqual([])
      expect(session.isRunning()).toBe(false)
      expect(session.lastSessionId).toBe('conv-mine')
      expect(boundResumes).toEqual([])

      expect(await session.runCommand('rs', 'ou_user')).toBe(true)
      const own = resumePick(sentCards.at(-1), '本群自己的会话')
      const result = await session.onResumeSelect(own.panelId, own.choiceId, 'ou_user')
      expect(result.ok).toBe(true)
      expect(requests('session/resume').map(message => message.params.sessionId)).toEqual(['conv-mine'])
    } finally {
      peer.dispose()
      await session.stop('测试收尾', { announce: false })
    }
  })

  test('rs onto a different agy conversation starts its turn numbering and counters afresh; resuming the group\'s own conversation keeps them', async () => {
    const { session, fake } = await realAgySession('agy-rs-counters', dir => ({ acp: {
      sessions: [
        { sessionId: 'conv-counters-other', cwd: dir, title: '另一段会话', updatedAt: '2026-11-29T07:40:00Z' },
        { sessionId: 'conv-counters-mine', cwd: dir, title: '本群的会话', updatedAt: '2026-11-29T07:41:00Z' },
      ],
    } }))
    session.lastSessionRef = { provider: 'agy', sessionId: 'conv-counters-mine', cwd: fake.dir }
    session.lastSessionId = 'conv-counters-mine'
    const goal = { objective: '上一段会话的目标', status: 'in_progress' }
    session.turnCounter = 7
    session.currentGoal = goal
    session.cumStats = { tokens: 123, costUsd: 0, turns: 4 }
    session.lastTurnDelta = { tokens: 12, costUsd: 0, durationMs: 900 }
    const pick = async (preview: string) => {
      expect(await session.runCommand('rs', 'ou_user')).toBe(true)
      const choice = resumePick(sentCards.at(-1), preview)
      expect((await session.onResumeSelect(choice.panelId, choice.choiceId, 'ou_user')).ok).toBe(true)
    }
    try {
      await pick('本群的会话')
      expect(session.turnCounter).toBe(7)
      expect(session.currentGoal).toBe(goal)
      await session.stop('换一段会话', { announce: false })
      await pick('另一段会话')
      expect(session.lastSessionId).toBe('conv-counters-other')
      expect(session.turnCounter).toBe(0)
      expect(session.currentGoal).toBeNull()
      expect(session.cumStats).toEqual({ tokens: 0, costUsd: 0, turns: 0 })
      expect(session.lastTurnDelta).toBeNull()
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('rs: another group whose name normalizes to the same session name and runs the conversation still blocks it', async () => {
    const { session, spawns } = await realAgySession('agy-rs-twin', dir => ({ acp: {
      sessions: [{ sessionId: 'conv-twin', cwd: dir, title: '同名群正在跑的会话', updatedAt: '2026-11-29T07:40:00Z' }],
    } }))
    // daemon 按 chat_id 登记会话：`my proj` 与 `my_proj` 两个群各有一个同名 Session，同一工作目录。
    const twin = new Session('agy-rs-twin', 'chat_twin') as any
    twin.proc = new FakeAgentProc('agy', 'conv-twin', 'agy') as any
    try {
      expect(await session.runCommand('rs', 'ou_user')).toBe(true)
      const pick = resumePick(sentCards.at(-1), '同名群正在跑的会话')
      const refused = await session.onResumeSelect(pick.panelId, pick.choiceId, 'ou_user')
      expect(refused.ok).toBe(false)
      expect(refused.message).toContain('该会话已在另一个同名群「agy-rs-twin」中使用')
      expect(spawns()).toEqual([])
      expect(session.isRunning()).toBe(false)
    } finally {
      twin.dispose()
      await session.stop('测试收尾', { announce: false })
    }
  })

  test('rs: a resume point left under a group name that no group uses any more (the group was renamed) does not block the conversation', async () => {
    const { session, fake, requests } = await realAgySession('agy-rs-renamed', dir => ({ acp: {
      sessions: [{ sessionId: 'conv-renamed', cwd: dir, title: '改名前保存的会话', updatedAt: '2026-11-29T07:41:00Z' }],
    } }))
    // 已停止的群改名：sessionFor 解除了旧群名的绑定，旧群名保存的续接点仍在（改回原名时还能接上）。
    resumeRefs.set('agy-rs-renamed*old:agy', { provider: 'agy', sessionId: 'conv-renamed', cwd: fake.dir })
    try {
      expect(await session.runCommand('rs', 'ou_user')).toBe(true)
      const renamed = resumePick(sentCards.at(-1), '改名前保存的会话')
      const result = await session.onResumeSelect(renamed.panelId, renamed.choiceId, 'ou_user')
      expect(result.ok).toBe(true)
      expect(requests('session/resume').map(message => message.params.sessionId)).toEqual(['conv-renamed'])
      // 旧群名的续接点不动：只是不再把它当作别的群在用。
      expect(resumeRefs.get('agy-rs-renamed*old:agy')?.sessionId).toBe('conv-renamed')
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('rs while the Antigravity process runs keeps the restart semantics', async () => {
    const { session, proc } = agySession('agy-rs-running')
    session.proc = proc
    const resumes: boolean[] = []
    session.restart = async (resume: boolean) => { resumes.push(resume); return true }
    session.showResumeList = async () => { throw new Error('must not list history while running') }
    try {
      expect(await session.runCommand('rs', 'ou_user')).toBe(true)
      expect(resumes).toEqual([true])
    } finally { session.dispose() }
  })

  const statusFooters = () => calls
    .filter(call => call.method === 'PUT' && call.path.endsWith('/elements/footer'))
    .map(call => JSON.parse(call.body.element).content as string)

  test('cm sends /compact in the same session and reports it like the other backends; the next message runs in the same process', async () => {
    const { session, fake, prompts, spawns, requests, idle } = await realAgySession('agy-cm', () => ({ acp: { newSessionId: 'conv-cm', prompts: [
      { events: [acpText('第一轮完成。')] },
      { events: [acpText('第二轮完成。')] },
    ] } }))
    try {
      // 还没收到过消息的新会话：没有可压缩的内容。
      expect(await session.start({ announce: false })).toBe(true)
      expect(await session.runCommand('cm', 'ou_user')).toBe(true)
      expect(statusFooters().some(content => content.includes('ⓘ Antigravity 会话还没有对话内容，无需压缩'))).toBe(true)
      expect(fake.log().some(entry => entry.type === 'acp-compact')).toBe(false)
      expect(requests('session/new')).toEqual([])

      await session.onUserMessage('先做一轮', [], 'ou_user', 'om_agy_cm_1')
      await waitUntil(() => idle() && prompts().length === 1, 10_000)
      expect(await session.runCommand('cm', 'ou_user')).toBe(true)
      const done = statusFooters().find(content => content.includes('✅ 上下文已压缩'))
      expect(done).toBeDefined()
      // 压缩后的上下文占用要等下一轮的读数：完成状态不附 🧠。
      expect(done).not.toContain('🧠')
      expect(session.manualContextCompactionPending).toBe(false)
      expect(fake.log().filter(entry => entry.type === 'acp-compact')).toEqual([{ type: 'acp-compact', sessionId: 'conv-cm' }])

      await session.onUserMessage('再做一轮', [], 'ou_user', 'om_agy_cm_2')
      await waitUntil(() => idle() && prompts().length === 2, 10_000)
      expect(JSON.stringify(calls)).toContain('第二轮完成。')
      expect(spawns()).toHaveLength(1)
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('a stop during cm cancels the Antigravity compaction with session/cancel and keeps the session running', async () => {
    const { session, fake, prompts, spawns, idle } = await realAgySession('agy-cm-stop', () => ({ acp: {
      prompts: [{}],
      compact: { waitForCancel: true },
    } }))
    try {
      await session.onUserMessage('先做一轮', [], 'ou_user', 'om_agy_cm_stop')
      await waitUntil(() => idle() && prompts().length === 1, 10_000)
      const command = session.runCommand('cm', 'ou_user')
      await waitUntil(() => fake.log().some(entry => entry.type === 'acp-compact'), 10_000)
      expect(session.manualContextCompactionPending).toBe(true)
      expect(cancelCompactionOnArrival(session, 'text', JSON.stringify({ text: 'stop' }))).toBe(true)
      await expect(command).resolves.toBe(true)
      expect(statusFooters().some(content => content.includes('🛑 上下文压缩已取消'))).toBe(true)
      expect(statusFooters().some(content => content.includes('上下文压缩失败'))).toBe(false)
      await waitUntil(() => fake.log().some(entry => entry.type === 'acp-cancel'), 5_000)
      expect(session.isRunning()).toBe(true)
      expect(spawns()).toHaveLength(1)
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('effort, account label and footer quota follow the Antigravity source', async () => {
    const source = {
      id: 'agy', kind: 'agy', agent: 'agy' as const, display: 'Antigravity', enabled: true, agyCommand: '/opt/agy',
      models: [{ model: 'gemini-4-neon', display: 'Gemini 4 Neon', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high',
        effortModelIds: { low: 'gemini-4-neon-low', high: 'gemini-4-neon-high', xhigh: 'gemini-4-neon-xhigh' } }],
      defaultModel: 'gemini-4-neon', modelCatalogState: { status: 'ready' as const, updatedAt: 1 },
      spawnEnv: (env: Record<string, string | undefined>) => ({ ...env }), resolveSpawnModel: (model: string) => model,
      refreshModels: async () => {}, readUsage: async () => ({ state: 'not_applicable' as const, windows: [] }),
    }
    const session = new Session('agy-labels', 'chat_id') as any
    session.selectedProvider = 'agy'
    session.selectedTokenSourceId = 'agy'
    session.selectedModel = 'gemini-4-neon'
    session.selectedEffort = null
    session.currentTokenSource = () => source
    try {
      expect(session.agyEffortForSpawn()).toBe('high')
      expect(session.currentEffortLabel()).toBe('high')
      session.selectedEffort = 'xhigh'
      expect(session.agyEffortForSpawn()).toBe('xhigh')
      expect(session.accountAssignmentLabel(null)).toBe('Antigravity')
      expect(session.backendLabel()).toBe('Antigravity')
      expect(session.withModel('🚀 启动 Antigravity')).toBe('🚀 启动 Antigravity · agy · gemini-4-neon/xhigh')
      expect(await session.footerUsageSuffix('agy', null, 'agy', source, null, 'gemini-4-neon')).toBe('  |  额度 —')
      session.selectedModel = 'gone'
      session.selectedEffort = null
      expect(session.currentEffortLabel()).toBeNull()
      expect(() => session.agyEffortForSpawn()).toThrow('Antigravity 模型档位 MISS')
    } finally { session.dispose() }
  })

  /** 一张卡的元素插入（POST），按写入顺序；每项是插入的元素 JSON。 */
  const insertedInto = (cardId: string) => calls
    .filter(call => call.method === 'POST' && call.path === `/cards/${cardId}/elements`)
    .map(call => String(call.body?.elements ?? ''))

  test('an Antigravity wake-up opens its own 🔁 card and keeps the text and tools that arrive while that card is still opening, in order', async () => {
    const { session, proc } = agySession('agy-wakeup-card')
    session.proc = proc
    session.lastUserOpenId = 'ou_user'
    session.wireProc(proc)
    session.status = 'idle'
    try {
      // AgyProcess 同步发出这些事件（同一次读取里的唤醒输出）：卡片还在开，sendCard 与 id_convert 都还没回来。
      proc.emit('scheduled_turn_input', { text: '后台命令结束：x', promptId: 'agy:2', trigger: 'bg_task_resume' })
      proc.emit('turn_started', { turn_id: 'agy:2', thread_id: 'conv-agy' })
      proc.emit('assistant_text', { uuid: 'agy:2:text1', text: 'WAKE-TEXT-ONE', parentToolUseId: null })
      proc.emit('assistant_block_stop', { index: 'agy:2:text1', parentToolUseId: null })
      proc.emit('tool_use', { id: 'call_log', name: 'Bash', input: { command: '# desc: 查看日志\ncat out.log' }, parentToolUseId: null })
      proc.emit('tool_result', { tool_use_id: 'call_log', content: 'WAKE-TOOL-OUTPUT', is_error: false, parentToolUseId: null })
      proc.emit('assistant_text', { uuid: 'agy:2:text2', text: 'WAKE-TEXT-TWO', parentToolUseId: null })
      expect(session.currentTurn).toBeNull()
      expect(session.openingTurn).toBe(true)
      expect(session.lastTurnUserPreview).toBe('🔁 后台命令结束：x')

      await waitUntil(() => session.currentTurn !== null)
      const cardId = session.currentTurn.cardId
      expect(session.currentTurn.trigger).toBe('bg_task_resume')
      expect(sentCards).toHaveLength(1)
      expect(JSON.stringify(sentCards[0])).toContain('🔁 后台任务完成，Antigravity 继续处理结果')
      // 唤醒静默结束：最后一段收尾，然后是这一轮的 result。
      proc.emit('assistant_block_stop', { index: 'agy:2:text2', parentToolUseId: null })
      proc.lastResult = { cost_usd: null, cost_delta_usd: null, duration_ms: 300, num_turns: 1, usage: null, subtype: 'success', is_error: false }
      proc.emit('result', { subtype: 'success', is_error: false, duration_ms: 300, usage: null, checkpoint: null })
      await waitUntil(() => session.currentTurn === null && session.turnCloseInflight.size === 0)
      await cardkit.flush(cardId)

      // 开卡窗口里到达的正文、工具面板、正文按原顺序落在这张卡上，一个也没丢。
      const inserted = insertedInto(cardId)
      const first = inserted.findIndex(elements => elements.includes('WAKE-TEXT-ONE'))
      const panel = inserted.findIndex(elements => elements.includes('"element_id":"tool_0"'))
      const second = inserted.findIndex(elements => elements.includes('WAKE-TEXT-TWO'))
      expect(first).toBeGreaterThanOrEqual(0)
      expect(first).toBeLessThan(panel)
      expect(panel).toBeLessThan(second)
      // 工具结果写进同一张卡的那个工具面板。
      expect(calls.some(call => call.method === 'PUT' && call.path === `/cards/${cardId}/elements/tool_0`
        && JSON.stringify(call.body).includes('WAKE-TOOL-OUTPUT'))).toBe(true)
      // 没有走无卡的纯文本兜底；这一轮正常收尾。
      expect(sentTexts.some(text => text.includes('后台轮输出'))).toBe(false)
      expect(session.status).toBe('idle')
    } finally { session.dispose() }
  })

  test('a real Antigravity resident command: its card closes with the command moved to the background, and agy waking up when it ends gets its own 🔁 card with its text and tool in order', async () => {
    const server = { CommandLine: 'npm run dev', WaitMsBeforeAsync: 500, IsDaemon: true, toolSummary: 'Dev server' }
    const check = { CommandLine: '# desc: 查看日志\ncat server.log' }
    const { session, prompts, idle } = await realAgySession('agy-wakeup', () => ({ acp: { prompts: [{
      events: [acpTool('call_dev', 'run_command', server), acpText('开发服务器已在后台启动。')],
      after: [{ delayMs: 300 }, acpToolDone('call_dev', 'run_command', server, 'Command exited with code 0.\n\nCommand output:\nbye\r\n'),
        { delayMs: 100 }, acpText('WAKE-TEXT-ONE'), acpTool('call_check', 'run_command', check),
        acpToolDone('call_check', 'run_command', check, 'WAKE-TOOL-OUTPUT\n'), acpText('WAKE-TEXT-TWO')],
    }] } }), { detachGraceMs: 40, autonomousQuietMs: 300 })
    try {
      await session.onUserMessage('启动开发服务器', [], 'ou_user', 'om_agy_wake')
      await waitUntil(() => session.currentTurn?.trigger === 'bg_task_resume', 10_000)
      const wakeCard = session.currentTurn.cardId
      await waitUntil(() => idle() && JSON.stringify(calls).includes('WAKE-TEXT-TWO'), 10_000)
      // 唤醒不往 agy 发 prompt。
      expect(prompts()).toEqual(['启动开发服务器'])
      // 第一张卡：命令以「已转入后台常驻运行」收尾，不是失败。
      expect(calls.some(call => call.method === 'PUT' && !call.path.startsWith(`/cards/${wakeCard}/`)
        && JSON.stringify(call.body).includes('已转入后台常驻运行'))).toBe(true)
      expect(sentCards.filter(card => JSON.stringify(card).includes('🔁 后台任务完成，Antigravity 继续处理结果'))).toHaveLength(1)
      const inserted = insertedInto(wakeCard)
      const first = inserted.findIndex(elements => elements.includes('WAKE-TEXT-ONE'))
      const panel = inserted.findIndex(elements => elements.includes('"element_id":"tool_0"'))
      const second = inserted.findIndex(elements => elements.includes('WAKE-TEXT-TWO'))
      expect(first).toBeGreaterThanOrEqual(0)
      expect(first).toBeLessThan(panel)
      expect(panel).toBeLessThan(second)
      expect(calls.some(call => call.method === 'PUT' && call.path === `/cards/${wakeCard}/elements/tool_0`
        && JSON.stringify(call.body).includes('WAKE-TOOL-OUTPUT'))).toBe(true)
      expect(sentTexts.some(text => text.includes('后台轮输出'))).toBe(false)
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('an Antigravity background wake waits for a slow report and keeps consecutive model steps on one card', async () => {
    const server = { CommandLine: 'serve', IsDaemon: true, WaitMsBeforeAsync: 500 }
    const render = { CommandLine: 'render', WaitMsBeforeAsync: 500 }
    const check = { CommandLine: 'check' }
    const { session, idle } = await realAgySession('agy-slow-report', () => ({ acp: { prompts: [{
      events: [acpTool('dev', 'run_command', server), acpText('已启动')],
      after: [
        { delayMs: 250 }, acpToolDone('dev', 'run_command', server, 'done'),
        acpText('开始渲染'), acpTool('render', 'run_command', render),
        { delayMs: 1100 }, acpToolDone('render', 'run_command', render, 'ok'),
        { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '检查结果' } },
        { delayMs: 300 }, acpText('检查渲染输出'), { sessionUpdate: 'usage_update', used: 110, size: 1000 },
        { delayMs: 300 }, acpTool('check', 'run_command', check), acpToolDone('check', 'run_command', check, 'ok'),
        { delayMs: 300 }, acpText('最终报告\n[[notice: 渲染完成]]'),
      ],
    }] } }), { detachGraceMs: 40, backgroundQuietMs: 100, autonomousQuietMs: 800, backgroundTextFlushMs: 50 })
    try {
      await session.onUserMessage('启动', [], 'ou_user', 'om_start')
      // 渲染命令结束后的那次唤醒才是汇报；之前「开始渲染」那次唤醒另有自己的卡。
      await waitUntil(() => session.backgroundTasks.some((task: any) => task.id === 'render' && task.status === 'completed')
        && session.currentTurn?.trigger === 'bg_task_resume', 5_000)
      const report = session.currentTurn
      await waitUntil(() => idle() && JSON.stringify(calls).includes('最终报告'), 5_000)
      expect(insertedInto(report.cardId).join('')).toContain('检查渲染输出')
      expect(insertedInto(report.cardId).join('')).toContain('最终报告')
      expect(urgentPushes).toEqual([[report.messageId, ['ou_user']]])
    } finally { await session.stop('测试收尾', { announce: false }) }
  }, 15_000)

  test('an Antigravity interim reply after launching a non-daemon background command lands on the Feishu card immediately without waiting for stop or command exit', async () => {
    const watch = {
      CommandLine: '# desc: 后台静默监听审核状态直至出结果\ninterest-card-cli review status --watch',
      WaitMsBeforeAsync: 500,
      toolSummary: 'Watch review status in background',
    }
    const { session, prompts, idle } = await realAgySession('agy-bg-interim-msg', () => ({ acp: { prompts: [{
      events: [
        { sessionUpdate: 'usage_update', used: 14_916, size: 1_048_576 },
        acpTool('call_watch', 'run_command', watch),
        { delayMs: 650 },
        acpText('我已在后台挂好 12 小时静默监听，'),
        acpText('过审后第一时间通知你！\n[[not'),
        acpText('ify: 已挂好监听]]'),
        { sessionUpdate: 'usage_update', used: 15_145, size: 1_048_576 },
        { waitForCancel: true },
      ],
    }] } }), { detachGraceMs: 40 })
    try {
      await session.onUserMessage('现在啥状态？', [], 'ou_user', 'om_agy_bg_interim')
      await waitUntil(() => {
        const cardId = session.currentTurn?.cardId
        return !!cardId && insertedInto(cardId).some(el => el.includes('我已在后台挂好 12 小时静默监听，过审后第一时间通知你！'))
      }, 10_000)
      const cardId = session.currentTurn.cardId as string
      // 此时后台监听命令仍在运行、本轮并未结束，但过渡回复已经先插入飞书卡片（排在命令面板之后）。
      expect(idle()).toBe(false)
      expect(prompts()).toEqual(['现在啥状态？'])
      // 后台命令占着这一轮、迟迟不收尾：通知标签到时先推送，收尾不重复。
      expect(session.currentTurn.agentNotice).toBe('已挂好监听')
      session.pushAgentNotice(session.currentTurn)
      session.pushAgentNotice(session.currentTurn)
      await waitUntil(() => !session.currentTurn.agentNoticePush)
      expect(urgentPushes).toEqual([[session.currentTurn.messageId, ['ou_user']]])
      const beforeStop = insertedInto(cardId)
      const toolIdx = beforeStop.findIndex(el => el.includes('"element_id":"tool_0"'))
      const msgIdx = beforeStop.findIndex(el => el.includes('"element_id":"assistant_0"'))
      expect(toolIdx).toBeGreaterThanOrEqual(0)
      expect(toolIdx).toBeLessThan(msgIdx)

      // 之后用户发送 stop 打断本轮：卡片正常以「🛑 打断」收尾，不会重复插入同一段回复。
      expect(await session.runCommand('stop', 'ou_user')).toBe(true)
      await waitUntil(() => session.currentTurn === null && session.turnCloseInflight.size === 0, 10_000)
      await cardkit.flush(cardId)
      expect(insertedInto(cardId).filter(el => el.includes('"element_id":"assistant_0"'))).toHaveLength(1)
      // 通知框跟在这段回复后面，同样只有一条。
      const segments = insertedInto(cardId).filter(el => el.includes('"element_id":"assistant_'))
      expect(segments).toHaveLength(2)
      expect(segments[1]).toContain('已挂好监听')
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('an Antigravity turn held open by a non-daemon background watcher sends complete file markers immediately, including the same QR path re-requested via mid-turn steering', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-agy-qr-'))
    const qr = join(dir, 'vlog-card-share-qr.png')
    writeFileSync(qr, Buffer.alloc(1024))
    const watch = {
      CommandLine: '# desc: 后台静默巡检客服工单变更\npython watch_cs_on_change.py',
      WaitMsBeforeAsync: 500,
      toolSummary: 'Start silent CS watcher',
    }
    const refresh = {
      CommandLine: '# desc: 刷新线上最新版分享码\ninterest-card-cli publish share --json',
      WaitMsBeforeAsync: 500,
      toolSummary: 'Refresh online share QR',
    }
    const { session, prompts, idle } = await realAgySession('agy-bg-repeat-send', () => ({ acp: { prompts: [
      {
        events: [
          acpTool('call_watch', 'run_command', watch),
          { delayMs: 600 },
          acpText('V46 已全场景上线，分享码如下：\n\n'),
          acpText(`[[send: ${qr}]`),
          { delayMs: 160 },
          acpText(']'),
          { sessionUpdate: 'usage_update', used: 18_000, size: 1_048_576 },
          { waitForSteer: true },
        ],
      },
      {
        events: [
          acpTool('call_refresh', 'run_command', refresh),
          acpToolDone('call_refresh', 'run_command', refresh, '{"ok":true}\n'),
          acpText('这是最新官方分享码：\n\n'),
          acpText(`[[send: ${qr}]]`),
          { sessionUpdate: 'usage_update', used: 19_000, size: 1_048_576 },
          { waitForCancel: true },
        ],
      },
    ] } }), { detachGraceMs: 40, backgroundTextFlushMs: 50 })
    try {
      await session.onUserMessage('上线后把码发我并继续盯工单', [], 'ou_user', 'om_agy_qr_1')
      await waitUntil(() => sentLocalFiles.length === 1, 10_000)
      expect(sentLocalFiles).toEqual([['chat_id', qr]])
      expect(idle()).toBe(false)

      // 后台工单巡检仍占着回合未结束，用户追加请求再次发送同一路径二维码：必须在新卡输出完整标记后立刻再次发出。
      await session.onUserMessage('我们自己的兴趣卡码也给我发一个', [], 'ou_user', 'om_agy_qr_2')
      await waitUntil(() => sentLocalFiles.length === 2, 10_000)
      expect(sentLocalFiles).toEqual([['chat_id', qr], ['chat_id', qr]])
      expect(idle()).toBe(false)
      expect(prompts()).toEqual(['上线后把码发我并继续盯工单', noted('我们自己的兴趣卡码也给我发一个')])
    } finally {
      await session.stop('测试收尾', { announce: false })
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a message sent while an Antigravity wake-up card is open joins that wake-up: the reply lands on a 📥 追加 card and nothing closes early or is dropped', async () => {
    // 实测 agy 收到新 prompt 后先写完正在进行的这次唤醒（WAKE-TAIL），再回答（REPLY 稍后才到）。
    const { session, prompts, idle } = await realAgySession('agy-wake-steer', () => ({ acp: { prompts: [
      { events: [acpText('好的。')], after: [{ delayMs: 300 }, acpText('WAKE-ONE'), { delayMs: 600 }, acpText('WAKE-TAIL')] },
      { events: [{ delayMs: 900 }, acpText('REPLY-TO-USER')] },
    ] } }), { detachGraceMs: 40, autonomousQuietMs: 3_000 })
    try {
      await session.onUserMessage('开始', [], 'ou_user', 'om_agy_ws_1')
      await waitUntil(() => idle() && prompts().length === 1, 10_000)
      await waitUntil(() => session.currentTurn?.trigger === 'bg_task_resume' && JSON.stringify(calls).includes('WAKE-ONE'), 10_000)
      await session.onUserMessage('新消息', [], 'ou_user', 'om_agy_ws_2')
      await waitUntil(() => idle() && JSON.stringify(calls).includes('REPLY-TO-USER'), 10_000)
      // 并入唤醒：没有等 3 秒的静默期另开一轮，agy 只收到这两条输入；唤醒的尾巴与回复都上了卡，回复在后。
      expect(prompts()).toEqual(['开始', noted('新消息')])
      const written = JSON.stringify(calls) + JSON.stringify(sentCards)
      expect(written).toContain('📥 追加')
      expect(written).toContain('WAKE-TAIL')
      expect(written.indexOf('WAKE-TAIL')).toBeLessThan(written.indexOf('REPLY-TO-USER'))
      // 没有因为唤醒的尾巴再开第二张唤醒卡。
      expect(sentCards.filter(card => JSON.stringify(card).includes('🔁 后台任务完成，Antigravity 继续处理结果'))).toHaveLength(1)
      expect(sentRawTexts.some(text => text.includes('缺少原生处理位置确认'))).toBe(false)
      expect(session.pendingMidTurnMsgs).toEqual([])
      expect(session.pendingUserMessageCount).toBe(0)
    } finally { await session.stop('测试收尾', { announce: false }) }
  })

  test('the Antigravity-only open-window buffer leaves Claude and DSH scheduled wake-ups as they were: ⏰ card, nothing held back while it opens', async () => {
    for (const provider of ['claude', 'dsh'] as const) {
      const session = new Session(`scheduled-${provider}`, 'chat_id') as any
      const proc = new FakeAgentProc(provider, `${provider}-session`)
      session.proc = proc
      session.selectedProvider = provider
      session.lastUserOpenId = 'ou_user'
      session.wireProc(proc)
      try {
        proc.emit('scheduled_turn_input', { text: 'cron tick', promptId: 'p1' })
        expect(session.openingTurn).toBe(true)
        expect(session.openingTurnOwner.bufferedEvents).toBeUndefined()
        expect(session.lastTurnUserPreview).toBe('⏰ cron tick')
        await waitUntil(() => session.currentTurn !== null)
        expect(session.currentTurn.trigger).toBe('scheduled_wakeup')
        expect(JSON.stringify(sentCards.at(-1))).toContain('⏰ 定时任务触发')
      } finally {
        if (session.currentTurn) await session.closeTurnCard('测试收尾')
        session.dispose()
      }
    }
  })
})
