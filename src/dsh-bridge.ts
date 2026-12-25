/** Cordis plugin loaded only in the Node DSH child, never in the daemon. */
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, ModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, LlmCallConfig, MessageId } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-shell-env'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-subagent'
import type { DshOpenOptions } from './dsh-protocol.ts'
import { DSH_PROTOCOL_VERSION, dshLine } from './dsh-protocol.ts'

export const name = 'lodestar-bridge'
export const inject = ['agents', 'llm', 'agentDefaultModel', 'sessionPersistence', 'tools', 'systemPrompt', 'userQuestions', 'compaction', 'shellEnv', 'attachments', 'sdkAppStartup']
const PROVIDER = process.env.LODESTAR_DSH_PROVIDER ?? 'deepseek-official'
if (!['deepseek-official', 'zai-coding-cn', 'zai', 'openai-relay'].includes(PROVIDER)) throw new Error(`Unsupported DSH provider: ${PROVIDER}`)

function nativeErrorMessage(error: unknown, depth = 0): string {
  if (!(error instanceof Error)) return String(error)
  return error.cause && depth < 4 ? `${error.message}: ${nativeErrorMessage(error.cause, depth + 1)}` : error.message
}

export function apply(ctx: Context): void {
  let root: AgentHandle | undefined
  let rootId: string | undefined
  let initialized = false
  let closing = false
  const lifecycle = new AbortController()
  let opening: Promise<unknown> | undefined
  let selected: LlmCallConfig | undefined
  let turnRoute: LlmCallConfig | undefined
  let lastEnd: SessionEvent<'turn/end'> | undefined
  let activeTurn = 0
  let turnFailure: string | undefined
  let settledSeq = -1
  let settling: Promise<void> | undefined
  let inputGeneration = 0
  const steeringInputs = new Map<MessageId, string>()
  const questions = new Map<string, { resolve: (answer: any) => void; reject: (error: Error) => void }>()
  const notify = (method: string, params: unknown): void => {
    process.stdout.write(dshLine({ jsonrpc: '2.0', method, params }))
  }
  const fail = (error: unknown): void => {
    const message = nativeErrorMessage(error)
    process.stderr.write('lodestar-dsh: runtime failure\n')
    notify('failure', { message })
  }
  const live = (): Agent => {
    if (!root || closing) throw new Error('DSH session is not open')
    return root.agent
  }
  // 0.3 fixes each step's route from the native model selection before
  // `agent/request` and fails a step whose request proposes another route, so the
  // staged choice is recorded natively (an equal choice appends nothing). Session
  // appends cannot reenter, so this never runs inside a `session/event` listener.
  const applySelection = (agent: Agent, config: LlmCallConfig): void => {
    const next: ModelSelection = { provider: config.provider, model: config.model,
      ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }) }
    const now = agent.model.current()
    if (now?.provider === next.provider && now.model === next.model && now.reasoningEffort === next.reasoningEffort) return
    agent.model.select(next)
  }
  const delegationContext = process.env.DSH_LODESTAR_AGENT_CONTEXT
  delete process.env.DSH_LODESTAR_AGENT_CONTEXT
  ctx.shellEnv.register({ name: 'lodestar-agent',
    variables: { DSH_LODESTAR_AGENT_CONTEXT: { description: 'Inherited Lodestar task context for this agent and its native descendants.' } },
    resolve: () => delegationContext
      ? { DSH_LODESTAR_AGENT_CONTEXT: delegationContext } : {},
  })
  const settle = (): void => {
    if (root?.agent.status === 'idle' && turnFailure && lastEnd?.data.turn !== activeTurn) {
      const message = turnFailure
      turnFailure = undefined
      fail(new Error(`DSH turn could not be committed: ${message}`))
      return
    }
    if (settling || !lastEnd || !root || root.agent.status !== 'idle' || lastEnd.seq <= settledSeq) return
    const end = lastEnd
    // A rejected native step can leave steering parked. Once its turn has
    // ended, it must not silently execute with a later, unrelated user task.
    for (const messageId of steeringInputs.keys()) root.agent.inbox.remove(messageId)
    steeringInputs.clear()
    settling = ctx.sessionPersistence.flush().then(() => {
      settledSeq = end.seq
      if (root?.agent.status !== 'idle' || lastEnd !== end || activeTurn !== end.data.turn) return
      notify('settled', { sessionId: rootId, event: end })
    }).catch(error => { settledSeq = end.seq; fail(error) }).finally(() => { settling = undefined; settle() })
  }
  // A cancelled turn never continues into the next one. The next input can start its turn before
  // `settle` has flushed the cancelled one, which would then never be reported: the host would take
  // the new turn's settlement for it and leave the new turn open.
  const settleCancelled = (): void => {
    if (!lastEnd || lastEnd.data.reason.kind !== 'aborted' || lastEnd.seq <= settledSeq) return
    settledSeq = lastEnd.seq
    notify('settled', { sessionId: rootId, event: lastEnd })
  }
  ctx.on('session/event', (session, event) => {
    if (session.id === rootId && event.type === 'turn/start') settleCancelled()
    const inputId = session.id === rootId && event.type === 'user/message'
      ? steeringInputs.get(event.data.id) : undefined
    if (inputId && event.type === 'user/message') steeringInputs.delete(event.data.id)
    notify('session.event', { sessionId: session.id, event, ...(inputId ? { inputId } : {}) })
    if (session.id === rootId && event.type === 'turn/start') {
      // The native selection fixed for this turn; Lodestar changes stay staged.
      const current = root?.agent.model.current()
      turnRoute = current ? { ...current } : selected
      activeTurn = event.data.turn
      turnFailure = undefined
    }
    if (session.id === rootId && event.type === 'turn/end') {
      lastEnd = event as SessionEvent<'turn/end'>
      queueMicrotask(settle)
    }
  })
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    notify('assistant.frame', { sessionId: agent.session.id, frame })
  })
  ctx.on('agent/status', ({ agent, status }) => {
    notify('session.status', { sessionId: agent.session.id, status })
    if (agent.session.id === rootId && status === 'idle') settle()
  })
  ctx.on('agent/error', ({ agent, error }) => {
    const message = nativeErrorMessage(error)
    process.stderr.write('lodestar-dsh: agent failure\n')
    if (agent.session.id === rootId) turnFailure = message
    notify('agent.error', { sessionId: agent.session.id, message })
  })
  // 0.3 dispatches agent/created serially; listeners must return undefined or a Promise.
  ctx.on('agent/created', ({ agent }) => {
    if (agent.session.id !== rootId) {
      notify('subagent.started', { sessionId: agent.session.id, parentSessionId: agent.session.header.parentSession })
    }
    return undefined
  })
  ctx.on('agent/disposed', ({ agent }) => {
    if (agent.session.id !== rootId) notify('subagent.disposed', { sessionId: agent.session.id })
  })
  ctx.on('approval/request', async () => 'allowed-once')
  ctx.on('user-questions/request', request => {
    if (request.agent !== root?.agent || closing) throw new Error('DSH question is not owned by this session')
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const abort = () => {
        questions.delete(id)
        notify('question.cancelled', { id })
        reject(new Error('DSH question cancelled'))
      }
      if (request.signal?.aborted) return abort()
      questions.set(id, {
        resolve: (answer) => { request.signal?.removeEventListener('abort', abort); resolve(answer) },
        reject: (error) => { request.signal?.removeEventListener('abort', abort); reject(error) },
      })
      request.signal?.addEventListener('abort', abort, { once: true })
      notify('question', { id, questions: request.questions })
    })
  })

  async function catalog(extra: string[] = []) {
    const models = [...await ctx.llm.listModels(PROVIDER)]
    const listed = new Set(models.map(model => model.id))
    for (const id of new Set(extra)) {
      if (!listed.has(id)) models.push(await ctx.llm.resolveModelInfo(PROVIDER, id))
    }
    if (!models.length) throw new Error('DSH model catalog is empty')
    return Promise.all(models.map(async model => {
      const info = await ctx.llm.resolveModelInfo(PROVIDER, model.id)
      if (!info.reasoning?.efforts.length || !info.reasoning.defaultEffort) {
        throw new Error(`DSH model ${model.id} has no reasoning catalog/default`)
      }
      return {
        model: model.id, display: model.name,
        efforts: info.reasoning.efforts.map(e => e.id),
        defaultEffort: info.reasoning.defaultEffort,
        contextWindow: info.context?.contextWindow ?? null,
        isDefault: ctx.agentDefaultModel.currentSelection().provider === PROVIDER && ctx.agentDefaultModel.currentSelection().model === model.id,
        isCustom: !listed.has(model.id),
      }
    }))
  }
  async function route(model: string, effort: string): Promise<LlmCallConfig> {
    return ctx.llm.resolveCallConfig({ provider: PROVIDER, model, reasoningEffort: ReasoningEffortId(effort) })
  }
  async function open(input: DshOpenOptions) {
    if (root || rootId) throw new Error('DSH process already owns a session')
    if (await realpath(input.cwd) !== await realpath(process.cwd())) throw new Error('DSH workspace differs from process cwd')
    selected = await route(input.model, input.effort)
    turnRoute = selected
    const setup = (agentCtx: Context, agent: Agent): void => {
      // Selection changes are staged until the next root turn, including steering.
      agentCtx.on('system-prompt/assemble', async (_assembly, context, next) => {
        const assembly = await next()
        if (context.scope !== agent) return assembly
        return { ...assembly, variables: { ...assembly.variables, provider: turnRoute!.provider, model: turnRoute!.model } }
      })
      // A Lodestar model change takes effect from the next root turn. Record it as the
      // turn stops (outside any session append); idle changes apply immediately.
      agentCtx.on('agent/turn-stopping', payload => {
        if (payload.agent === agent && selected) applySelection(agent, selected)
      })
      if (input.allowUserInput === false) agentCtx.tools.restrict({ deny: ['ask_user_question'] })
      if (input.allowedTools) agentCtx.tools.restrict({ allow: input.allowedTools })
      if (input.developerInstructions) {
        agentCtx.systemPrompt.section({ name: 'lodestar:instructions', order: 999, text: input.developerInstructions })
      }
      // A resumed selection is explicit and cannot inherit a previous account route.
      Object.assign(agent.options, selected)
    }
    const launch = input.launch
    if (!['fresh', 'resume', 'fork'].includes(launch.kind)) throw new Error('unknown DSH launch kind')
    if (launch.kind !== 'fresh') {
      if (launch.source.provider !== 'dsh' || launch.source.cwd !== input.cwd) throw new Error('DSH source provider/cwd mismatch')
      const snapshot = await ctx.sessionPersistence.stat(launch.source.sessionId as SessionId)
      if (!snapshot || !snapshot.header.cwd || await realpath(snapshot.header.cwd) !== await realpath(input.cwd)) {
        throw new Error('DSH stored session missing or belongs to another workspace')
      }
    }
    rootId = launch.kind === 'resume' ? launch.source.sessionId : `session-${randomUUID()}`
    lastEnd = undefined
    try {
      lifecycle.signal.throwIfAborted()
      if (launch.kind === 'resume') {
        root = await ctx.agents.resume({ resumeSessionId: rootId as SessionId, agentOptions: selected, setup, signal: lifecycle.signal })
      } else if (launch.kind === 'fork') {
        const stored = await ctx.sessionPersistence.open(launch.source.sessionId as SessionId, 'read')
        let events: readonly SessionEvent[]
        try { events = (await stored.read()).events } finally { await stored.close() }
        const at = launch.through
        if (at && (at.provider !== 'dsh' || at.kind !== 'event' || at.source.sessionId !== launch.source.sessionId
          || !/^\d+$/.test(at.id) || !Number.isSafeInteger(Number(at.id)))) throw new Error('invalid DSH fork checkpoint')
        const boundary = at ? events.find(e => e.seq === Number(at.id) && e.type === 'turn/end')
          : [...events].reverse().find(e => e.type === 'turn/end')
        if (!boundary) throw new Error('DSH fork source has no completed turn at requested checkpoint')
        const seed = events.slice(0, boundary.seq + 1)
        root = await ctx.agents.create({ sessionId: rootId as SessionId, seed,
          inheritedEventCount: SessionLogOffset(seed.length),
          meta: { cwd: input.cwd, parentSession: launch.source.sessionId as SessionId, isSeeded: true },
          agentOptions: selected, setup, signal: lifecycle.signal })
      } else {
        root = await ctx.agents.create({ sessionId: rootId as SessionId, meta: { cwd: input.cwd }, agentOptions: selected, setup, signal: lifecycle.signal })
      }
      await ctx.sessionPersistence.flush()
      lifecycle.signal.throwIfAborted()
      // A resumed or forked log keeps its recorded choice; Lodestar's selection is explicit.
      applySelection(root.agent, selected)
      return { sessionId: rootId, models: await catalog([input.model]) }
    } catch (error) {
      // Keep a successfully acquired handle available for shutdown after failure.
      if (!root) rootId = undefined
      throw error
    }
  }

  async function dispatch(method: string, params: any): Promise<unknown> {
    if (closing && method !== 'shutdown') throw new Error('DSH runtime is closing')
    if (method === 'initialize') {
      if (initialized) throw new Error('DSH already initialized')
      await ctx.get('loader')?.await()
      initialized = true
      const require = createRequire(import.meta.url)
      const manifest = JSON.parse(readFileSync(require.resolve('@deepseek-ai/dsh/package.json'), 'utf8'))
      return { protocolVersion: DSH_PROTOCOL_VERSION, runtimeVersion: manifest.version }
    }
    if (!initialized) throw new Error('DSH not initialized')
    switch (method) {
      case 'model/list': return catalog(params.models ?? [])
      case 'session/open': {
        if (opening) throw new Error('DSH session initialization is already in progress')
        opening = open(params)
        try { return await opening } finally { opening = undefined }
      }
      case 'session/list': {
        if (await realpath(params.cwd) !== await realpath(process.cwd())) throw new Error('DSH history cwd differs from process workspace')
        const entries = await ctx.sessionPersistence.list()
        const rows = []
        for (const { header } of [...entries].sort((a, b) => b.header.createdAt - a.header.createdAt)) {
          // Lodestar conversation references bind the original absolute cwd.
          // Unrelated, possibly deleted worktrees never need to be opened.
          if (header.origin === 'subagent' || header.cwd !== params.cwd) continue
          const stored = await ctx.sessionPersistence.open(header.id, 'read')
          let preview: string = header.id
          let lastPreview: string | undefined
          try {
            // The decoded log is memoized per unchanged session, so the full
            // slice costs the same decode as the old first-256-events read.
            const { events } = await stored.read()
            const userText = (event: any): string => {
              if (event?.type !== 'user/message' || event.data.source.kind !== 'user') return ''
              return event.data.content.filter((part: any) => part.type === 'text')
                .map((part: any) => part.text).join(' ').replace(/\s+/g, ' ').trim()
            }
            for (const event of events) {
              const text = userText(event)
              if (text) { preview = text.slice(0, 120); break }
            }
            // The rs row pairs the first user input with the newest one;
            // assistant output never counts.
            for (let i = events.length - 1; i >= 0; i--) {
              const text = userText(events[i])
              if (text) { lastPreview = text.slice(0, 120); break }
            }
          } finally { await stored.close() }
          rows.push({ provider: 'dsh', sessionId: header.id, cwd: header.cwd, ts: header.createdAt, preview,
            ...(lastPreview && lastPreview !== preview ? { lastPreview } : {}) })
        }
        return rows.sort((a, b) => b.ts - a.ts)
      }
      case 'session/model': {
        const agent = live()
        selected = await route(params.model, params.effort)
        if (agent.status === 'idle') applySelection(agent, selected)
        return {}
      }
      case 'session/prompt': {
        const agent = live()
        const generation = inputGeneration
        const isSteering = params.mode === 'steer'
        if (isSteering && (typeof params.inputId !== 'string' || !params.inputId
          || typeof params.expectedTurnId !== 'string')) throw new Error('invalid DSH steering input identity')
        const acceptsSteering = () => agent.status === 'running'
          && String(activeTurn) === params.expectedTurnId && lastEnd?.data.turn !== activeTurn
        if (isSteering && !acceptsSteering()) return { accepted: false }
        if (!Array.isArray(params.content) || !params.content.length) throw new Error('empty DSH prompt')
        if (params.content.some((part: any) => part.type === 'image')) {
          const model = (isSteering ? turnRoute : selected)!.model
          const routeInfo = await ctx.llm.resolveModelInfo(PROVIDER, model)
          if (!routeInfo.inputModalities?.includes('image')) throw new Error(`当前模型 ${model} 不支持图片，请换用支持图片的模型，或去掉图片后重发`)
        }
        const content = await ctx.attachments.admitPromptContent(params.content)
        // Admission is asynchronous; cancel/shutdown or turn completion may
        // have passed it. Native steer on an idle/aborted agent wakes a new turn.
        if (closing || generation !== inputGeneration) throw new Error('DSH prompt cancelled before submission')
        if (isSteering && !acceptsSteering()) return { accepted: false }
        const message = createUserMessage({ content: content as ContentBlock[], source: { kind: 'user' } })
        // Input on an idle agent opens a new turn: it must use the staged choice
        // even when the previous turn ended without stopping (cancel or failure).
        if (agent.status === 'idle' && selected) applySelection(agent, selected)
        const delivery = params.mode === 'auto' ? agent.status === 'running' ? 'steer' : 'queue' : params.mode
        if (delivery === 'steer') {
          if (isSteering) steeringInputs.set(message.id, params.inputId)
          try { agent.steer(message) }
          catch (error) { steeringInputs.delete(message.id); throw error }
        }
        else if (delivery === 'queue') agent.followup(message)
        else throw new Error('invalid DSH input mode')
        return { messageId: message.id, ...(isSteering ? { accepted: true, inputId: params.inputId } : {}) }
      }
      // Node fetch attaches a non-enumerable stack accessor to a mutable abort
      // reason. DSH persists this exact cause and requires lossless JSON.
      case 'session/cancel': {
        inputGeneration++
        steeringInputs.clear()
        live().cancel(Object.freeze({ kind: 'user' as const }))
        return {}
      }
      case 'question/answer': {
        const pending = questions.get(params.id)
        if (!pending) throw new Error('DSH question no longer pending')
        if (params.error) pending.reject(new Error(String(params.error)))
        else pending.resolve({ answers: params.answers })
        questions.delete(params.id)
        return {}
      }
      case 'session/compact': {
        const agent = live()
        if (agent.status !== 'idle') throw new Error('DSH compaction requires an idle session')
        const result = await ctx.compaction.compactNow(agent, new AbortController().signal)
        await ctx.sessionPersistence.flush()
        return result
      }
      case 'shutdown': {
        closing = true
        inputGeneration++
        steeringInputs.clear()
        lifecycle.abort(Object.freeze({ kind: 'disposed' as const }))
        if (opening) {
          try { await opening }
          catch { process.stderr.write('lodestar-dsh: initialization cancelled during shutdown\n') }
        }
        for (const pending of questions.values()) pending.reject(new Error('DSH shutdown'))
        questions.clear()
        if (root) {
          root.agent.cancel(Object.freeze({ kind: 'disposed' as const }))
          // The subagent service owns runtime tree membership: drain the root's
          // whole tree (live members and pending startup) before disposing it.
          try { await ctx.get('subagents')?.drainDescendants([root.agent]) }
          finally { await root.dispose() }
        }
        await settling
        await ctx.sessionPersistence.flush()
        return {}
      }
      default: throw new Error(`unknown Lodestar DSH method: ${method}`)
    }
  }
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  lines.on('line', line => {
    let request: any
    try {
      request = JSON.parse(line)
      if (request.jsonrpc !== '2.0' || typeof request.id !== 'number' || typeof request.method !== 'string') {
        throw new Error('invalid Lodestar DSH request envelope')
      }
    } catch (error) { fail(error); return }
    void dispatch(request.method, request.params).then(
      result => process.stdout.write(dshLine({ jsonrpc: '2.0', id: request.id, result })),
      error => process.stdout.write(dshLine({ jsonrpc: '2.0', id: request.id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) } })),
    )
  })
  ctx.effect(() => () => { lines.close() })
  // Deliberately no model loop here: DSH owns tools, scheduling and persistence.
}
