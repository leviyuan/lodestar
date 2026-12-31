import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { AgentCards, type AgentCardsDeps } from './agent-cards'
import { agentCardsDeps } from './agent-cards-runtime'
import { agentOwnerKey, agentRunOwner, isSilentAgentRun, requireAgentDescription, requireAgentWorkDir, PROJECT_AGENT_INPUT_ERROR } from './agent-run-types'
import * as feishu from './feishu'
import { config } from './config'
import { assertAgentIdentityIdAllowed, assertAgentSourceAllowed, getAgentIdentityCatalog, type AgentIdentity } from './agent-identities'
import { AgentWorkerFailure, startAgentWorker, type AgentWorkerHandle } from './agent-runner'
import { agentApiUrl } from './agent-runtime'
import { workspaceKey } from './workspace'
import type {
  AgentAnswerRequest,
  AgentFollowUpRequest,
  AgentRunDisplay,
  AgentRunRequest,
  AgentRunSnapshot,
  AgentRunStatus,
  AgentStep,
  AgentWorkerResult,
} from './agent-run-types'
import { AGENT_RUNS_DIR, MANAGED_CLAUDE_PLUGIN_DIR } from './paths'
import { writeJsonStateAtomic, writeStateFileAtomic } from './state-store'
import { logError } from './log'
import type { Session } from './session'
import { agentPrincipalContext, type AgentExecutionContext, type AgentPrincipal } from './agent-context'
import type { AgentReasoningEffort } from './agent-process'

export type { AgentPrincipal } from './agent-context'

const MAX_CACHED_RUN_ARTIFACTS = 512
/** Prompt/output bodies are user content; keep them for a bounded window. */
export const RUN_TEXT_RETENTION_MS = 30 * 24 * 60 * 60_000
export const PRUNED_RUN_TEXT = '[已清理：超过 30 天的运行正文已删除]'
export const PRUNED_ARTIFACT_MANIFEST = 'pruned-artifacts.json'
const RUN_RETENTION_SWEEP_MS = 24 * 60 * 60_000
let prunedRunIds: Set<string> | null = null

function loadPrunedRunIds(dir = AGENT_RUNS_DIR): Set<string> {
  if (dir === AGENT_RUNS_DIR && prunedRunIds) return prunedRunIds
  const ids = new Set<string>()
  // 只有清单不存在才是“没有清理记录”。读不出或格式不符时不能当成空集合缓存，否则下一轮清理会只写入
  // 新登记、覆盖历史记录：抛给调用方，清理本轮跳过并记日志，status 照常报读取错误。
  let value: unknown
  try { value = JSON.parse(readFileSync(join(dir, PRUNED_ARTIFACT_MANIFEST), 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new Error(`${PRUNED_ARTIFACT_MANIFEST} is unreadable: ${messageOf(error)}`, { cause: error })
    }
  }
  if (value !== undefined) {
    const runs = (value as { runs?: unknown } | null)?.runs
    if (!Array.isArray(runs)) throw new Error(`${PRUNED_ARTIFACT_MANIFEST} is invalid: missing runs array`)
    for (const id of runs) if (typeof id === 'string' && id) ids.add(id)
  }
  if (dir === AGENT_RUNS_DIR) prunedRunIds = ids
  return ids
}
const MAX_WORKER_STEPS = 50

interface AgentRunRecord {
  snapshot: AgentRunSnapshot
  context: AgentExecutionContext | null
  handles: Map<string, AgentWorkerHandle>
  capabilityByIdentity: Map<string, string>
  /** One pending and one in-flight progress write per run; see scheduleProgress. */
  progressTimer: ReturnType<typeof setTimeout> | null
  progressWrite: Promise<void> | null
  /** Latest worker whose steps no row write has shown yet. */
  progressWorker: AgentWorkerResult | null
  children: Set<string>
  pendingChildCreations: number
  cancelled: boolean
  cancellationEpoch: number
  finalizing: boolean
  finalized: boolean
  persistedArtifacts: Set<string>
  artifactsUnloaded: boolean
}

type RequestMetadata = { requestId?: string; requestHash?: string }

interface CreateRunOptions {
  parentRunId?: string
  parentKind?: 'delegate' | 'follow_up'
  depth: number
  cancellationEpoch: number
  resumeSessionId?: string
  resumedFromRunId?: string
  requestId?: string
  requestHash?: string
}

export interface AgentServiceDeps extends AgentCardsDeps {
  getCatalog: typeof getAgentIdentityCatalog
  startWorker: typeof startAgentWorker
  sendTextRaw(chatId: string, text: string): Promise<unknown>
  writeArtifact(path: string, value: unknown): void
  writeTextArtifact(path: string, value: string): void
  readTextArtifact(name: string, label: string): string
  loadArtifacts(): AgentRunSnapshot[]
}

const DEFAULT_DEPS: AgentServiceDeps = {
  ...agentCardsDeps,
  getCatalog: getAgentIdentityCatalog,
  startWorker: startAgentWorker,
  sendTextRaw: feishu.sendTextRaw,
  writeArtifact: writeJsonStateAtomic,
  writeTextArtifact: writeStateFileAtomic,
  readTextArtifact,
  loadArtifacts: loadAgentRunArtifacts,
}

export class AgentService {
  readonly presentation: AgentCards
  private readonly runs = new Map<string, AgentRunRecord>()
  private readonly capabilities = new Map<string, AgentPrincipal>()
  private readonly cancellationEpochBySession = new Map<string, number>()
  private readonly startingNativeSessions = new Set<string>()
  private readonly pendingRunCreations = new Set<Promise<AgentRunSnapshot>>()
  private readonly requests = new Map<string, { hash: string; promise: Promise<AgentRunSnapshot> }>()
  private shuttingDown = false
  private retentionSweep: ReturnType<typeof setInterval> | null = null

  constructor(private readonly deps: AgentServiceDeps = DEFAULT_DEPS) {
    this.presentation = new AgentCards(deps)
    this.loadDurableRuns()
    // Prompt/output retention must also advance while the daemon stays up for
    // more than 30 days; boot alone only catches restarts.
    this.retentionSweep = setInterval(() => this.sweepRunText(), RUN_RETENTION_SWEEP_MS)
    this.retentionSweep.unref?.()
  }

  /** 每日清理。磁盘正文删掉后，内存里同一 run 的正文也按「已清理」返回，不能在 30 天后继续从内存回吐明文；
   * 清单先于删除写入，所以删除失败的 run 同样按已清理处理。清单读不出时本轮跳过（上面已记日志）。 */
  private sweepRunText(now = Date.now()): void {
    try { pruneExpiredRunArtifacts(AGENT_RUNS_DIR, now) }
    catch (e) { logError('agent-service: retention sweep failed', e) }
    let pruned: Set<string>
    try { pruned = loadPrunedRunIds() } catch { return }
    for (const run of this.runs.values()) {
      if (!pruned.has(run.snapshot.runId) || !isTerminal(run.snapshot.status)) continue
      markRunTextPruned(run.snapshot)
      run.artifactsUnloaded = false
    }
  }

  rootPrincipal(session: Session): Extract<AgentPrincipal, { kind: 'session' }> {
    return { kind: 'session', session, depth: -1 }
  }

  projectPrincipal(context: AgentExecutionContext): AgentPrincipal {
    if (context.owner.kind !== 'project') throw new Error('project principal requires project ownership')
    return { kind: 'project', context, depth: -1 }
  }

  principalForCapability(capability: string): AgentPrincipal | null {
    return this.capabilities.get(capability) ?? null
  }

  /** 会话取消代次（stop/kill/restart、停机时前进）。`/agents` 请求鉴权时记下，读完请求体或外部探测之后核对：
   * 变了说明期间会话已停止，不能沿用旧身份新建任务或改配置。 */
  cancellationEpochFor(principal: AgentPrincipal): number {
    const owner = principal.kind === 'session'
      ? { kind: 'session' as const, name: principal.session.sessionName, chatId: principal.session.chatId, workDir: principal.session.workDir }
      : principal.context.owner
    return this.currentCancellationEpoch({ owner })
  }

  startRun(principal: AgentPrincipal, request: AgentRunRequest): Promise<AgentRunSnapshot> {
    return this.withRequestId(principal, request, 'run', metadata => this.startRunOnce(principal, request, metadata))
  }

  private async startRunOnce(principal: AgentPrincipal, request: AgentRunRequest, metadata: RequestMetadata): Promise<AgentRunSnapshot> {
    this.assertAcceptingRuns()
    requireAgentDescription(request.description)
    if (request.sessionId !== undefined) {
      if (!request.sessionId.trim()) throw new Error('agent session_id must be a non-empty string')
      if (request.identityIds.length > 1) throw new Error('agent session continuation accepts at most one identity_id')
      const history = this.findSessionHistory(principal, request.sessionId)
      const selected = request.identityIds[0] ? this.requireIdentity(principal, request.identityIds[0]) : undefined
      return this.resumeRun(principal, request, metadata, history, selected)
    }
    const context = agentPrincipalContext(principal)
    return this.createRun(context, request, {
      ...metadata,
      ...this.delegationParent(principal),
      depth: principal.depth + 1,
      cancellationEpoch: this.currentCancellationEpoch(context),
    })
  }

  followUp(principal: AgentPrincipal, runId: string, request: AgentFollowUpRequest): Promise<AgentRunSnapshot> {
    return this.withRequestId(principal, request, `follow-up:${runId}`, metadata => this.followUpOnce(principal, runId, request, metadata))
  }

  private async followUpOnce(
    principal: AgentPrincipal,
    runId: string,
    request: AgentFollowUpRequest,
    metadata: RequestMetadata,
  ): Promise<AgentRunSnapshot> {
    this.assertAcceptingRuns()
    requireAgentDescription(request.description)
    const source = this.runs.get(runId)
    if (!source) throw new Error(`agent run not found: ${runId}`)
    this.assertResumeProject(principal, source)
    if (!this.withinResumeScope(principal, source)) throw new Error(`agent run not found: ${runId}`)
    const worker = source.snapshot.workers.length === 1 ? source.snapshot.workers[0] : selectWorker(source.snapshot, request.identityId)
    if (source.handles.get(worker.identityId)?.isAlive?.()) {
      throw new Error('Agent process has not stopped; cannot start follow-up yet')
    }
    if (!worker.sessionId) throw new Error(`${worker.identityName} has no resumable native session id`)
    this.findSessionHistory(principal, worker.sessionId)
    const selected = request.identityId ? this.requireIdentity(principal, request.identityId) : undefined
    return this.resumeRun(principal, {
      ...request, identityIds: request.identityId ? [request.identityId] : [], sessionId: worker.sessionId,
    }, metadata, { run: source, worker }, selected)
  }

  private requireIdentity(principal: AgentPrincipal, id: string): AgentIdentity {
    assertAgentIdentityIdAllowed(id)
    const identity = this.deps.getCatalog(agentPrincipalContext(principal).codexAccountId).identities.find(item => item.id === id)
    if (!identity) throw new Error(`agent identity not found: ${id}`)
    assertAgentSourceAllowed(identity.tokenSourceId)
    if (identity.status !== 'ready') throw new Error(`${identity.displayName}: ${identity.reason ?? identity.status}`)
    return identity
  }

  private async resumeRun(
    principal: AgentPrincipal, request: AgentRunRequest, metadata: RequestMetadata,
    history: { run: AgentRunRecord; worker: AgentWorkerResult }, selected?: AgentIdentity,
  ): Promise<AgentRunSnapshot> {
    const context = agentPrincipalContext(principal)
    this.assertResumeProject(principal, history.run)
    if (!selected) {
      assertAgentIdentityIdAllowed(history.worker.identityId)
      assertAgentSourceAllowed(history.worker.tokenSourceId)
    }
    const identity = selected ?? this.requireIdentity(principal, history.worker.identityId)
    if (identity.provider !== history.worker.provider) throw new Error('native session belongs to a different Agent backend')
    const sameOwner = agentOwnerKey(agentRunOwner(history.run.snapshot)) === agentOwnerKey(context.owner)
    const effort = request.effort ?? (history.worker.identityId === identity.id ? history.worker.effort : undefined)
    const workDir = request.workDir ?? history.run.snapshot.workDir
    // 同归属续跑保持链上的展示方式（静默续静默、有卡续有卡）；跨归属续跑不继承，
    // 由 createRun 取调用方归属的默认值：项目调用默认静默，会话委派始终有卡。
    const inherited = !sameOwner ? undefined
      : isSilentAgentRun(history.run.snapshot) && context.owner.kind === 'project' ? 'silent' as const : 'card' as const
    const display = request.display ?? inherited
    const releaseSession = this.reserveNativeSession({ provider: identity.provider, sessionId: request.sessionId! })
    try {
      return await this.createRun(context, {
        identityIds: [identity.id], description: request.description, prompt: request.prompt, effort, workDir,
        requesterOpenId: request.requesterOpenId, display,
      }, {
        ...metadata,
        ...(principal.kind === 'worker' ? this.delegationParent(principal)
          : sameOwner ? { parentRunId: history.run.snapshot.runId, parentKind: 'follow_up' as const } : {}),
        depth: principal.depth + 1,
        resumedFromRunId: history.run.snapshot.runId,
        cancellationEpoch: this.currentCancellationEpoch(context),
        resumeSessionId: request.sessionId!,
      })
    } finally {
      releaseSession()
    }
  }

  async answer(
    principal: AgentPrincipal,
    runId: string,
    request: AgentAnswerRequest,
  ): Promise<AgentRunSnapshot> {
    if (agentPrincipalContext(principal).owner.kind === 'project') throw new Error(PROJECT_AGENT_INPUT_ERROR)
    const run = this.requireMutableDescendant(principal, runId)
    const worker = selectWorker(run.snapshot, request.identityId)
    if (worker.status !== 'needs_input' || !worker.pendingInput) {
      throw new Error(`${worker.identityName} is not waiting for input`)
    }
    if (worker.pendingInput.requestId !== request.requestId) {
      throw new Error(`input request mismatch: expected ${worker.pendingInput.requestId}`)
    }
    const handle = run.handles.get(worker.identityId)
    if (!handle) throw new Error('waiting agent process is no longer alive; start a follow-up run')
    handle.answer(request.requestId, request.answers)
    const nextInput = handle.pendingInput()
    worker.status = nextInput ? 'needs_input' : 'running'
    if (nextInput) worker.pendingInput = nextInput
    else delete worker.pendingInput
    delete worker.queuedReason
    this.refreshNonterminalStatus(run)
    this.persistOrLog(run)
    await this.updateWorkerCard(run, worker)
    return this.readSnapshot(run)
  }

  getRun(principal: AgentPrincipal, runId: string): AgentRunSnapshot {
    return this.readSnapshot(this.requireAccessibleRun(principal, runId))
  }

  async cancelRun(principal: AgentPrincipal, runId: string, reason = 'agent run cancelled'): Promise<boolean> {
    const run = this.requireMutableDescendant(principal, runId)
    if (!this.treeHasActiveRun(run)) return false
    await this.cancelTree(run, reason)
    return true
  }

  async cancelSessionRuns(sessionName: string, chatId: string, reason: string): Promise<void> {
    this.bumpCancellationEpoch(sessionName, chatId)
    const roots = [...this.runs.values()].filter(run =>
      agentRunOwner(run.snapshot).kind === 'session'
      && run.snapshot.sessionName === sessionName
      && run.snapshot.chatId === chatId
      && !run.snapshot.parentRunId
      && this.treeHasActiveRun(run))
    const results = await Promise.allSettled(roots.map(run => this.cancelTree(run, reason)))
    throwCancellationFailures(results)
  }

  async cancelProjectRunFromCard(runId: string, chatId: string, messageId: string, userId: string): Promise<boolean> {
    const run = this.runs.get(runId)
    if (!run || agentRunOwner(run.snapshot).kind !== 'project' || !userId || !messageId
      || run.snapshot.chatId !== chatId || run.snapshot.cardMessageId !== messageId) {
      throw new Error('项目任务卡片无效或不属于当前对话 ID（chat_id）')
    }
    return this.cancelRun(this.projectPrincipal({ owner: agentRunOwner(run.snapshot) }), runId, '用户通过项目任务卡取消')
  }

  private async withRequestId(
    principal: AgentPrincipal, request: AgentRunRequest | AgentFollowUpRequest, operation: string,
    action: (metadata: RequestMetadata) => Promise<AgentRunSnapshot>,
  ): Promise<AgentRunSnapshot> {
    if ((request.requestId || request.requesterOpenId) && principal.kind !== 'project') {
      throw new Error('request_id and requester_open_id require explicit project mode')
    }
    if (!request.requestId) return action({})
    const ownerKey = agentOwnerKey(agentPrincipalContext(principal).owner)
    const key = JSON.stringify([ownerKey, request.requestId])
    const hash = createHash('sha256').update(JSON.stringify({ operation,
      prompt: request.prompt, description: request.description, effort: request.effort, workDir: request.workDir,
      requesterOpenId: request.requesterOpenId, display: request.display,
      identityIds: 'identityIds' in request ? request.identityIds : undefined,
      identityId: 'identityId' in request ? request.identityId : undefined,
      sessionId: 'sessionId' in request ? request.sessionId : undefined,
    })).digest('hex')
    const previous = [...this.runs.values()].find(run => run.snapshot.requestId === request.requestId
      && agentOwnerKey(agentRunOwner(run.snapshot)) === ownerKey)
    if (previous) {
      if (previous.snapshot.requestHash !== hash) throw new Error('request_id was already used with different input')
      return this.readSnapshot(previous)
    }
    const pending = this.requests.get(key)
    if (pending) {
      if (pending.hash !== hash) throw new Error('request_id is in use with different input')
      return pending.promise
    }
    const promise = Promise.resolve().then(() => action({ requestId: request.requestId, requestHash: hash }))
    this.requests.set(key, { hash, promise })
    try { return await promise }
    finally { this.requests.delete(key) }
  }

  async shutdown(reason: string): Promise<void> {
    if (this.retentionSweep) { clearInterval(this.retentionSweep); this.retentionSweep = null }
    // Close admission before the first await, including runs still opening a
    // card that have not entered the durable run registry yet.
    this.shuttingDown = true
    const sessions = new Set([...this.runs.values()].map(run => `${run.snapshot.sessionName}\u0000${run.snapshot.chatId}`))
    for (const key of sessions) {
      const [sessionName, chatId] = key.split('\u0000')
      this.bumpCancellationEpoch(sessionName, chatId)
    }
    const roots = [...this.runs.values()].filter(run => !run.snapshot.parentRunId && this.treeHasActiveRun(run))
    const results = await Promise.allSettled([
      ...roots.map(run => this.cancelTree(run, reason)),
      // A failed creation already rejected to its own caller; it must not abort shutdown.
      ...[...this.pendingRunCreations].map(creation => creation.then(
        () => {},
        error => logError('agent-service: pending run creation failed during shutdown', error),
      )),
    ])
    const remaining = [...this.runs.values()].flatMap(run => [...run.handles.values()])
    const remainingResults = results.some(result => result.status === 'rejected')
      ? [] : await Promise.allSettled(remaining.map(handle => handle.cancel(reason)))
    throwCancellationFailures([...results, ...remainingResults])
    for (const chatId of new Set([...this.runs.values()].map(run => run.snapshot.chatId))) {
      await this.presentation.closeChat(chatId)
    }
  }

  private assertAcceptingRuns(): void {
    if (this.shuttingDown) throw new Error('Agent service is shutting down; cannot start new runs')
  }

  private delegationParent(principal: AgentPrincipal): Pick<CreateRunOptions, 'parentRunId' | 'parentKind'> {
    if (principal.kind !== 'worker') return {}
    const parent = this.requireAccessibleRun(principal, principal.runId)
    if (!parent.capabilityByIdentity.has(principal.identityId)) throw new Error('calling Agent capability is no longer active')
    return { parentRunId: parent.snapshot.runId, parentKind: 'delegate' }
  }

  private createRun(
    context: AgentExecutionContext,
    request: AgentRunRequest,
    options: CreateRunOptions,
  ): Promise<AgentRunSnapshot> {
    const parent = options.parentRunId ? this.runs.get(options.parentRunId) : undefined
    if (parent) parent.pendingChildCreations++
    const creation = this.createRunInternal(context, request, options)
    this.pendingRunCreations.add(creation)
    const settled = () => {
      this.pendingRunCreations.delete(creation)
      if (parent) parent.pendingChildCreations--
    }
    void creation.then(settled, settled)
    return creation
  }

  private async createRunInternal(
    context: AgentExecutionContext,
    request: AgentRunRequest,
    options: CreateRunOptions,
  ): Promise<AgentRunSnapshot> {
    const { owner } = context
    let parent: AgentRunRecord | undefined
    if (options.parentRunId) {
      parent = this.runs.get(options.parentRunId)
      if (!parent) throw new Error(`parent agent run not found: ${options.parentRunId}`)
      this.assertSameOwner(parent, context)
    }
    const ancestorEpochs: Array<[AgentRunRecord, number]> = []
    for (let ancestor = parent; ancestor; ancestor = ancestor.snapshot.parentRunId ? this.runs.get(ancestor.snapshot.parentRunId) : undefined) {
      ancestorEpochs.push([ancestor, ancestor.cancellationEpoch])
    }
    const requestedWorkDir = request.workDir ?? (options.parentKind === 'delegate' ? parent?.snapshot.workDir : undefined)
    const workDir = options.resumeSessionId
      ? resolveAgentResumeWorkDir(owner.workDir, requestedWorkDir)
      : resolveAgentWorkDir(owner.workDir, requestedWorkDir)
    const admittedWorkDir = realpathSync(workDir)
    const codexAccountId = context.codexAccountId
    const catalog = this.deps.getCatalog(codexAccountId)
    const identities = request.identityIds.map(id => {
      assertAgentIdentityIdAllowed(id)
      const identity = catalog.identities.find(item => item.id === id)
      if (!identity) throw new Error(`agent identity not found: ${id}`)
      assertAgentSourceAllowed(identity.tokenSourceId)
      if (identity.status !== 'ready') throw new Error(`${identity.displayName}: ${identity.reason ?? identity.status}`)
      return identity
    })
    // No worker would ever report a state, so the run and its card would stay queued forever.
    if (!identities.length) throw new Error('agent run requires at least one identity')
    const display = resolveRunDisplay(request.display, owner.kind)
    const silent = display === 'silent'
    const workers = identities.map(identity => workerSnapshot(
      identity,
      resolveEffort(identity, request.effort),
      options.resumeSessionId,
    ))
    const runId = `agent_${randomUUID()}`
    const snapshot: AgentRunSnapshot = {
      runId,
      codexAccountId,
      owner: { ...owner },
      sessionName: owner.name,
      chatId: owner.chatId,
      sessionWorkDir: owner.workDir,
      ...(options.requestId ? { requestId: options.requestId, requestHash: options.requestHash } : {}),
      // requester_open_id is request-hash input only; it is never persisted or
      // exposed, so a leaked state file cannot attribute a run to a user.
      workDir,
      prompt: request.prompt,
      description: requireAgentDescription(request.description),
      ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
      ...(options.parentKind ? { parentKind: options.parentKind } : {}),
      ...(options.resumedFromRunId ? { resumedFromRunId: options.resumedFromRunId } : {}),
      ...(silent ? { display: 'silent' as const } : {}),
      depth: options.depth,
      status: 'queued',
      workers,
      createdAt: new Date().toISOString(),
    }
    const run: AgentRunRecord = {
      snapshot,
      context,
      handles: new Map(),
      capabilityByIdentity: new Map(),
      progressTimer: null,
      progressWrite: null,
      progressWorker: null,
      children: new Set(),
      pendingChildCreations: 0,
      cancelled: false,
      cancellationEpoch: 0,
      finalizing: false,
      finalized: false,
      persistedArtifacts: new Set(),
      artifactsUnloaded: false,
    }
    // Agent 没有启动，不存在重复执行：这条失败记录不占 request_id，调用方用同一编号重试会重新执行。
    const failBeforeStart = async (reason: string): Promise<void> => {
      delete snapshot.requestId
      delete snapshot.requestHash
      for (const worker of workers) {
        worker.status = 'failed'
        worker.error = reason
      }
      // The caller must receive the original error, not a secondary bookkeeping or notice failure.
      await this.finalizeRun(run, 'failed', reason)
        .catch(finalizeError => logError('agent-service: start failure finalization failed', finalizeError))
    }
    if (!silent) {
      try {
        await this.presentation.add(snapshot)
      } catch (error) {
        this.runs.set(runId, run)
        if (options.parentRunId) parent?.children.add(runId)
        const reason = `Agent 卡片初始化失败，Agent 未启动: ${messageOf(error)}`
        await failBeforeStart(reason)
        await this.deps.sendTextRaw(owner.chatId, `❌ ${reason}`)
          .catch(noticeError => logError('agent-service: card init failure notice failed', noticeError))
        throw error
      }
    }
    this.runs.set(runId, run)
    if (options.parentRunId) parent?.children.add(runId)
    const invalidated = this.shuttingDown || this.currentCancellationEpoch(context) !== options.cancellationEpoch
      || ancestorEpochs.some(([ancestor, epoch]) => ancestor.cancellationEpoch !== epoch)
    if (invalidated) {
      run.cancelled = true
      const reason = '任务已在启动前取消'
      for (const worker of run.snapshot.workers) {
        worker.status = 'cancelled'
        worker.error = reason
        worker.finishedAt = new Date().toISOString()
      }
      this.persistOrLog(run)
      await Promise.all(run.snapshot.workers.map(worker => this.updateWorkerCard(run, worker)))
      await this.finalizeRun(run, 'cancelled', reason)
      return this.readSnapshot(run)
    }
    try { this.persist(run) }
    catch (error) {
      await failBeforeStart(`任务记录保存失败，Agent 未启动: ${messageOf(error)}`)
      throw error
    }
    for (const identity of identities) {
      const resumeSessionId = options.resumeSessionId
      void this.executeWorker(run, identity, request.prompt, admittedWorkDir, resumeSessionId).catch(error => {
        logError('agent-service: worker crashed', error)
      })
    }
    return this.readSnapshot(run)
  }

  private async executeWorker(
    run: AgentRunRecord,
    identity: AgentIdentity,
    prompt: string,
    admittedWorkDir: string,
    resumeSessionId?: string,
  ): Promise<void> {
    const worker = run.snapshot.workers.find(item => item.identityId === identity.id)!
    if (run.cancelled) return
    let capability = ''
    try {
      capability = randomBytes(32).toString('base64url')
      this.capabilities.set(capability, {
        kind: 'worker',
        context: run.context!,
        runId: run.snapshot.runId,
        identityId: identity.id,
        depth: run.snapshot.depth,
      })
      run.capabilityByIdentity.set(identity.id, capability)
      worker.status = 'running'
      worker.startedAt = new Date().toISOString()
      delete worker.queuedReason
      this.refreshNonterminalStatus(run)
      this.persist(run)
      await this.updateWorkerCard(run, worker)
      if (run.cancelled) return
      this.assertSameOwner(run, run.context!)
      // Card creation and updates may wait while directories are removed or replaced by symlinks.
      const validatedWorkDir = resumeSessionId
        ? resolveAgentResumeWorkDir(run.context!.owner.workDir, run.snapshot.workDir)
        : resolveAgentWorkDir(run.context!.owner.workDir, run.snapshot.workDir)
      if (validatedWorkDir !== run.snapshot.workDir || realpathSync(validatedWorkDir) !== admittedWorkDir) {
        throw new Error('agent work_dir changed before the worker could start')
      }
      const handle = this.deps.startWorker({
        identity,
        codexAccountId: run.snapshot.codexAccountId,
        effort: worker.effort as AgentReasoningEffort,
        workDir: run.snapshot.workDir,
        prompt,
        description: run.snapshot.description,
        resumeSessionId,
        projectBound: run.context!.owner.kind === 'project',
        ...(run.context!.owner.kind === 'session'
          ? { developerInstructions: run.context!.sessionInstructions!(identity.provider) } : {}),
        profile: fullAgentProfile(feishu.projectProfileForDirectory(run.snapshot.workDir)),
        ...(process.env.LODESTAR_DISABLE_SKILL_SYNC === '1' ? {} : { managedSkillPluginPath: MANAGED_CLAUDE_PLUGIN_DIR }),
        hostEnv: {
          LODESTAR_AGENT_URL: agentApiUrl(config.notify.bind, config.notify.port),
          LODESTAR_AGENT_CAPABILITY: capability,
        },
        callbacks: {
          onNeedsInput: request => {
            if (run.cancelled) return
            if (run.context!.owner.kind === 'project') throw new Error(PROJECT_AGENT_INPUT_ERROR)
            worker.status = 'needs_input'
            worker.pendingInput = request
            this.refreshNonterminalStatus(run)
            this.persistOrLog(run)
            void this.updateWorkerCard(run, worker)
              .catch(error => logError('agent-service: input request card update failed', error))
          },
          onProgress: step => this.recordStep(run, worker, step),
          onUsageSession: run.context!.owner.kind === 'session' ? run.context!.rememberUsage : undefined,
          onCodexAccount: accountId => {
            if (run.cancelled) return
            worker.codexAccountId = accountId
            this.persistOrLog(run)
          },
          onSession: sessionId => {
            if (worker.sessionId === sessionId) return
            worker.sessionId = sessionId
            this.persistOrLog(run)
          },
        },
      })
      run.handles.set(identity.id, handle)
      const result = await handle.done
      if (run.cancelled) return
      this.dropPendingProgress(run, worker)
      worker.output = result.output
      worker.outputTruncated = result.outputTruncated
      worker.sessionId = result.sessionId
      worker.checkpointId = result.checkpointId
      worker.durationMs = result.durationMs
      worker.usage = result.usage
      worker.finishedAt = new Date().toISOString()
      delete worker.pendingInput
      if (run.cancelled) return
      worker.status = 'completed'
      this.persistOrLog(run)
      await this.updateWorkerCard(run, worker)
    } catch (error) {
      if (error instanceof AgentWorkerFailure) {
        worker.output = error.output
        worker.outputTruncated = false
        if (error.sessionId) worker.sessionId = error.sessionId
        this.persistOrLog(run)
      }
      if (!run.cancelled) {
        this.dropPendingProgress(run, worker)
        worker.status = 'failed'
        worker.error = messageOf(error)
        worker.finishedAt = new Date().toISOString()
        if (worker.startedAt) worker.durationMs = Date.now() - Date.parse(worker.startedAt)
        delete worker.pendingInput
        this.persistOrLog(run)
        await this.updateWorkerCard(run, worker)
      }
    } finally {
      if (!run.handles.get(identity.id)?.isAlive?.()) {
        run.handles.delete(identity.id)
      }
      if (capability) this.capabilities.delete(capability)
      run.capabilityByIdentity.delete(identity.id)
      this.recomputeRun(run)
    }
  }

  private recordStep(run: AgentRunRecord, worker: AgentWorkerResult, step: AgentStep): void {
    if (run.cancelled || run.finalizing || run.finalized || isWorkerTerminal(worker.status)) return
    worker.steps.push(step)
    if (worker.steps.length > MAX_WORKER_STEPS) worker.steps.splice(0, worker.steps.length - MAX_WORKER_STEPS)
    this.scheduleProgress(run, worker)
  }

  /** The row is rendered from the whole run, so a write queued for an older step shows
   * nothing a newer one does not. Every worker used to queue its own write per interval;
   * once a write took longer than the interval the queue only grew, and the terminal
   * update and every other message of the chat waited behind it. Now at most one progress
   * write is in flight and one is pending per run. */
  private scheduleProgress(run: AgentRunRecord, worker: AgentWorkerResult): void {
    run.progressWorker = worker
    if (run.progressTimer || run.progressWrite) return
    run.progressTimer = setTimeout(() => {
      run.progressTimer = null
      const pending = run.progressWorker
      run.progressWorker = null
      if (!pending || run.cancelled || run.finalizing || run.finalized) return
      run.progressWrite = this.updateWorkerCard(run, pending, 'progress')
        .catch(error => logError('agent-service: progress card update failed', error))
        .finally(() => {
          run.progressWrite = null
          // Steps recorded during the write are shown by one follow-up write.
          if (run.progressWorker && !run.cancelled && !run.finalizing && !run.finalized) {
            this.scheduleProgress(run, run.progressWorker)
          }
        })
    }, 250)
  }

  /** A worker's own state update shows its steps; its pending progress is redundant. */
  private dropPendingProgress(run: AgentRunRecord, worker: AgentWorkerResult): void {
    if (run.progressWorker === worker) run.progressWorker = null
  }

  private clearProgress(run: AgentRunRecord): void {
    if (run.progressTimer) clearTimeout(run.progressTimer)
    run.progressTimer = null
    run.progressWorker = null
  }

  private refreshNonterminalStatus(run: AgentRunRecord): void {
    if (run.cancelled) return
    if (run.snapshot.workers.some(worker => worker.status === 'needs_input')) run.snapshot.status = 'needs_input'
    else if (run.snapshot.workers.some(worker => worker.status === 'running')) run.snapshot.status = 'running'
    else run.snapshot.status = 'queued'
    delete run.snapshot.finishedAt
  }

  private recomputeRun(run: AgentRunRecord): void {
    if (run.cancelled || run.finalized || run.finalizing) return
    const workers = run.snapshot.workers
    if (workers.some(worker => worker.status === 'needs_input' || worker.status === 'running' || worker.status === 'queued')) {
      this.refreshNonterminalStatus(run)
      this.persistOrLog(run)
      return
    }
    const status: AgentRunStatus = workers.some(worker => worker.status === 'failed') ? 'failed' : 'completed'
    void this.finalizeRun(run, status, status === 'failed' ? '一个或多个 Agent 失败' : undefined).catch(error => {
      run.finalizing = false
      run.finalized = false
      run.snapshot.status = 'failed'
      run.snapshot.error = `Agent terminal persistence failed: ${messageOf(error)}`
      logError('agent-service: terminal finalization failed', error)
      if (isSilentAgentRun(run.snapshot)) return
      void this.deps.sendTextRaw(run.snapshot.chatId, `❌ agent ${run.snapshot.runId} 收尾失败: ${messageOf(error)}`)
        .catch(deliveryError => logError('agent-service: terminal failure delivery failed', deliveryError))
    })
  }

  private async cancelTree(run: AgentRunRecord, reason: string): Promise<void> {
    // Include children whose card creation has not yet joined the durable tree.
    run.cancellationEpoch++
    const activeSelf = (!isTerminal(run.snapshot.status) && !run.cancelled) || run.handles.size > 0
    const failures: PromiseSettledResult<void>[] = []
    if (activeSelf) {
      run.cancelled = true
      this.clearProgress(run)
      for (const capability of run.capabilityByIdentity.values()) this.capabilities.delete(capability)
      run.capabilityByIdentity.clear()
    }
    const visited = new Set<string>()
    while (true) {
      const children = [...run.children]
        .map(childId => this.runs.get(childId))
        .filter((child): child is AgentRunRecord => !!child && !visited.has(child.snapshot.runId) && this.treeHasActiveRun(child))
      if (children.length === 0) break
      for (const child of children) visited.add(child.snapshot.runId)
      const results = await Promise.allSettled(children.map(child => this.cancelTree(child, reason)))
      failures.push(...results)
      if (results.some(result => result.status === 'rejected')) break
    }
    if (!activeSelf) { throwCancellationFailures(failures); return }
    failures.push(...await Promise.allSettled([...run.handles].map(async ([identityId, handle]) => {
      await handle.cancel(reason)
      if (handle.isAlive?.()) throw new Error(`${identityId}: Agent process is still alive after cancellation`)
      run.handles.delete(identityId)
    })))
    const failure = failures.some(result => result.status === 'rejected') ? cancellationError(failures) : null
    const settledWorkers: AgentWorkerResult[] = []
    for (const worker of run.snapshot.workers) {
      if (!isWorkerTerminal(worker.status)) {
        // 没确认退出的进程留着句柄：再次取消会接着停它，退出之前它的原生会话也不能续接。
        const unstopped = failure !== null && this.mayStillRun(run, worker)
        worker.status = unstopped ? 'failed' : 'cancelled'
        worker.error = unstopped ? failure.message : reason
        worker.finishedAt = new Date().toISOString()
        delete worker.pendingInput
        settledWorkers.push(worker)
      }
    }
    if (failure) {
      // 调用方要收到的是取消失败，不是随后记账的失败。
      await this.finalizeRun(run, 'failed', failure.message)
        .catch(error => logError('agent-service: failed cancellation finalization failed', error))
      if (!isSilentAgentRun(run.snapshot)) {
        await this.deps.sendTextRaw(run.snapshot.chatId, `❌ Agent 取消未完成: ${failure.message}`)
          .catch(deliveryError => logError('agent-service: cancellation failure notice failed', deliveryError))
      }
      throw failure
    }
    await Promise.all(settledWorkers.map(worker => this.updateWorkerCard(run, worker)))
    await this.finalizeRun(run, 'cancelled', reason)
  }

  private async finalizeRun(run: AgentRunRecord, status: AgentRunStatus, error?: string): Promise<void> {
    if (run.finalized || run.finalizing) return
    run.finalizing = true
    this.clearProgress(run)
    run.snapshot.status = status
    run.snapshot.finishedAt = new Date().toISOString()
    if (error) run.snapshot.error = error
    if (!isSilentAgentRun(run.snapshot)) {
      try {
        await this.presentation.update(run.snapshot, true)
      } catch (presentationError) {
        this.recordPresentationError(run, `agent card finalization failed: ${messageOf(presentationError)}`)
      }
    }
    run.finalizing = false
    this.persist(run)
    run.finalized = true
    this.pruneRunArtifacts()
    if (run.snapshot.presentationErrors?.length) {
      const details = run.snapshot.presentationErrors.map((detail, index) => `${index + 1}. ${detail}`).join('\n')
      const preview = details.length > 3000 ? `${details.slice(0, 3000)}\n…完整错误已保存在任务记录中。` : details
      await this.deps.sendTextRaw(
        run.snapshot.chatId,
        `⚠️ 委派卡片出现更新错误 · ${run.snapshot.description ?? run.snapshot.runId}\n结果已保存，卡片更新期间出现 ${run.snapshot.presentationErrors.length} 个错误：\n${preview}\n任务：${run.snapshot.runId}`,
      ).catch(error => logError('agent-service: warning delivery failed', error))
    }
  }

  private async updateWorkerCard(
    run: AgentRunRecord,
    worker: AgentWorkerResult,
    purpose: 'state' | 'progress' = 'state',
  ): Promise<void> {
    if (run.finalized || isSilentAgentRun(run.snapshot)) return
    const previousMessageId = run.snapshot.cardMessageId
    try {
      await this.presentation.update(run.snapshot, false, purpose === 'progress')
    } catch (error) {
      this.recordPresentationError(run, `agent worker card update failed (${worker.identityName}): ${messageOf(error)}`)
    } finally {
      if (run.snapshot.cardMessageId !== previousMessageId) this.persistOrLog(run)
    }
  }

  private recordPresentationError(run: AgentRunRecord, detail: string): void {
    const errors = run.snapshot.presentationErrors ?? []
    if (!errors.includes(detail)) errors.push(detail)
    run.snapshot.presentationErrors = errors
    logError('agent-service: worker presentation failed', detail)
  }

  private persist(run: AgentRunRecord): void {
    if (!run.snapshot.promptArtifact) run.snapshot.promptArtifact = `${run.snapshot.runId}.prompt.txt`
    this.persistTextArtifact(run, run.snapshot.promptArtifact, run.snapshot.prompt)
    for (const worker of run.snapshot.workers) {
      if (!worker.output) continue
      if (!worker.outputArtifact) {
        const identityHash = createHash('sha256').update(worker.identityId).digest('hex').slice(0, 16)
        worker.outputArtifact = `${run.snapshot.runId}.${identityHash}.output.txt`
      }
      this.persistTextArtifact(run, worker.outputArtifact, worker.output)
    }
    const durable = cloneSnapshot(run.snapshot)
    durable.prompt = ''
    for (const worker of durable.workers) worker.output = ''
    this.deps.writeArtifact(join(AGENT_RUNS_DIR, `${run.snapshot.runId}.json`), durable)
  }

  /** 启动之后的状态没写进磁盘时只记日志：任务和进程的真实状态在内存里，不能因此停在旧状态、变成失败或被中断。
   * 下次状态变化会再写，收尾时仍写不进才由 finalizeRun 的调用方报告。 */
  private persistOrLog(run: AgentRunRecord): void {
    try { this.persist(run) }
    catch (error) { logError('agent-service: run state write failed', error) }
  }

  private persistTextArtifact(run: AgentRunRecord, name: string, value: string): void {
    if (run.persistedArtifacts.has(name)) return
    assertArtifactName(name)
    this.deps.writeTextArtifact(join(AGENT_RUNS_DIR, name), value)
    run.persistedArtifacts.add(name)
  }

  private readSnapshot(run: AgentRunRecord): AgentRunSnapshot {
    const snapshot = cloneSnapshot(run.snapshot)
    if (run.artifactsUnloaded) hydrateSnapshotArtifacts(snapshot, snapshot.runId, this.deps.readTextArtifact)
    return snapshot
  }

  private requireAccessibleRun(principal: AgentPrincipal, runId: string): AgentRunRecord {
    const run = this.runs.get(runId)
    if (!run || !this.canAccess(principal, run)) throw new Error(`agent run not found: ${runId}`)
    this.assertSameOwner(run, agentPrincipalContext(principal))
    if (!run.context) run.context = agentPrincipalContext(principal)
    return run
  }

  private assertResumeProject(principal: AgentPrincipal, run: AgentRunRecord): void {
    const caller = agentPrincipalContext(principal).owner
    const origin = agentRunOwner(run.snapshot)
    if (caller.chatId !== origin.chatId || workspaceKey(caller.workDir) !== workspaceKey(origin.workDir)) {
      throw new Error('agent session belongs to a different project or conversation ID (chat_id); resuming across projects or conversation IDs is not allowed')
    }
  }

  private findSessionHistory(principal: AgentPrincipal, sessionId: string): {
    run: AgentRunRecord; worker: AgentWorkerResult
  } {
    const matches = [...this.runs.values()].flatMap(run => run.snapshot.workers
      .filter(worker => worker.sessionId === sessionId)
      .map(worker => ({ run, worker })))
    if (!matches.length) throw new Error('agent session ownership is unknown; only sessions registered under this project and conversation ID (chat_id) can be resumed')
    for (const { run } of matches) this.assertResumeProject(principal, run)
    // A worker capability may only resume native sessions inside its own run
    // subtree; siblings and ancestors stay invisible.
    const accessible = matches.filter(({ run }) => this.withinResumeScope(principal, run))
    if (!accessible.length) throw new Error('agent session is outside this worker capability')
    if (new Set(accessible.map(({ worker }) => worker.provider)).size > 1) {
      throw new Error('native session id has conflicting backend records; its unique identity cannot be established')
    }
    // Session/project bindings can share a native id within one project and conversation ID (chat_id), without joining cancellation trees.
    const parents = new Set(accessible.flatMap(({ run }) => [run.snapshot.resumedFromRunId, run.snapshot.parentRunId]))
    const latest = accessible.filter(({ run }) => !parents.has(run.snapshot.runId))
      .sort((a, b) => Date.parse(b.run.snapshot.createdAt) - Date.parse(a.run.snapshot.createdAt))[0]
    if (!latest) throw new Error(`agent session history has no latest run: ${sessionId}`)
    return latest
  }

  /** 终态不等于进程已退出：句柄还在、又没有确认退出的，可能仍在写它的原生会话。 */
  private mayStillRun(run: AgentRunRecord, worker: AgentWorkerResult): boolean {
    const handle = run.handles.get(worker.identityId)
    return !!handle && handle.isAlive?.() !== false
  }

  private reserveNativeSession(worker: Pick<AgentWorkerResult, 'provider' | 'sessionId'>): () => void {
    const key = JSON.stringify([worker.provider, worker.sessionId])
    const occupied = [...this.runs.values()].some(run => run.snapshot.workers.some(other =>
      other.provider === worker.provider && other.sessionId === worker.sessionId
      && (!isWorkerTerminal(other.status) || this.mayStillRun(run, other))))
    if (this.startingNativeSessions.has(key) || occupied) {
      throw new Error('agent session is already running or starting; wait for the current turn to finish')
    }
    // Reserve before card creation's first await; queued runs keep the session occupied afterward.
    this.startingNativeSessions.add(key)
    return () => { this.startingNativeSessions.delete(key) }
  }

  private requireMutableDescendant(principal: AgentPrincipal, runId: string): AgentRunRecord {
    const run = this.requireAccessibleRun(principal, runId)
    if (principal.kind === 'worker' && run.snapshot.runId === principal.runId) {
      throw new Error('worker capability cannot mutate its containing run')
    }
    return run
  }

  /** Resume/follow-up may cross session↔project bindings within the same
   * conversation directory (checked by assertResumeProject). A worker
   * capability, however, may only resume native sessions inside its own run
   * subtree; siblings and ancestors stay invisible. */
  private withinResumeScope(principal: AgentPrincipal, target: AgentRunRecord): boolean {
    if (principal.kind !== 'worker') return true
    let current: AgentRunRecord | undefined = target
    while (current) {
      if (current.snapshot.runId === principal.runId) return true
      current = current.snapshot.parentRunId ? this.runs.get(current.snapshot.parentRunId) : undefined
    }
    return false
  }

  private canAccess(principal: AgentPrincipal, target: AgentRunRecord): boolean {
    const owner = agentRunOwner(target.snapshot)
    const caller = agentPrincipalContext(principal).owner
    if (owner.kind !== caller.kind || owner.name !== caller.name || owner.chatId !== caller.chatId) return false
    if (principal.kind !== 'worker') return true
    let current: AgentRunRecord | undefined = target
    while (current) {
      if (current.snapshot.runId === principal.runId) return true
      current = current.snapshot.parentRunId ? this.runs.get(current.snapshot.parentRunId) : undefined
    }
    return false
  }

  private assertSameOwner(run: AgentRunRecord, context: AgentExecutionContext): void {
    if (agentOwnerKey(agentRunOwner(run.snapshot)) !== agentOwnerKey(context.owner)) {
      throw new Error('agent run belongs to a different Session or project')
    }
  }

  private treeHasActiveRun(run: AgentRunRecord): boolean {
    if (run.pendingChildCreations > 0) return true
    if (run.handles.size > 0) return true
    if (!isTerminal(run.snapshot.status)) return true
    for (const childId of run.children) {
      const child = this.runs.get(childId)
      if (child && this.treeHasActiveRun(child)) return true
    }
    return false
  }

  private sessionKey(sessionName: string, chatId: string): string {
    return `${sessionName}\u0000${chatId}`
  }

  private currentCancellationEpoch(context: AgentExecutionContext): number {
    if (context.owner.kind === 'project') return 0
    return this.cancellationEpochBySession.get(this.sessionKey(context.owner.name, context.owner.chatId)) ?? 0
  }

  private bumpCancellationEpoch(sessionName: string, chatId: string): void {
    const key = this.sessionKey(sessionName, chatId)
    this.cancellationEpochBySession.set(key, (this.cancellationEpochBySession.get(key) ?? 0) + 1)
  }

  private loadDurableRuns(): void {
    // 清理失败（删不掉、清单写不进）只影响隐私保留期，不能让 daemon 起不来；下一轮定期清理会重试。
    try { pruneExpiredRunArtifacts() }
    catch (e) { logError('agent-service: retention sweep failed', e) }
    for (const snapshot of this.deps.loadArtifacts()) {
      // Only a run this restart changes needs a new durable record: one that was still
      // active, or one stored before prompts and outputs moved to separate artifacts.
      // Rewriting every finished run is an fsynced write per run of the whole history.
      // A failed cancellation used to leave workers `running` inside a failed run. Their
      // processes are gone with the old daemon, and `running` would hold the session forever.
      const unfinished = snapshot.workers.filter(worker => !isWorkerTerminal(worker.status))
      const changed = !isTerminal(snapshot.status) || unfinished.length > 0
        || !snapshot.promptArtifact || snapshot.workers.some(worker => !!worker.output && !worker.outputArtifact)
      const restarted = 'daemon restarted before this Agent run reached a terminal state'
      if (!isTerminal(snapshot.status)) {
        snapshot.status = 'failed'
        snapshot.error = restarted
        snapshot.finishedAt = new Date().toISOString()
      }
      for (const worker of unfinished) {
        worker.status = 'failed'
        worker.error = restarted
        worker.finishedAt = new Date().toISOString()
        delete worker.pendingInput
      }
      const record: AgentRunRecord = {
        snapshot,
        context: null,
        handles: new Map(),
        capabilityByIdentity: new Map(),
        progressTimer: null,
        progressWrite: null,
        progressWorker: null,
        children: new Set(),
        pendingChildCreations: 0,
        cancelled: snapshot.status === 'cancelled',
        cancellationEpoch: 0,
        finalizing: false,
        finalized: true,
        // 正文在启动时读不出来的 run 照常登记（它是归属与续接索引），按未加载处理：status 重新读取并报错。
        artifactsUnloaded: unreadableAtLoad.has(snapshot),
        persistedArtifacts: new Set([
          ...(snapshot.promptArtifact ? [snapshot.promptArtifact] : []),
          ...snapshot.workers.flatMap(worker => worker.outputArtifact ? [worker.outputArtifact] : []),
        ]),
      }
      this.runs.set(snapshot.runId, record)
      if (changed) this.persistOrLog(record)
    }
    for (const run of this.runs.values()) {
      if (run.snapshot.parentRunId) this.runs.get(run.snapshot.parentRunId)?.children.add(run.snapshot.runId)
    }
    this.pruneRunArtifacts()
  }

  private pruneRunArtifacts(): void {
    if (this.runs.size <= MAX_CACHED_RUN_ARTIFACTS) return
    const terminal = [...this.runs.values()]
      .filter(run => !run.artifactsUnloaded && run.finalized && !run.finalizing && isTerminal(run.snapshot.status)
        && run.handles.size === 0)
      .sort((a, b) => Date.parse(a.snapshot.finishedAt ?? a.snapshot.createdAt) - Date.parse(b.snapshot.finishedAt ?? b.snapshot.createdAt))
    // The run map is the continuation index and cancellation tree, not a cache.
    // Keep every record and link. Native text has durable artifacts; translated
    // presentation belongs only to the already-rendered card.
    for (const run of terminal.slice(0, Math.max(0, terminal.length - MAX_CACHED_RUN_ARTIFACTS))) {
      run.snapshot.prompt = ''
      for (const worker of run.snapshot.workers) worker.output = ''
      run.artifactsUnloaded = true
    }
  }
}

function resolveAgentWorkDir(sessionWorkDir: string, requestedWorkDir?: string): string {
  const root = realpathSync(sessionWorkDir)
  const workDir = realpathSync(resolve(sessionWorkDir, requestedWorkDir === undefined ? '.' : requireAgentWorkDir(requestedWorkDir)))
  const fromRoot = relative(root, workDir)
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error('agent work_dir must be the main Agent working directory or one of its subdirectories')
  }
  if (!statSync(workDir).isDirectory()) throw new Error(`agent work_dir is not a directory: ${workDir}`)
  // Native session storage may be keyed by the original (possibly symlinked) project path.
  return fromRoot === '' ? sessionWorkDir : workDir
}

/** Native resumes may change directories within their owning project, preserving native cwd spelling. */
function resolveAgentResumeWorkDir(callerWorkDir: string, requestedWorkDir?: string): string {
  const workDir = requestedWorkDir === undefined ? callerWorkDir : resolve(callerWorkDir, requireAgentWorkDir(requestedWorkDir))
  resolveAgentWorkDir(callerWorkDir, workDir)
  // Keep the spelling used by native persistence, including legacy symlinked cwd paths.
  return workDir
}

function workerSnapshot(
  identity: AgentIdentity,
  effort: AgentReasoningEffort,
  resumeSessionId?: string,
): AgentWorkerResult {
  return {
    identityId: identity.id,
    identityName: identity.displayName,
    tokenSourceId: identity.tokenSourceId,
    provider: identity.provider,
    model: identity.model,
    effort,
    status: 'queued',
    output: '',
    ...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
    steps: [],
  }
}

/**
 * Project (external) calls stay silent unless a card is explicitly requested;
 * session-owned delegation keeps its card. Silent runs never render, so they
 * cannot be interactive and cannot be cancelled from a card.
 */
function resolveRunDisplay(requested: AgentRunDisplay | undefined, ownerKind: 'session' | 'project'): AgentRunDisplay {
  if (requested === 'silent' && ownerKind !== 'project') {
    throw new Error('silent agent display is only supported for project calls')
  }
  return requested ?? (ownerKind === 'project' ? 'silent' : 'card')
}

function resolveEffort(identity: AgentIdentity, raw: string | undefined): AgentReasoningEffort {
  const effort = raw ?? identity.defaultEffort
  if (!effort) throw new Error(`${identity.displayName} default effort MISS; specify effort explicitly`)
  if (!identity.supportedEfforts.includes(effort as AgentReasoningEffort)) {
    throw new Error(`${identity.displayName} does not support effort ${effort}`)
  }
  return effort as AgentReasoningEffort
}

function selectWorker(snapshot: AgentRunSnapshot, identityId?: string): AgentWorkerResult {
  if (identityId) {
    const worker = snapshot.workers.find(item => item.identityId === identityId)
    if (!worker) throw new Error(`agent identity is not part of run ${snapshot.runId}: ${identityId}`)
    return worker
  }
  if (snapshot.workers.length !== 1) throw new Error('run has multiple Agents; specify identity_id')
  return snapshot.workers[0]
}

function isTerminal(status: AgentRunStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function isWorkerTerminal(status: AgentWorkerResult['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function cloneSnapshot(snapshot: AgentRunSnapshot): AgentRunSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as AgentRunSnapshot
}

/** Snapshots whose prompt/output body could not be read while loading at boot. */
const unreadableAtLoad = new WeakSet<AgentRunSnapshot>()

function loadAgentRunArtifacts(): AgentRunSnapshot[] {
  if (!existsSync(AGENT_RUNS_DIR)) return []
  const snapshots: AgentRunSnapshot[] = []
  for (const name of readdirSync(AGENT_RUNS_DIR).filter(name => name.endsWith('.json') && name !== PRUNED_ARTIFACT_MANIFEST).sort()) {
    const path = join(AGENT_RUNS_DIR, name)
    let value: unknown
    // 快照本身原子写入，损坏或格式不符只可能来自外部改动；它是归属与续接索引，
    // 静默跳过会丢失归属记录，因此仍然报错。
    try { value = JSON.parse(readFileSync(path, 'utf8')) }
    catch (error) { throw new Error(`agent run artifact is unreadable (${path}): ${messageOf(error)}`) }
    if (!isAgentRunSnapshot(value)) throw new Error(`agent run artifact is invalid: ${path}`)
    // 单个正文读不出来不能阻断启动；status 届时重新读取并报告原始错误。
    try { hydrateSnapshotArtifacts(value, path) }
    catch (error) {
      logError('agent-service: run text unreadable at load', error)
      unreadableAtLoad.add(value)
    }
    snapshots.push(value)
  }
  return snapshots
}

function isAgentRunSnapshot(value: unknown): value is AgentRunSnapshot {
  if (!value || typeof value !== 'object') return false
  const run = value as Partial<AgentRunSnapshot>
  return typeof run.runId === 'string'
    && run.runId.startsWith('agent_')
    && typeof run.sessionName === 'string'
    && typeof run.chatId === 'string'
    && typeof run.workDir === 'string'
    && (run.owner === undefined || !!run.owner && ['session', 'project'].includes(run.owner.kind)
      && run.owner.name === run.sessionName && run.owner.chatId === run.chatId
      && typeof run.owner.workDir === 'string' && run.owner.workDir === run.sessionWorkDir)
    && (run.resumedFromRunId === undefined || typeof run.resumedFromRunId === 'string')
    && (run.requestId === undefined || typeof run.requestId === 'string' && typeof run.requestHash === 'string')
    && (run.deliveryMode === undefined || run.deliveryMode === 'chat' || run.deliveryMode === 'drive')
    && (run.display === undefined || run.display === 'silent')
    && (run.sessionWorkDir === undefined || typeof run.sessionWorkDir === 'string')
    && typeof run.prompt === 'string'
    && (run.description === undefined || typeof run.description === 'string')
    && typeof run.depth === 'number'
    && typeof run.status === 'string'
    && Array.isArray(run.workers)
    && typeof run.createdAt === 'string'
}

function cancellationError(results: PromiseSettledResult<void>[]): AggregateError {
  const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
  return new AggregateError(failures, `Agent cancellation failed: ${failures.map(messageOf).join('; ')}`)
}

function throwCancellationFailures(results: PromiseSettledResult<void>[]): void {
  if (results.some(result => result.status === 'rejected')) throw cancellationError(results)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function fullAgentProfile(profile: ReturnType<typeof feishu.projectProfile>): ReturnType<typeof feishu.projectProfile> {
  return profile
    ? { ...profile, tools: undefined, strictMcp: false, loadProjectMcp: true }
    : { strictMcp: false, loadProjectMcp: true }
}

function hydrateSnapshotArtifacts(
  snapshot: AgentRunSnapshot,
  snapshotPath: string,
  read: AgentServiceDeps['readTextArtifact'] = readTextArtifact,
  now = Date.now(),
): void {
  if (loadPrunedRunIds().has(snapshot.runId)) return markRunTextPruned(snapshot)
  try {
    if (snapshot.promptArtifact) snapshot.prompt = read(snapshot.promptArtifact, `prompt for ${snapshotPath}`)
    for (const worker of snapshot.workers) {
      if (worker.outputArtifact) worker.output = read(worker.outputArtifact, `output for ${snapshotPath}`)
    }
  } catch (error) {
    // 旧版清理先删正文、最后才写清单，中途被杀会留下没登记的过期 run：
    // 过期正文缺失即视为已清理；其余读取失败照常报错。
    if (!isMissingFile(error) || !isRunTextExpired(snapshot, now)) throw error
    markRunTextPruned(snapshot)
  }
}

function markRunTextPruned(snapshot: AgentRunSnapshot): void {
  snapshot.prompt = PRUNED_RUN_TEXT
  for (const worker of snapshot.workers) {
    if (worker.outputArtifact) worker.output = PRUNED_RUN_TEXT
  }
}

function isRunTextExpired(snapshot: AgentRunSnapshot, now: number): boolean {
  if (!isTerminal(snapshot.status)) return false
  const finished = Date.parse(snapshot.finishedAt ?? snapshot.createdAt)
  return Number.isFinite(finished) && now - finished >= RUN_TEXT_RETENTION_MS
}

function isMissingFile(error: unknown): boolean {
  const code = (value: unknown) => (value as NodeJS.ErrnoException | undefined)?.code
  return code(error) === 'ENOENT' || code((error as { cause?: unknown } | undefined)?.cause) === 'ENOENT'
}

/** Delete prompt/output bodies of terminal runs older than the retention
 * window, keeping the lifecycle snapshot for status/ownership. Only artifact
 * files are touched; the snapshot is not rewritten on every boot.
 *
 * 先把 run id 写进清单再删正文：中途被杀或删除失败只会留下已登记的正文，
 * 下一轮清理重试删除，不会出现“正文已删、清单没记”的 run。 */
export function pruneExpiredRunArtifacts(dir = AGENT_RUNS_DIR, now = Date.now()): number {
  if (!existsSync(dir)) return 0
  const known = loadPrunedRunIds(dir)
  const expired: string[] = []
  const added = new Set<string>()
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.prompt.txt') && !name.endsWith('.output.txt')) continue
    // Artifact names start with the run id, which never contains a dot.
    const runId = name.slice(0, name.indexOf('.'))
    // 已登记却还在的正文：上一轮删除失败或中途停止，重试。
    if (known.has(runId)) { expired.push(name); continue }
    let snapshot: AgentRunSnapshot
    try { snapshot = JSON.parse(readFileSync(join(dir, `${runId}.json`), 'utf8')) as AgentRunSnapshot }
    catch { continue }
    if (!isAgentRunSnapshot(snapshot) || snapshot.runId !== runId || !isRunTextExpired(snapshot, now)) continue
    expired.push(name)
    added.add(runId)
  }
  if (added.size > 0) {
    const manifest = new Set([...known, ...added])
    writeJsonStateAtomic(join(dir, PRUNED_ARTIFACT_MANIFEST), { version: 1, runs: [...manifest].sort() })
    if (dir === AGENT_RUNS_DIR) prunedRunIds = manifest
  }
  let pruned = 0
  let failure: unknown
  for (const name of expired) {
    try { unlinkSync(join(dir, name)); pruned++ } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') failure ??= error
    }
  }
  if (failure !== undefined) throw failure
  return pruned
}

function readTextArtifact(name: string, label: string): string {
  assertArtifactName(name)
  try { return readFileSync(join(AGENT_RUNS_DIR, name), 'utf8') }
  catch (error) { throw new Error(`${label} is unreadable (${name}): ${messageOf(error)}`, { cause: error }) }
}

function assertArtifactName(name: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`invalid Agent artifact name: ${name}`)
}
