import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { AgentService, type AgentServiceDeps } from './agent-service'
import type { AgentPrincipal } from './agent-context'
import { agentIdentityId, type AgentIdentity, type AgentIdentityCatalog } from './agent-identities'
import { AgentWorkerFailure, type AgentWorkerHandle, type AgentWorkerResult } from './agent-runner'
import type { AgentInputRequest, AgentRunSnapshot } from './agent-run-types'
import { AGENT_RUNS_DIR } from './paths'
import { projectProfiles, sentLocalFiles } from './feishu-test-mock'

function identity(id: string, name = id): AgentIdentity {
  return {
    id: `agent:${id}`, displayName: name, tokenSourceId: id, tokenSourceDisplay: id,
    provider: id === 'codex' ? 'codex' : 'claude', model: `model-${id}`, modelDisplay: name,
    defaultEffort: 'max', supportedEfforts: ['low', 'max'], sourceDefault: true, status: 'ready',
  }
}

function openRouterIdentity(id: string): AgentIdentity {
  return { ...identity(id), tokenSourceId: 'openrouter', tokenSourceDisplay: 'OpenRouter' }
}

const testDir = realpathSync(mkdtempSync(join(tmpdir(), 'lodestar-agent-service-')))
mkdirSync(join(testDir, 'repo', 'packages', 'app'), { recursive: true })
mkdirSync(join(testDir, 'other'))
afterAll(() => rmSync(testDir, { recursive: true, force: true }))

const session = {
  sessionName: 'project', chatId: 'chat-1', workDir: join(testDir, 'repo'),
  delegatedAgentDeveloperInstructions: () => '',
  worktreeProjectName: () => 'project',
  codexAccountId: () => 'default',
} as any

function result(sessionId: string, output = 'done'): AgentWorkerResult {
  return { output, outputTruncated: false, sessionId, checkpointId: 'checkpoint', durationMs: 10, usage: null }
}

function resolvedHandle(value: AgentWorkerResult): AgentWorkerHandle {
  return {
    done: Promise.resolve(value),
    pendingInput: () => null,
    answer: () => { throw new Error('not waiting') },
    cancel: async () => {},
  }
}

function controlledHandle(): {
  handle: AgentWorkerHandle
  resolve(value: AgentWorkerResult): void
  reject(error: Error): void
} {
  let resolve!: (value: AgentWorkerResult) => void
  let reject!: (error: Error) => void
  let pending: any = null
  const done = new Promise<AgentWorkerResult>((ok, fail) => { resolve = ok; reject = fail })
  return {
    handle: {
      done,
      pendingInput: () => pending,
      answer: () => {},
      async cancel(reason = 'cancelled') { reject(new Error(reason)); await done.catch(() => {}) },
    },
    resolve,
    reject,
  }
}

function completedHistory(count: number, chain = false): AgentRunSnapshot[] {
  return Array.from({ length: count }, (_, index) => ({
    runId: `agent_history_${index}`, sessionName: session.sessionName, chatId: session.chatId,
    workDir: session.workDir, prompt: `original prompt ${index}`, description: `历史任务 ${index}`, depth: 0,
    ...(chain && index > 0 ? { parentRunId: `agent_history_${index - 1}`, parentKind: 'follow_up' as const } : {}),
    status: 'completed', createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    workers: [{
      identityId: 'agent:a', identityName: 'Agent A', tokenSourceId: 'a', provider: 'claude',
      model: 'model-a', effort: index === count - 1 ? 'low' : 'max', status: 'completed',
      output: `original output ${index}`, steps: [], sessionId: chain ? 'sid-history' : `sid-history-${index}`,
    }],
  }))
}

function harness(opts: {
  identities?: AgentIdentity[]
  startWorker?: AgentServiceDeps['startWorker']
  loadArtifacts?: AgentServiceDeps['loadArtifacts']
  sendCard?: AgentServiceDeps['sendCard']
  patchSettingsChecked?: AgentServiceDeps['patchSettingsChecked']
  replaceElementChecked?: (cardId: string, elementId: string, element: object) => Promise<boolean>
  getChatTailMessageId?: AgentServiceDeps['getChatTailMessageId']
  sendTextRaw?: AgentServiceDeps['sendTextRaw']
  /** Throws to simulate a failed write of the run record. */
  beforeWrite?: () => void
} = {}) {
  const identities = opts.identities ?? [identity('a', 'Agent A')]
  const catalog: AgentIdentityCatalog = { catalogGeneration: 'g1', identities, sourceFailures: [] }
  const artifacts: unknown[] = []
  const textArtifacts = new Map<string, string>()
  const artifactReads: string[] = []
  const deps: AgentServiceDeps = {
    getCatalog: () => catalog,
    startWorker: opts.startWorker ?? (worker => resolvedHandle(result(`sid-${worker.identity.id}`, `output-${worker.identity.id}`))),
    sendCard: opts.sendCard ?? (async () => 'message-1'),
    sendTextRaw: opts.sendTextRaw ?? (async () => true),
    getChatTailMessageId: opts.getChatTailMessageId ?? (async () => null),
    getElementCount: () => 1,
    addElementResult: async () => ({ landed: true }),
    deleteElementChecked: async () => true,
    convertMessageToCard: async () => 'card-1',
    recordCardCreated: () => {},
    replaceElementResult: async (cardId, id, element) => ({ landed: await (opts.replaceElementChecked?.(cardId, id, element) ?? true) }),
    cancelSummary: () => {},
    patchSettingsChecked: opts.patchSettingsChecked ?? (async () => true),
    dispose: async () => {},
    writeArtifact: (_path, value) => {
      opts.beforeWrite?.()
      artifacts.push(JSON.parse(JSON.stringify(value)))
    },
    writeTextArtifact: (path, value) => { textArtifacts.set(path, value) },
    readTextArtifact: (name, label) => {
      artifactReads.push(name)
      const text = textArtifacts.get(join(AGENT_RUNS_DIR, name))
      if (text === undefined) throw new Error(`${label} is unreadable (${name})`)
      return text
    },
    loadArtifacts: opts.loadArtifacts ?? (() => []),
  }
  const service = new AgentService(deps)
  return { service, root: service.rootPrincipal(session), artifacts, textArtifacts, artifactReads }
}

describe('Lodestar Agent Claude subscription admission', () => {
  const restriction = "Lodestar Agent does not support Claude subscription calls; comply with Claude's user agreement."
  const blocked = [
    { ...identity('claude-sub'), model: 'opus' },
    { ...identity('claude-subscription'), model: 'unmarked-model' },
  ]
  const thirdParty = [
    { ...identity('packy'), model: 'claude-opus-4-6', modelDisplay: 'Claude Opus' },
    { ...identity('openrouter'), model: 'anthropic/claude-sonnet-4.6', modelDisplay: 'Claude Sonnet' },
  ]
  for (const mode of ['session', 'project'] as const) {
    test(`${mode}: stale Claude subscription identities and mixed batches fail before cards, artifacts or processes`, async () => {
      let cards = 0, starts = 0
      const h = harness({ identities: [identity('glm'), ...blocked],
        sendCard: async () => { cards++; return 'unexpected-card' },
        startWorker: () => { starts++; return resolvedHandle(result('unexpected-session')) },
      })
      const principal = mode === 'session' ? h.root : h.service.projectPrincipal({ owner: {
        kind: 'project', name: session.sessionName, chatId: session.chatId, workDir: session.workDir,
      } })
      const ids = [...blocked.map(item => item.id), agentIdentityId('claude-sub', 'opus'),
        agentIdentityId('claude-subscription', 'unmarked-model')]
      for (const id of ids) {
        for (const identityIds of [[id], ['agent:glm', id]]) {
          await expect(h.service.startRun(principal, { identityIds, description: '准入校验', prompt: 'work' }))
            .rejects.toThrow(restriction)
        }
      }
      expect(cards).toBe(0)
      expect(starts).toBe(0)
      expect(h.artifacts).toHaveLength(0)
      expect(h.textArtifacts.size).toBe(0)
    })

    test(`${mode}: third-party Claude models support new runs and both continuation routes`, async () => {
      for (const selected of thirdParty) {
        const calls: Parameters<AgentServiceDeps['startWorker']>[0][] = []
        const h = harness({ identities: [selected], startWorker: opts => {
          calls.push(opts)
          return resolvedHandle(result(opts.resumeSessionId ?? 'third-party-native'))
        } })
        const principal = mode === 'session' ? h.root : h.service.projectPrincipal({ owner: {
          kind: 'project', name: session.sessionName, chatId: session.chatId, workDir: session.workDir,
        } })
        const fresh = await h.service.startRun(principal, {
          identityIds: [selected.id], description: '中转站模型', prompt: 'work',
        })
        await waitFor(h.service, principal, fresh.runId, 'completed')
        const resumed = await h.service.startRun(principal, {
          identityIds: [], sessionId: 'third-party-native', description: '继续中转站模型', prompt: 'next',
        })
        await waitFor(h.service, principal, resumed.runId, 'completed')
        const followed = await h.service.followUp(principal, resumed.runId, { description: '继续任务', prompt: 'next' })
        await waitFor(h.service, principal, followed.runId, 'completed')
        expect(calls.map(call => call.identity)).toEqual([selected, selected, selected])
        expect(calls.map(call => call.resumeSessionId)).toEqual([undefined, 'third-party-native', 'third-party-native'])
      }
    })

    test(`${mode}: old subscription history refuses implicit or explicit subscription recovery and permits explicit supported sources`, async () => {
      for (const oldIdentity of [blocked[0]!, blocked[1]!, {
        ...identity('legacy-unlisted'), tokenSourceId: 'claude-sub', model: 'opus',
      }]) {
        const history = completedHistory(1)[0]!
        Object.assign(history.workers[0]!, {
          identityId: oldIdentity.id, tokenSourceId: oldIdentity.tokenSourceId, model: oldIdentity.model,
        })
        if (mode === 'project') history.owner = {
          kind: 'project', name: session.sessionName, chatId: session.chatId, workDir: session.workDir,
        }
        let cards = 0
        const calls: Parameters<AgentServiceDeps['startWorker']>[0][] = []
        const h = harness({ identities: [identity('glm'), ...thirdParty, ...blocked], loadArtifacts: () => [history],
          sendCard: async () => `card-${++cards}`,
          startWorker: opts => { calls.push(opts); return resolvedHandle(result(opts.resumeSessionId!)) },
        })
        const principal = mode === 'session' ? h.root : h.service.projectPrincipal({ owner: {
          kind: 'project', name: session.sessionName, chatId: session.chatId, workDir: session.workDir,
        } })
        const initialArtifacts = h.artifacts.length
        for (const selected of [undefined, ...blocked.map(item => item.id), agentIdentityId('claude-sub', 'opus')]) {
          await expect(h.service.startRun(principal, {
            identityIds: selected ? [selected] : [], sessionId: 'sid-history-0', description: '恢复旧任务', prompt: 'next',
          })).rejects.toThrow(restriction)
          await expect(h.service.followUp(principal, history.runId, {
            identityId: selected, description: '继续旧任务', prompt: 'next',
          })).rejects.toThrow(restriction)
        }
        expect(cards).toBe(0)
        expect(calls).toHaveLength(0)
        expect(h.artifacts).toHaveLength(initialArtifacts)
        for (const allowed of [identity('glm'), ...thirdParty]) {
          const resumed = await h.service.startRun(principal, {
            identityIds: [allowed.id], sessionId: 'sid-history-0', description: '切换来源恢复', prompt: 'next',
          })
          await waitFor(h.service, principal, resumed.runId, 'completed')
          const followed = await h.service.followUp(principal, history.runId, {
            identityId: allowed.id, description: '切换来源继续', prompt: 'next',
          })
          await waitFor(h.service, principal, followed.runId, 'completed')
        }
        expect(calls).toHaveLength(6)
        expect(calls.every(call => call.identity.provider === 'claude' && call.identity.tokenSourceId !== 'claude-sub'
          && call.resumeSessionId === 'sid-history-0')).toBe(true)
      }
    })
  }
})

async function waitFor(
  service: AgentService,
  principal: AgentPrincipal,
  runId: string,
  status: string,
) {
  for (let i = 0; i < 200; i++) {
    const run = service.getRun(principal, runId)
    if (run.status === status) return run
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  throw new Error(`run ${runId} did not reach ${status}`)
}

async function waitForCondition(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  throw new Error('Agent worker condition was not reached')
}

describe('AgentService', () => {
  test('delegated launch profile follows the selected execution directory', async () => {
    const profiles: unknown[] = []
    projectProfiles.set('parent-profile', { cwd: session.workDir, settingSources: 'project' })
    projectProfiles.set('child-profile', { cwd: join(session.workDir, 'packages', 'app'), settingSources: 'local' })
    const { service, root } = harness({ startWorker: opts => {
      profiles.push(opts.profile)
      return resolvedHandle(result(`profile-${profiles.length}`))
    } })
    try {
      for (const workDir of [undefined, 'packages/app']) {
        const started = await service.startRun(root, { description: '目录配置', identityIds: ['agent:a'], prompt: 'inspect', workDir })
        await waitFor(service, root, started.runId, 'completed')
      }
      expect(profiles).toMatchObject([{ settingSources: 'project' }, { settingSources: 'local' }])
    } finally {
      projectProfiles.delete('parent-profile'); projectProfiles.delete('child-profile')
    }
  })

  test('defaults to the main directory and resolves relative, absolute and symlinked subdirectories', async () => {
    const calls: string[] = []
    const { service, root, artifacts } = harness({
      startWorker: opts => { calls.push(opts.workDir); return resolvedHandle(result(`sid-${calls.length}`)) },
    })
    const subdir = join(session.workDir, 'packages', 'app')
    symlinkSync(subdir, join(session.workDir, 'app-alias'), 'dir')
    const alias = join(testDir, 'repo-alias')
    symlinkSync(session.workDir, alias, 'dir')
    const aliasRoot = service.rootPrincipal({ ...session, workDir: alias })
    for (const principal of [root, aliasRoot]) {
      for (const workDir of [undefined, '.', principal.session.workDir, 'packages/app', subdir, 'app-alias']) {
        const expected = workDir === undefined || workDir === '.' || workDir === principal.session.workDir ? principal.session.workDir : subdir
        const started = await service.startRun(principal, { description: '选择目录', identityIds: ['agent:a'], prompt: 'inspect', workDir })
        const terminal = await waitFor(service, principal, started.runId, 'completed')
        expect(terminal).toMatchObject({ workDir: expected, sessionWorkDir: principal.session.workDir })
        expect(calls.at(-1)).toBe(expected)
        expect(artifacts.at(-1)).toMatchObject({ workDir: expected, sessionWorkDir: principal.session.workDir })
      }
    }
  })

  test('preserves a legacy native session directory when the main project path is a symlink', async () => {
    const workDir = join(testDir, 'legacy-root-alias')
    symlinkSync(session.workDir, workDir, 'dir')
    const calls: string[] = []
    const { service } = harness({
      loadArtifacts: () => completedHistory(1).map(run => ({ ...run, workDir })),
      startWorker: opts => { calls.push(opts.workDir); return resolvedHandle(result(opts.resumeSessionId!)) },
    })
    const root = service.rootPrincipal({ ...session, workDir })
    const next = await service.startRun(root, { description: '继续旧目录会话', identityIds: [], sessionId: 'sid-history-0', prompt: 'next' })
    await waitFor(service, root, next.runId, 'completed')
    expect(calls).toEqual([workDir])
    expect(next).toMatchObject({ sessionWorkDir: workDir, workDir })
  })

  test('rejects outside, missing and non-directory paths before creating a card or starting a worker', async () => {
    let starts = 0
    let cards = 0
    const { service, root, artifacts } = harness({
      sendCard: async () => `card-${++cards}`,
      startWorker: () => { starts++; return resolvedHandle(result('unexpected')) },
    })
    const sibling = join(testDir, 'repo-other')
    mkdirSync(sibling)
    writeFileSync(join(session.workDir, 'ordinary-file'), 'data')
    symlinkSync(sibling, join(session.workDir, 'escape'), 'dir')
    symlinkSync(join(testDir, 'missing'), join(session.workDir, 'broken-link'), 'dir')
    for (const workDir of ['..', '../repo-other', sibling, 'escape', join(session.workDir, 'escape')]) {
      await expect(service.startRun(root, { description: '拒绝越界', identityIds: ['agent:a'], prompt: 'inspect', workDir }))
        .rejects.toThrow('main Agent working directory')
    }
    for (const workDir of ['missing', 'broken-link', 'ordinary-file', '', ' ', 'path\0invalid']) {
      await expect(service.startRun(root, { description: '拒绝无效目录', identityIds: ['agent:a'], prompt: 'inspect', workDir })).rejects.toThrow()
    }
    expect(starts).toBe(0)
    expect(cards).toBe(0)
    expect(artifacts).toHaveLength(0)
  })

  test('allows project-local directory changes but rejects different project roots', async () => {
    const { service, root } = harness()
    const first = await service.startRun(root, {
      description: '子目录任务', identityIds: ['agent:a'], prompt: 'first', workDir: 'packages/app',
    })
    const terminal = await waitFor(service, root, first.runId, 'completed')
    for (const workDir of [terminal.workDir, testDir, join(testDir, 'other')]) {
      const other = service.rootPrincipal({ ...session, workDir })
      expect(() => service.getRun(other, first.runId)).toThrow('different Session')
      await expect(service.startRun(other, { description: '同项目恢复', identityIds: [], sessionId: terminal.workers[0]!.sessionId, prompt: 'next' }))
        .rejects.toThrow('different project or conversation ID (chat_id)')
      await expect(service.cancelRun(other, first.runId)).rejects.toThrow('different Session')
    }
    await expect(service.followUp(root, first.runId, { description: '越界目录', prompt: 'next', workDir: join(testDir, 'other') }))
      .rejects.toThrow('main Agent working directory')
    for (const workDir of ['.', 'packages']) {
      const resumed = await service.followUp(root, first.runId, { description: '更换目录恢复', prompt: 'next', workDir })
      await waitFor(service, root, resumed.runId, 'completed')
      expect(resumed.workDir).toBe(resolve(session.workDir, workDir))
    }
    const next = await service.followUp(root, first.runId, { description: '原目录续跑', prompt: 'next' })
    await waitFor(service, root, next.runId, 'completed')
    expect(next.workDir).toBe(terminal.workDir)
  })

  test('retains status and cancellation access after a worker directory disappears', async () => {
    const workDir = join(session.workDir, 'removed-worker-dir')
    mkdirSync(workDir)
    const control = controlledHandle()
    let workerStarted = false
    const { service, root } = harness({ startWorker: opts => {
      workerStarted = true
      opts.callbacks?.onSession?.('sid-removed-directory')
      return control.handle
    } })
    try {
      const started = await service.startRun(root, { description: '目录被删除', identityIds: ['agent:a'], prompt: 'work', workDir })
      await waitForCondition(() => workerStarted)
      rmSync(workDir, { recursive: true })
      expect(service.getRun(root, started.runId).workDir).toBe(workDir)
      await expect(service.cancelRun(root, started.runId)).resolves.toBe(true)
      await expect(service.followUp(root, started.runId, { description: '缺失目录续跑', prompt: 'next' })).rejects.toThrow('ENOENT')
    } finally { await service.shutdown('test cleanup') }
  })

  test('lets the backend resume a native id in an explicitly changed directory', async () => {
    const workDir = join(session.workDir, 'replaced-worker-dir')
    mkdirSync(workDir)
    let starts = 0
    const { service, root } = harness({ startWorker: () => { starts++; return resolvedHandle(result('sid-replaced-directory')) } })
    const started = await service.startRun(root, { description: '原目录任务', identityIds: ['agent:a'], prompt: 'work', workDir })
    await waitFor(service, root, started.runId, 'completed')
    rmSync(workDir, { recursive: true })
    symlinkSync(join(session.workDir, 'packages', 'app'), workDir, 'dir')
    const resumed = await service.startRun(root, { description: '目录已替换', identityIds: [], sessionId: 'sid-replaced-directory', prompt: 'next', workDir })
    await waitFor(service, root, resumed.runId, 'completed')
    expect(resumed.workDir).toBe(workDir)
    expect(starts).toBe(2)
  })

  test('rejects a directory replaced with an outside symlink while opening the card', async () => {
    const workDir = join(session.workDir, 'opening-worker-dir')
    mkdirSync(workDir)
    let cardEntered!: () => void
    let releaseCard!: () => void
    const entered = new Promise<void>(resolve => { cardEntered = resolve })
    const released = new Promise<void>(resolve => { releaseCard = resolve })
    let starts = 0
    const { service, root } = harness({
      sendCard: async () => { cardEntered(); await released; return 'message-1' },
      startWorker: () => { starts++; return resolvedHandle(result('unexpected')) },
    })
    const creating = service.startRun(root, { description: '检查启动目录', identityIds: ['agent:a'], prompt: 'work', workDir })
    try {
      await entered
      rmSync(workDir, { recursive: true })
      symlinkSync(join(testDir, 'other'), workDir, 'dir')
      releaseCard()
      const started = await creating
      const failed = await waitFor(service, root, started.runId, 'failed')
      expect(failed.workers[0]!.error).toContain('main Agent working directory')
      expect(starts).toBe(0)
    } finally { releaseCard(); await service.shutdown('test cleanup') }
  })

  test('persists shared card ownership and a new description for each native follow-up', async () => {
    const sent: object[] = []
    const { service, root, artifacts } = harness({
      sendCard: async (_chat, card) => { sent.push(card); return 'message-1' },
      getChatTailMessageId: async () => 'message-1',
    })
    const first = await service.startRun(root, { identityIds: ['agent:a'], prompt: 'first', description: '实现功能' })
    await waitFor(service, root, first.runId, 'completed')
    const next = await service.followUp(root, first.runId, { prompt: 'verify', description: '验证功能' })
    await waitForCondition(() => artifacts.some((value: any) => value.runId === next.runId && value.status === 'completed'))
    expect(sent).toHaveLength(1)
    expect(next.cardMessageId).toBe(first.cardMessageId)
    expect(service.getRun(root, next.runId)).toMatchObject({ description: '验证功能', cardMessageId: 'message-1' })
    expect(service.getRun(root, first.runId).description).toBe('实现功能')
  })

  test('a card finalization failure keeps the worker result and sends the concrete error to the chat', async () => {
    const notices: string[] = []
    const { service, root, artifacts } = harness({
      patchSettingsChecked: async (cardId, settings, onFailure) => {
        if ((settings as any).config.streaming_mode !== false) return true
        onFailure?.({ cardId, operation: 'patchSettings', code: 300317, logId: 'terminal-request-id', message: 'sequence number compare failed' })
        return false
      },
      sendTextRaw: async (_chatId, text) => { notices.push(text); return true },
    })
    const started = await service.startRun(root, { description: '保存检查结果', identityIds: ['agent:a'], prompt: 'inspect' })
    await waitForCondition(() => notices.length === 1)
    const saved = service.getRun(root, started.runId)
    expect(saved.status).toBe('completed')
    expect(saved.workers[0]!.output).toBe('output-agent:a')
    expect(saved.presentationErrors).toHaveLength(1)
    expect(notices[0]).toContain('保存检查结果')
    expect(notices[0]).toContain('sequence number compare failed')
    expect(notices[0]).toContain('code=300317')
    expect(notices[0]).toContain('log_id=terminal-request-id')
    expect(notices[0]).toContain(started.runId)
    expect((artifacts.at(-1) as AgentRunSnapshot).presentationErrors).toEqual(saved.presentationErrors)
  })

  test.each([false, true])('recent-step write errors stay out of notices while terminal failures remain visible (terminal failure: %s)', async terminalFailure => {
    const notices: string[] = []
    const control = controlledHandle()
    let progressRejected = false
    let finalResultWritten = false
    let rejectTerminal = terminalFailure
    let observeProgress!: () => void
    const progressWrite = new Promise<void>(resolve => { observeProgress = resolve })
    const { service, root, artifacts } = harness({
      startWorker: opts => {
        opts.callbacks?.onProgress?.({ at: new Date().toISOString(), phase: 'info', tool: 'inspect', detail: 'recent-step-marker' })
        return control.handle
      },
      replaceElementChecked: async (_cardId, _elementId, element) => {
        const content = JSON.stringify(element)
        if (content.includes('recent-step-marker') && !progressRejected) {
          progressRejected = true
          observeProgress()
          return false
        }
        if (content.includes('authoritative-final-output')) finalResultWritten = true
        return true
      },
      patchSettingsChecked: async (cardId, settings, onFailure) => {
        if (!rejectTerminal || (settings as any).config.streaming_mode !== false) return true
        onFailure?.({ cardId, operation: 'patchSettings', code: 300317,
          logId: 'required-terminal-request', message: 'terminal settings rejected' })
        return false
      },
      sendTextRaw: async (_chatId, text) => { notices.push(text); return true },
    })
    try {
      const started = await service.startRun(root, { description: '进度提示降级', identityIds: ['agent:a'], prompt: 'inspect' })
      await progressWrite
      control.resolve(result('sid-progress', 'authoritative-final-output'))
      await waitForCondition(() => artifacts.some((value: any) => value.runId === started.runId && value.status === 'completed'))
      const saved = service.getRun(root, started.runId)
      expect(progressRejected).toBe(true)
      expect(finalResultWritten).toBe(true)
      expect(saved.workers[0]!.output).toBe('authoritative-final-output')
      expect(saved.workers[0]!.steps[0]!.detail).toBe('recent-step-marker')
      expect((saved.presentationErrors ?? []).some(detail => detail.includes('agent task row update'))).toBe(false)
      if (terminalFailure) {
        expect(notices).toHaveLength(1)
        expect(saved.presentationErrors).toHaveLength(1)
        expect(notices[0]).toContain('terminal settings rejected')
        expect(notices[0]).toContain('log_id=required-terminal-request')
      } else {
        expect(saved.presentationErrors).toBeUndefined()
        expect(notices).toEqual([])
      }
    } finally {
      rejectTerminal = false
      await service.shutdown('test cleanup')
    }
  })

  test('worker steps never queue more than one in-flight and one pending row write', async () => {
    // Three workers report a step every few milliseconds while a row write takes far
    // longer than the progress interval. Unmerged, the writes queue without bound and the
    // terminal update, like every other message of the chat, waits behind them.
    const identities = ['a', 'b', 'c'].map(id => identity(id, `Agent ${id}`))
    const stops: Array<() => void> = []
    const finishes: Array<() => void> = []
    let inFlight = 0, maxInFlight = 0, progressWrites = 0
    const { service, root } = harness({
      identities,
      startWorker: opts => {
        const control = controlledHandle()
        const timer = setInterval(() => opts.callbacks?.onProgress?.(
          { at: new Date().toISOString(), phase: 'started', tool: 'Read', detail: 'busy-step' }), 5)
        stops.push(() => clearInterval(timer))
        finishes.push(() => control.resolve(result(`sid-${opts.identity.id}`, 'final-output')))
        return control.handle
      },
      replaceElementChecked: async (_cardId, _elementId, element) => {
        const terminal = JSON.stringify(element).includes('final-output')
        if (!terminal) progressWrites++
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(resolve => setTimeout(resolve, terminal ? 0 : 300))
        inFlight--
        return true
      },
    })
    try {
      const started = await service.startRun(root, { description: '进度合并', identityIds: identities.map(entry => entry.id), prompt: 'work' })
      await new Promise(resolve => setTimeout(resolve, 1300))
      for (const stop of stops) stop()
      const stoppedAt = Date.now()
      for (const finish of finishes) finish()
      await waitForCondition(() => service.getRun(root, started.runId).status === 'completed')
      // 1.3 s of activity with 300 ms writes: a handful of writes, never one per step or worker.
      expect(progressWrites).toBeGreaterThan(0)
      expect(progressWrites).toBeLessThanOrEqual(5)
      expect(maxInFlight).toBe(1)
      // The terminal state is not held behind a backlog of stale progress writes.
      expect(Date.now() - stoppedAt).toBeLessThan(1500)
    } finally {
      for (const stop of stops) stop()
      await service.shutdown('test cleanup')
    }
  }, 15_000)

  test('startup rewrites only the run records that the restart changes', async () => {
    const stored = (index: number, status: AgentRunSnapshot['status'], artifacts: boolean): AgentRunSnapshot => ({
      ...completedHistory(index + 1)[index]!, status,
      ...(artifacts ? { promptArtifact: `agent_history_${index}.prompt.txt` } : {}),
      workers: completedHistory(index + 1)[index]!.workers.map(worker => ({
        ...worker, status: status === 'completed' ? 'completed' : 'running',
        ...(artifacts ? { outputArtifact: `agent_history_${index}.output.txt` } : {}),
      })),
    })
    const { service, root, artifacts } = harness({ loadArtifacts: () => [
      stored(0, 'completed', true),   // finished and already in the artifact layout: untouched
      stored(1, 'running', true),     // was active when the daemon stopped: settled as failed
      stored(2, 'completed', false),  // stored before prompts/outputs became artifacts: migrated
    ] })
    try {
      const rewritten = artifacts.map((value: any) => value.runId).sort()
      expect(rewritten).toEqual(['agent_history_1', 'agent_history_2'])
      expect((artifacts.find((value: any) => value.runId === 'agent_history_1') as any).status).toBe('failed')
      expect((artifacts.find((value: any) => value.runId === 'agent_history_2') as any).promptArtifact).toBe('agent_history_2.prompt.txt')
      // The untouched run is still fully known to the service.
      expect(service.getRun(root, 'agent_history_0').status).toBe('completed')
    } finally { await service.shutdown('test cleanup') }
  })

  test('a pending settings failure during recent-step refresh remains visible', async () => {
    const notices: string[] = []
    const control = controlledHandle()
    let liveSettingsAttempts = 0
    let observeProgressSettings!: () => void
    const progressSettingsWrite = new Promise<void>(resolve => { observeProgressSettings = resolve })
    const { service, root } = harness({
      startWorker: opts => {
        opts.callbacks?.onProgress?.({ at: new Date().toISOString(), phase: 'info', tool: 'inspect', detail: 'latest progress' })
        return control.handle
      },
      patchSettingsChecked: async (cardId, settings, onFailure) => {
        if ((settings as any).config.streaming_mode !== true || liveSettingsAttempts >= 2) return true
        liveSettingsAttempts++
        onFailure?.({ cardId, operation: 'patchSettings', code: 300317,
          logId: 'live-settings-' + liveSettingsAttempts, message: 'streaming settings rejected' })
        if (liveSettingsAttempts === 2) observeProgressSettings()
        return false
      },
      sendTextRaw: async (_chatId, text) => { notices.push(text); return true },
    })
    try {
      const started = await service.startRun(root, { description: '进度不能隐藏设置失败', identityIds: ['agent:a'], prompt: 'inspect' })
      await progressSettingsWrite
      control.resolve(result('sid-progress-settings'))
      await waitForCondition(() => notices.length === 1)
      const saved = service.getRun(root, started.runId)
      expect(saved.status).toBe('completed')
      expect(saved.presentationErrors).toHaveLength(2)
      expect(notices[0]).toContain('log_id=live-settings-1')
      expect(notices[0]).toContain('log_id=live-settings-2')
      expect(notices[0]).toContain('streaming settings rejected')
    } finally { await service.shutdown('test cleanup') }
  })

  test('needs_input card failures remain recorded and visible after a successful final update', async () => {
    const notices: string[] = []
    const control = controlledHandle()
    let pending: AgentInputRequest | null = null
    let inputRejected = false
    const { service, root } = harness({
      startWorker: opts => {
        queueMicrotask(() => {
          pending = { requestId: 'req-visible-input', questions: [{ id: 'q1', question: 'important-input-question', options: [] }] }
          opts.callbacks?.onNeedsInput?.(pending)
        })
        return {
          ...control.handle,
          pendingInput: () => pending,
          answer: () => { pending = null; control.resolve(result('sid-input-visible')) },
        }
      },
      replaceElementChecked: async (_cardId, _elementId, element) => {
        if (JSON.stringify(element).includes('important-input-question') && !inputRejected) {
          inputRejected = true
          throw new Error('needs-input-presentation-rejected')
        }
        return true
      },
      sendTextRaw: async (_chatId, text) => { notices.push(text); return true },
    })
    try {
      const started = await service.startRun(root, { description: '等待输入仍需提示', identityIds: ['agent:a'], prompt: 'ask' })
      await waitForCondition(() => !!service.getRun(root, started.runId).presentationErrors?.length)
      const waiting = service.getRun(root, started.runId)
      expect(waiting.status).toBe('needs_input')
      expect(waiting.presentationErrors?.[0]).toContain('needs-input-presentation-rejected')
      await service.answer(root, started.runId, { requestId: 'req-visible-input', answers: { q1: 'yes' } })
      await waitForCondition(() => notices.length === 1)
      expect(service.getRun(root, started.runId).status).toBe('completed')
      expect(notices[0]).toContain('needs-input-presentation-rejected')
    } finally { await service.shutdown('test cleanup') }
  })

  test('writes the terminal chat-list summary inside Card Kit config', async () => {
    const settings: object[] = []
    const { service, root } = harness({
      patchSettingsChecked: async (_cardId, value) => { settings.push(value); return true },
    })
    const started = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'summary test' })
    await waitFor(service, root, started.runId, 'completed')
    expect(settings.at(-1)).toEqual({
      config: {
        streaming_mode: false,
        summary: { content: '✅ 委派1' },
      },
    })
  })

  test('runs several full Agents concurrently and persists native sessions', async () => {
    const { service, root, artifacts, textArtifacts } = harness({ identities: [identity('a'), identity('codex')] })
    const started = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a', 'agent:codex'], prompt: 'implement' })
    const terminal = await waitFor(service, root, started.runId, 'completed')
    expect(terminal.workers.map(worker => worker.sessionId)).toEqual(['sid-agent:a', 'sid-agent:codex'])
    expect(artifacts.length).toBeGreaterThan(1)
    expect(textArtifacts.size).toBe(3)
    expect((artifacts.at(-1) as any).workers.every((worker: any) => worker.output === '')).toBe(true)
  })

  test('bridges needs_input to an exact answer and resumes the same process', async () => {
    let resolve!: (value: AgentWorkerResult) => void
    let pending: any = null
    const { service, root } = harness({
      startWorker: opts => {
        const done = new Promise<AgentWorkerResult>(ok => { resolve = ok })
        queueMicrotask(() => {
          pending = { requestId: 'req-1', questions: [{ id: 'q1', question: 'Proceed?', options: [] }] }
          opts.callbacks?.onNeedsInput?.(pending)
        })
        return {
          done,
          pendingInput: () => pending,
          answer(requestId, answers) {
            expect(requestId).toBe('req-1')
            expect(answers).toEqual({ q1: 'yes' })
            pending = null
            resolve(result('sid-input'))
          },
          async cancel() {},
        }
      },
    })
    const started = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'ask if needed', workDir: 'packages/app' })
    await waitFor(service, root, started.runId, 'needs_input')
    await service.answer(root, started.runId, { requestId: 'req-1', answers: { q1: 'yes' } })
    const terminal = await waitFor(service, root, started.runId, 'completed')
    expect(terminal.workers[0].sessionId).toBe('sid-input')
  })

  test('an answer the worker could not deliver fails the call and the run keeps waiting on the same question', async () => {
    let resolve!: (value: AgentWorkerResult) => void
    let pending: any = null
    const { service, root } = harness({
      startWorker: opts => {
        const done = new Promise<AgentWorkerResult>(ok => { resolve = ok })
        queueMicrotask(() => {
          pending = { requestId: 'req-1', questions: [{ id: 'q1', question: '选哪个？', options: [{ label: '甲' }, { label: '乙' }] }] }
          opts.callbacks?.onNeedsInput?.(pending)
        })
        return {
          done,
          pendingInput: () => pending,
          answer(_requestId, answers) {
            if (answers.q1 !== '乙') throw new Error('answer not delivered; the question is still waiting for an answer: 「选哪个？」只能从选项中选择，没有自由回答：丙')
            pending = null
            resolve(result('sid-input'))
          },
          async cancel() {},
        }
      },
    })
    const started = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'ask' })
    await waitFor(service, root, started.runId, 'needs_input')
    const refused = await service.answer(root, started.runId, { requestId: 'req-1', answers: { q1: '丙' } }).then(() => null, error => error)
    expect(String(refused?.message)).toContain('answer not delivered')
    expect(service.getRun(root, started.runId)).toMatchObject({ status: 'needs_input',
      workers: [{ status: 'needs_input', pendingInput: { requestId: 'req-1' } }] })
    await service.answer(root, started.runId, { requestId: 'req-1', answers: { q1: '乙' } })
    await waitFor(service, root, started.runId, 'completed')
  })

  test('follows up through the same provider-native session', async () => {
    const calls: Array<{ prompt: string; resume?: string }> = []
    const { service, root } = harness({
      startWorker: opts => {
        calls.push({ prompt: opts.prompt, resume: opts.resumeSessionId })
        return resolvedHandle(result(opts.resumeSessionId ?? 'sid-first', opts.prompt))
      },
    })
    const first = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'first' })
    await waitFor(service, root, first.runId, 'completed')
    const follow = await service.followUp(root, first.runId, { description: '任务说明', prompt: 'second' })
    await waitFor(service, root, follow.runId, 'completed')
    expect(calls).toEqual([{ prompt: 'first', resume: undefined }, { prompt: 'second', resume: 'sid-first' }])
  })

  for (const provider of ['codex', 'claude', 'dsh'] as const) {
    test(`${provider}: long historical chains do not evict a new task's session index`, async () => {
      const selected = { ...identity(provider), provider }
      const history = completedHistory(520, true)
      const calls: Array<string | undefined> = []
      const { service, root } = harness({
        identities: [selected], loadArtifacts: () => history,
        startWorker: opts => {
          calls.push(opts.resumeSessionId)
          return resolvedHandle(result(opts.resumeSessionId ?? `sid-new-${calls.length}`))
        },
      })
      const first = await service.startRun(root, { description: '新任务', identityIds: [selected.id], prompt: 'first' })
      const terminal = await waitFor(service, root, first.runId, 'completed')
      const other = await service.startRun(root, { description: '触发历史清理', identityIds: [selected.id], prompt: 'other' })
      await waitFor(service, root, other.runId, 'completed')
      const continued = await service.startRun(root, {
        description: '继续新任务', identityIds: [], sessionId: terminal.workers[0]!.sessionId, prompt: 'continue',
      })
      await waitFor(service, root, continued.runId, 'completed')
      expect(continued.parentRunId).toBe(first.runId)
      expect(calls).toEqual([undefined, undefined, 'sid-new-1'])
      expect(service.getRun(root, first.runId).prompt).toBe('first')
    })

    test(`${provider}: continues by session id for three turns including reloaded history`, async () => {
      const selected = { ...identity(provider), provider }
      const workDir = join(session.workDir, `continued-${provider}`)
      mkdirSync(workDir)
      const calls: Array<{ prompt: string; resume?: string; identity: string; effort: string; workDir: string }> = []
      const startWorker: AgentServiceDeps['startWorker'] = opts => {
        calls.push({ prompt: opts.prompt, resume: opts.resumeSessionId, identity: opts.identity.id, effort: opts.effort, workDir: opts.workDir })
        return resolvedHandle(result(opts.resumeSessionId ?? `sid-${provider}`, `reply: ${opts.prompt}`))
      }
      const { service, root } = harness({ identities: [selected], startWorker })
      const first = await service.startRun(root, { description: '任务说明', identityIds: [selected.id], prompt: 'first', workDir: `continued-${provider}` })
      const firstResult = await waitFor(service, root, first.runId, 'completed')
      const sessionId = firstResult.workers[0]!.sessionId!
      const second = await service.startRun(root, { description: '任务说明', identityIds: [], sessionId, prompt: '  second\n', effort: 'low', workDir })
      const secondResult = await waitFor(service, root, second.runId, 'completed')
      expect(secondResult).toMatchObject({ parentRunId: first.runId, parentKind: 'follow_up' })
      expect(secondResult.workers[0]).toMatchObject({ sessionId, output: 'reply:   second\n', effort: 'low' })
      expect(service.getRun(root, first.runId).workers[0]!.output).toBe('reply: first')

      // Disk enumeration is not chronological. Lineage must win even with equal timestamps.
      const history = [secondResult, firstResult].map(run => ({ ...run, createdAt: '2026-09-01T00:00:00Z' }))
      const reloaded = harness({ identities: [selected], startWorker, loadArtifacts: () => history })
      const third = await reloaded.service.startRun(reloaded.root, { description: '任务说明', identityIds: [], sessionId, prompt: 'third' })
      const terminal = await waitFor(reloaded.service, reloaded.root, third.runId, 'completed')
      expect(terminal).toMatchObject({ parentRunId: second.runId, parentKind: 'follow_up', workDir, sessionWorkDir: session.workDir })
      expect(terminal.workers[0]).toMatchObject({ sessionId, effort: 'low', output: 'reply: third' })
      expect(new Set([first.runId, second.runId, third.runId]).size).toBe(3)
      expect(calls).toEqual([
        { prompt: 'first', resume: undefined, identity: selected.id, effort: 'max', workDir },
        { prompt: '  second\n', resume: sessionId, identity: selected.id, effort: 'low', workDir },
        { prompt: 'third', resume: sessionId, identity: selected.id, effort: 'low', workDir },
      ])
    })
  }

  test('retains the latest turn and effort when a reloaded chain exceeds the artifact cache limit', async () => {
    const history = completedHistory(520, true)
    const { service, root } = harness({ loadArtifacts: () => history })
    const continued = await service.startRun(root, {
      description: '继续长会话', identityIds: [], sessionId: 'sid-history', prompt: 'next',
    })
    await waitFor(service, root, continued.runId, 'completed')
    expect(continued.parentRunId).toBe(history.at(-1)!.runId)
    expect(continued.workers[0]!.effort).toBe('low')
  })

  test('retains old run lookup, complete results and follow-up beyond the artifact cache limit', async () => {
    const history = completedHistory(520)
    const calls: Array<string | undefined> = []
    const { service, root, artifactReads } = harness({
      loadArtifacts: () => history,
      startWorker: opts => {
        calls.push(opts.resumeSessionId)
        return resolvedHandle(result(opts.resumeSessionId!))
      },
    })
    const original = service.getRun(root, 'agent_history_0')
    expect(original.prompt).toBe('original prompt 0')
    expect(original.workers[0]!.output).toBe('original output 0')
    expect(artifactReads).toHaveLength(2)
    expect(service.getRun(root, 'agent_history_519').workers[0]!.output).toBe('original output 519')
    expect(artifactReads).toHaveLength(2)
    original.workers[0]!.output = 'caller mutation'
    expect(service.getRun(root, original.runId).workers[0]!.output).toBe('original output 0')
    expect(artifactReads).toHaveLength(4)
    const continued = await service.followUp(root, original.runId, { description: '继续旧任务', prompt: 'next' })
    await waitFor(service, root, continued.runId, 'completed')
    expect(calls).toEqual(['sid-history-0'])
    expect(continued.parentRunId).toBe(original.runId)
  })

  test('checks access before reading evicted artifacts and surfaces missing text instead of an empty result', async () => {
    const history = completedHistory(520)
    const { service, root, textArtifacts, artifactReads } = harness({ loadArtifacts: () => history })
    for (const other of [{ chatId: 'other-chat' }, { sessionName: 'other-session' }, { workDir: '/other-repo' }]) {
      const outsider = service.rootPrincipal({ ...session, ...other })
      expect(() => service.getRun(outsider, 'agent_history_0')).toThrow()
      if (other.chatId || other.workDir) {
        await expect(service.startRun(outsider, { description: '越界恢复', identityIds: [], sessionId: 'sid-history-0', prompt: 'next' }))
          .rejects.toThrow('different project or conversation ID (chat_id)')
      }
    }
    expect(artifactReads).toHaveLength(0)
    const outputArtifact = history[0]!.workers[0]!.outputArtifact!
    expect(textArtifacts.delete(join(AGENT_RUNS_DIR, outputArtifact))).toBe(true)
    expect(() => service.getRun(root, 'agent_history_0')).toThrow('output for agent_history_0 is unreadable')
    expect(() => service.getRun(root, 'agent_history_0')).toThrow('output for agent_history_0 is unreadable')
    expect(artifactReads).toHaveLength(4)
    expect(() => service.getRun(root, 'agent_missing')).toThrow('agent run not found')
  })

  for (const stop of ['parent', 'session', 'shutdown'] as const) {
    test(`${stop}: evicting ancestor artifacts preserves cancellation of an active follow-up`, async () => {
      const history = completedHistory(520, true)
      const control = controlledHandle()
      const { service, root } = harness({ loadArtifacts: () => history, startWorker: () => control.handle })
      const continued = await service.startRun(root, {
        description: '继续长会话', identityIds: [], sessionId: 'sid-history', prompt: 'next',
      })
      await waitFor(service, root, continued.runId, 'running')
      if (stop === 'parent') await service.cancelRun(root, history[0]!.runId, 'test stop')
      else if (stop === 'session') await service.cancelSessionRuns(session.sessionName, session.chatId, 'test stop')
      else await service.shutdown('test stop')
      expect(service.getRun(root, continued.runId).status).toBe('cancelled')
      expect(service.getRun(root, history[0]!.runId).workers[0]!.output).toBe('original output 0')
    })
  }

  test('resumes with another model within the project and rejects callers from other projects or conversation IDs', async () => {
    const calls: Parameters<AgentServiceDeps['startWorker']>[0][] = []
    const { service, root } = harness({
      identities: [identity('a'), identity('b')],
      startWorker: opts => { calls.push(opts); return resolvedHandle(result(opts.resumeSessionId ?? `sid-${opts.identity.id}`)) },
    })
    const first = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a', 'agent:b'], prompt: 'first' })
    await waitFor(service, root, first.runId, 'completed')
    await expect(service.startRun(root, { description: '缺少后端', identityIds: [], sessionId: 'missing', prompt: 'next' }))
      .rejects.toThrow('ownership is unknown')
    const switched = await service.startRun(root, { description: '换模型恢复', identityIds: ['agent:b'], sessionId: 'sid-agent:a', prompt: 'next' })
    await waitFor(service, root, switched.runId, 'completed')
    expect(calls.at(-1)).toMatchObject({ identity: { id: 'agent:b' }, resumeSessionId: 'sid-agent:a' })
    for (const other of [{ chatId: 'other-chat' }, { workDir: '/other-repo' }]) {
      const outsider = service.rootPrincipal({ ...session, ...other })
      await expect(service.startRun(outsider, { description: '跨范围恢复', identityIds: [], sessionId: 'sid-agent:a', prompt: 'next' }))
        .rejects.toThrow('different project or conversation ID (chat_id)')
      await expect(service.followUp(outsider, first.runId, { description: '跨范围恢复', identityId: 'agent:a', prompt: 'next' }))
        .rejects.toThrow('different project or conversation ID (chat_id)')
    }
    const sameProject = service.rootPrincipal({ ...session, sessionName: 'another-session' })
    const resumed = await service.startRun(sameProject, { description: '同项目恢复', identityIds: [], sessionId: 'sid-agent:a', prompt: 'next' })
    await waitFor(service, sameProject, resumed.runId, 'completed')
    expect(resumed.parentRunId).toBeUndefined()
    expect(resumed.resumedFromRunId).toBeDefined()
    const next = await service.startRun(root, { description: '任务说明', identityIds: [], sessionId: 'sid-agent:b', prompt: 'second' })
    const terminal = await waitFor(service, root, next.runId, 'completed')
    expect(terminal.workers).toHaveLength(1)
    expect(terminal.workers[0]).toMatchObject({ identityId: 'agent:b', sessionId: 'sid-agent:b' })
  })

  test('rejects concurrent continuation during card creation and while the native session is running', async () => {
    let enterCard!: () => void
    let releaseCard!: () => void
    const entered = new Promise<void>(resolve => { enterCard = resolve })
    const released = new Promise<void>(resolve => { releaseCard = resolve })
    const control = controlledHandle()
    let cards = 0
    let starts = 0
    const { service, root } = harness({
      sendCard: async () => {
        if (++cards === 2) { enterCard(); await released }
        return `message-${cards}`
      },
      startWorker: opts => ++starts === 2 ? control.handle : resolvedHandle(result(opts.resumeSessionId ?? 'sid')),
    })
    try {
      const first = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'first' })
      await waitFor(service, root, first.runId, 'completed')
      const creating = service.startRun(root, { description: '任务说明', identityIds: [], sessionId: 'sid', prompt: 'second' })
      await entered
      await expect(service.followUp(root, first.runId, { description: '任务说明', prompt: 'duplicate' })).rejects.toThrow('already running or starting')
      expect(cards).toBe(2)
      releaseCard()
      const second = await creating
      await waitFor(service, root, second.runId, 'running')
      await expect(service.followUp(root, first.runId, { description: '任务说明', prompt: 'still duplicate' })).rejects.toThrow('already running or starting')
      await expect(service.startRun(root, { description: '任务说明', identityIds: [], sessionId: 'sid', prompt: 'too early' })).rejects.toThrow('already running or starting')
      control.resolve(result('sid'))
      await waitFor(service, root, second.runId, 'completed')
      const third = await service.startRun(root, { description: '任务说明', identityIds: [], sessionId: 'sid', prompt: 'third' })
      await waitFor(service, root, third.runId, 'completed')
      expect(starts).toBe(3)
    } finally { releaseCard(); await service.shutdown('test cleanup') }
  })

  test('releases a continuation reservation after card failure and rejects unavailable identities', async () => {
    let cards = 0
    let starts = 0
    const selected = identity('a')
    const { service, root } = harness({
      identities: [selected], sendCard: async () => ++cards === 2 ? null : `message-${cards}`,
      startWorker: opts => { starts++; return resolvedHandle(result(opts.resumeSessionId ?? 'sid')) },
    })
    const first = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'first' })
    await waitFor(service, root, first.runId, 'completed')
    await expect(service.startRun(root, { description: '任务说明', identityIds: [], sessionId: 'sid', prompt: 'second' })).rejects.toThrow('card creation failed')
    selected.status = 'catalog_failed'
    await expect(service.startRun(root, { description: '任务说明', identityIds: [], sessionId: 'sid', prompt: 'unavailable' })).rejects.toThrow('catalog_failed')
    selected.status = 'ready'
    expect(starts).toBe(1)
    expect(cards).toBe(2)
    const second = await service.startRun(root, { description: '任务说明', identityIds: [], sessionId: 'sid', prompt: 'second' })
    await waitFor(service, root, second.runId, 'completed')
    expect(starts).toBe(2)
  })

  test('a worker cannot follow up or resume a sibling task', async () => {
    const calls = new Map<string, { opts: Parameters<AgentServiceDeps['startWorker']>[0]; control: ReturnType<typeof controlledHandle> }>()
    const { service, root } = harness({ startWorker: opts => {
      const control = controlledHandle()
      calls.set(opts.prompt, { opts, control })
      return control.handle
    } })
    const request = { description: '并行任务', identityIds: ['agent:a'] }
    const spawn = async (prompt: string) => {
      const run = await service.startRun(root, { ...request, prompt })
      await waitForCondition(() => calls.has(prompt))
      const capability = calls.get(prompt)!.opts.hostEnv.LODESTAR_AGENT_CAPABILITY!
      return { run, principal: service.principalForCapability(capability)! }
    }
    const a = await spawn('sibling-a')
    const b = await spawn('sibling-b')
    calls.get('sibling-a')!.control.resolve(result('sid-a'))
    calls.get('sibling-b')!.control.resolve(result('sid-b'))
    await waitFor(service, root, a.run.runId, 'completed')
    await waitFor(service, root, b.run.runId, 'completed')
    await expect(service.followUp(a.principal, b.run.runId, { description: '越权续跑', prompt: 'sibling' }))
      .rejects.toThrow('not found')
    await expect(service.startRun(a.principal, { description: '越权恢复', identityIds: [], sessionId: 'sid-b', prompt: 'sibling' }))
      .rejects.toThrow('outside this worker capability')
  })

  test.each(['session', 'project'] as const)('%s workers delegate and resume descendants without a depth limit', async kind => {
    const calls = new Map<string, { opts: Parameters<AgentServiceDeps['startWorker']>[0]; control: ReturnType<typeof controlledHandle> }>()
    const { service } = harness({ startWorker: opts => {
      const control = controlledHandle()
      calls.set(opts.prompt, { opts, control })
      return control.handle
    } })
    const remember = () => {}
    const owner = kind === 'session' ? service.rootPrincipal({ ...session, opts: { groupTpm: { remember } } }) : service.projectPrincipal({
      owner: { kind: 'project', name: session.sessionName, chatId: session.chatId, workDir: session.workDir },
    })
    const request = { description: '继续委派', identityIds: ['agent:a'] }
    const spawn = async (caller: AgentPrincipal, prompt: string, workDir?: string) => {
      const run = await service.startRun(caller, { ...request, prompt, workDir })
      await waitForCondition(() => calls.has(prompt))
      const capability = calls.get(prompt)!.opts.hostEnv.LODESTAR_AGENT_CAPABILITY!
      return { run, capability, principal: service.principalForCapability(capability)! }
    }
    try {
      const parent = await spawn(owner, 'parent', 'packages/app')
      const child = await spawn(parent.principal, 'child')
      expect(child.run).toMatchObject({ parentRunId: parent.run.runId, parentKind: 'delegate', depth: 1,
        workDir: parent.run.workDir, owner: parent.run.owner })
      const descendants = [child]
      for (let depth = 2; depth <= 8; depth++) {
        const next = await spawn(descendants.at(-1)!.principal, `depth-${depth}`)
        expect(next.run.depth).toBe(depth)
        descendants.push(next)
      }
      const unrelated = await spawn(owner, 'unrelated')
      expect(() => service.getRun(parent.principal, unrelated.run.runId)).toThrow('not found')
      await expect(service.cancelRun(parent.principal, parent.run.runId)).rejects.toThrow('containing run')
      if (kind === 'project') {
        await expect(service.answer(parent.principal, child.run.runId, { requestId: 'q', answers: { q: 'yes' } }))
          .rejects.toThrow('non-interactive')
      }

      calls.get('child')!.control.resolve(result('child-native'))
      await waitFor(service, owner, child.run.runId, 'completed')
      const resumed = await service.startRun(parent.principal, {
        description: '按会话继续', identityIds: [], sessionId: 'child-native', prompt: 'resume',
      })
      await waitForCondition(() => calls.has('resume'))
      expect(resumed).toMatchObject({ parentRunId: parent.run.runId, parentKind: 'delegate', depth: 1,
        resumedFromRunId: child.run.runId })
      expect(calls.get('resume')!.opts.resumeSessionId).toBe('child-native')
      calls.get('resume')!.control.resolve(result('child-native'))
      await waitFor(service, owner, resumed.runId, 'completed')
      const followed = await service.followUp(parent.principal, resumed.runId, { description: '继续子任务', prompt: 'follow-up' })
      await waitForCondition(() => calls.has('follow-up'))
      expect(followed).toMatchObject({ parentRunId: parent.run.runId, parentKind: 'delegate', depth: 1,
        resumedFromRunId: resumed.runId })
      expect(service.getRun(parent.principal, followed.runId).runId).toBe(followed.runId)
      for (const { opts } of calls.values()) {
        expect(opts.projectBound).toBe(kind === 'project')
        expect(opts.callbacks?.onUsageSession).toBe(kind === 'session' ? remember : undefined)
      }

      await service.cancelRun(owner, parent.run.runId, 'stop nested task tree')
      for (const descendant of descendants.slice(1)) {
        expect(service.getRun(owner, descendant.run.runId).status).toBe('cancelled')
        expect(service.principalForCapability(descendant.capability)).toBeNull()
      }
      expect(service.getRun(owner, followed.runId).status).toBe('cancelled')
      expect(service.getRun(owner, unrelated.run.runId).status).toBe('running')
      expect(service.principalForCapability(parent.capability)).toBeNull()
    } finally { await service.shutdown('test cleanup') }
  })

  test.each(['session', 'project'] as const)('%s cancellation reaches a pending grandchild after its ancestors finish', async kind => {
    let cardEntered!: () => void
    let releaseCard!: () => void
    const entered = new Promise<void>(resolve => { cardEntered = resolve })
    const released = new Promise<void>(resolve => { releaseCard = resolve })
    let cards = 0
    const calls: Parameters<AgentServiceDeps['startWorker']>[0][] = []
    const controls = [controlledHandle(), controlledHandle()]
    const { service, root } = harness({
      sendCard: async () => `message-${cards}`,
      startWorker: opts => { calls.push(opts); return controls[calls.length - 1]!.handle },
    })
    const add = service.presentation.add.bind(service.presentation)
    service.presentation.add = async snapshot => {
      // Hold admission before entering the shared chat writer, so ancestor
      // results can finish while this child is still opening its card.
      if (++cards === 3) { cardEntered(); await released }
      return add(snapshot)
    }
    const owner = kind === 'session' ? root : service.projectPrincipal({
      owner: { kind: 'project', name: session.sessionName, chatId: session.chatId, workDir: session.workDir },
    })
    // Project calls are silent by default; this race needs the card path in both modes.
    const request = { description: '开卡期间取消', identityIds: ['agent:a'], prompt: 'task', ...(kind === 'project' ? { display: 'card' as const } : {}) }
    try {
      const parent = await service.startRun(owner, request)
      await waitForCondition(() => calls.length === 1)
      const worker = service.principalForCapability(calls[0].hostEnv.LODESTAR_AGENT_CAPABILITY!)!
      const child = await service.startRun(worker, request)
      await waitForCondition(() => calls.length === 2)
      const childWorker = service.principalForCapability(calls[1].hostEnv.LODESTAR_AGENT_CAPABILITY!)!
      const creating = service.startRun(childWorker, request)
      await entered
      controls[0].resolve(result('parent-native'))
      controls[1].resolve(result('child-native'))
      await waitFor(service, owner, parent.runId, 'completed')
      await waitFor(service, owner, child.runId, 'completed')
      expect(await service.cancelRun(owner, parent.runId, 'cancel pending descendant')).toBe(true)
      releaseCard()
      const grandchild = await creating
      expect(grandchild.status).toBe('cancelled')
      expect(calls).toHaveLength(2)
    } finally { releaseCard(); await service.shutdown('test cleanup') }
  })

  test('marks interrupted durable runs failed on daemon restart', () => {
    const active = {
      runId: 'agent_old', sessionName: 'project', chatId: 'chat-1', workDir: session.workDir, prompt: 'old', depth: 0,
      status: 'running' as const, createdAt: new Date().toISOString(), workers: [{
        identityId: 'agent:a', identityName: 'A', tokenSourceId: 'a', provider: 'claude' as const,
        model: 'm', effort: 'max', status: 'running' as const, output: '', steps: [],
      }],
    }
    const { service, root } = harness({ loadArtifacts: () => [active] })
    expect(service.getRun(root, 'agent_old')).toMatchObject({ status: 'failed', error: expect.stringContaining('daemon restarted') })
  })

  test('the main Agent can continue legacy nested history as a directly owned task', async () => {
    const source = {
      runId: 'agent_legacy', sessionName: 'project', chatId: 'chat-1', workDir: session.workDir, prompt: 'old task', depth: 2,
      status: 'completed' as const, createdAt: '2026-09-05T00:00:00Z', workers: [{
        identityId: 'agent:a', identityName: 'A', tokenSourceId: 'a', provider: 'claude' as const,
        model: 'model-a', effort: 'max', status: 'completed' as const, output: 'old result', steps: [], sessionId: 'legacy-session',
      }],
    }
    let resumed: string | undefined
    const { service, root } = harness({
      loadArtifacts: () => [source],
      startWorker: opts => {
        resumed = opts.resumeSessionId
        return resolvedHandle(result(opts.resumeSessionId!))
      },
    })
    const follow = await service.followUp(root, source.runId, { description: '任务说明', prompt: 'continue' })
    await waitFor(service, root, follow.runId, 'completed')
    expect(resumed).toBe('legacy-session')
    expect(follow.depth).toBe(0)
    expect(follow.parentKind).toBe('follow_up')
    expect(service.getRun(root, source.runId).depth).toBe(2)
  })

  test('invalidates a root run whose card was opening when the Session was cancelled', async () => {
    let cardEntered!: () => void
    let releaseCard!: () => void
    const entered = new Promise<void>(resolve => { cardEntered = resolve })
    const released = new Promise<void>(resolve => { releaseCard = resolve })
    let starts = 0
    const { service, root } = harness({
      sendCard: async () => { cardEntered(); await released; return 'message-root-race' },
      startWorker: opts => { starts++; return resolvedHandle(result(`sid-${opts.identity.id}`)) },
    })
    const creating = service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'racing root' })
    await entered
    await service.cancelSessionRuns('project', 'chat-1', 'session stop')
    releaseCard()
    const run = await creating
    expect(run.status).toBe('cancelled')
    expect(starts).toBe(0)
  })

  test('shutdown closes admission and drains runs still opening their first card', async () => {
    let cardEntered!: () => void
    let releaseCard!: () => void
    const entered = new Promise<void>(resolve => { cardEntered = resolve })
    const released = new Promise<void>(resolve => { releaseCard = resolve })
    let starts = 0
    let shutdownComplete = false
    const { service, root } = harness({
      loadArtifacts: () => completedHistory(1),
      sendCard: async () => { cardEntered(); await released; return 'message-shutdown-race' },
      startWorker: () => { starts++; return resolvedHandle(result('unexpected')) },
    })
    const creating = service.startRun(root, { description: '关停期间开卡', identityIds: ['agent:a'], prompt: 'racing root' })
    await entered
    const stopping = service.shutdown('daemon shutdown').then(() => { shutdownComplete = true })
    try {
      await expect(service.startRun(root, { description: '关停后拒绝新建', identityIds: ['agent:a'], prompt: 'late root' }))
        .rejects.toThrow('shutting down')
      await expect(service.followUp(root, 'agent_history_0', { description: '关停后拒绝续跑', prompt: 'late follow-up' }))
        .rejects.toThrow('shutting down')
      expect(shutdownComplete).toBe(false)
    } finally { releaseCard() }
    const run = await creating
    await stopping
    expect(run.status).toBe('cancelled')
    expect(starts).toBe(0)
    expect(shutdownComplete).toBe(true)
  })

  test('shutdown still closes chats when a run still opening its card fails', async () => {
    let cardEntered!: () => void
    let failCard!: () => void
    const entered = new Promise<void>(resolve => { cardEntered = resolve })
    const failed = new Promise<void>(resolve => { failCard = resolve })
    const { service, root } = harness({
      sendCard: async () => { cardEntered(); await failed; throw new Error('card rejected') },
    })
    const closed: string[] = []
    service.presentation.closeChat = async chatId => { closed.push(chatId) }
    const creating = service.startRun(root, { description: '关停期间开卡失败', identityIds: ['agent:a'], prompt: 'racing root' })
    const creationError = creating.catch(error => error)
    await entered
    const stopping = service.shutdown('daemon shutdown')
    failCard()
    expect(String(await creationError)).toContain('card rejected')
    await stopping
    expect(closed).toEqual(['chat-1'])
  })

  test('card initialisation failure keeps the original error when the failure notice cannot be sent', async () => {
    const { service, root } = harness({
      sendCard: async () => { throw new Error('card rejected') },
      sendTextRaw: async () => { throw new Error('notice rejected') },
    })
    try {
      await expect(service.startRun(root, { description: '开卡失败', identityIds: ['agent:a'], prompt: 'fails' }))
        .rejects.toThrow('card rejected')
    } finally { await service.shutdown('test cleanup') }
  })

  test('invalidates a main-Agent follow-up whose card was opening during Session cancellation', async () => {
    let cardEntered!: () => void
    let releaseCard!: () => void
    const entered = new Promise<void>(resolve => { cardEntered = resolve })
    const released = new Promise<void>(resolve => { releaseCard = resolve })
    let cards = 0
    let starts = 0
    const { service, root } = harness({
      sendCard: async () => {
        if (++cards === 1) return 'message-original'
        cardEntered()
        await released
        return 'message-follow-up'
      },
      startWorker: opts => { starts++; return resolvedHandle(result(`sid-${opts.identity.id}`)) },
    })
    const source = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'original' })
    await waitFor(service, root, source.runId, 'completed')
    const creating = service.followUp(root, source.runId, { description: '任务说明', prompt: 'continue' })
    await entered
    await service.cancelSessionRuns('project', 'chat-1', 'stop')
    releaseCard()
    const follow = await creating
    expect(follow.status).toBe('cancelled')
    expect(follow.depth).toBe(0)
    expect(starts).toBe(1)
  })

  test.each(['session', 'project'] as const)('%s starts more than 64 active runs and 128 workers without local limits', async kind => {
    const identities = [identity('codex'), identity('claude')]
    const controls: ReturnType<typeof controlledHandle>[] = []
    const { service, root } = harness({
      identities,
      startWorker: () => {
        const control = controlledHandle()
        controls.push(control)
        return control.handle
      },
    })
    const principal = kind === 'session' ? root : service.projectPrincipal({
      owner: { kind: 'project', name: session.sessionName, chatId: session.chatId, workDir: session.workDir },
    })
    try {
      const runs = await Promise.all(Array.from({ length: 65 }, (_, index) => service.startRun(principal, {
        description: `并行任务 ${index}`, identityIds: identities.map(item => item.id), prompt: 'parallel work',
      })))
      await waitForCondition(() => controls.length === 130)
      for (const run of runs) {
        const current = service.getRun(principal, run.runId)
        expect(current.status).toBe('running')
        expect(current.workers.every(worker => worker.status === 'running' && !worker.queuedReason)).toBe(true)
      }
    } finally {
      await service.shutdown('test cleanup')
    }
  })

  test('starts OpenRouter and other models across session and project calls without local limits', async () => {
    const router = ['router-a', 'router-b', 'router-c'].map(openRouterIdentity)
    const others = Array.from({ length: 7 }, (_, i) => identity(`other-${i}`))
    const controls = new Map<string, ReturnType<typeof controlledHandle>>()
    const { service, root } = harness({
      identities: [...router, ...others],
      startWorker: opts => {
        const control = controlledHandle()
        controls.set(opts.identity.id, control)
        return control.handle
      },
    })
    const otherRoot = service.projectPrincipal({
      owner: { kind: 'project', name: 'other-project', chatId: 'chat-2', workDir: join(testDir, 'other') },
    })
    try {
      await service.startRun(root, { description: '任务说明', identityIds: router.slice(0, 2).map(item => item.id), prompt: 'first project' })
      const started = await service.startRun(otherRoot, { description: '任务说明',
        identityIds: [router[2]!.id, ...others.map(item => item.id)], prompt: 'second project',
      })
      await waitForCondition(() => controls.size === 10)
      const workers = service.getRun(otherRoot, started.runId).workers
      expect(workers.every(worker => worker.status === 'running' && !worker.queuedReason)).toBe(true)
      expect(router.every(item => controls.has(item.id))).toBe(true)
    } finally {
      await service.shutdown('test cleanup')
    }
  })

  test.each(['completed', 'failed', 'cancelled'] as const)('OpenRouter tasks settle as %s without affecting concurrent tasks', async status => {
    const identities = Array.from({ length: 4 }, (_, i) => openRouterIdentity(`router-${i}`))
    const controls = new Map<string, ReturnType<typeof controlledHandle>>()
    const { service, root } = harness({
      identities,
      startWorker: opts => {
        const control = controlledHandle()
        controls.set(opts.identity.id, control)
        return control.handle
      },
    })
    try {
      const runs = []
      for (const item of identities) runs.push(await service.startRun(root, { description: '任务说明', identityIds: [item.id], prompt: 'work' }))
      await waitForCondition(() => controls.size === 4)
      await service.cancelRun(root, runs[2]!.runId, 'cancel another task')
      const first = controls.get(identities[0]!.id)!
      if (status === 'completed') first.resolve(result('first-finished'))
      else if (status === 'failed') first.reject(new Error('upstream 429'))
      else await service.cancelRun(root, runs[0]!.runId, 'cancel running task')
      const terminal = await waitFor(service, root, runs[0]!.runId, status)
      if (status === 'failed') expect(terminal.workers[0]!.error).toBe('upstream 429')
      expect(service.getRun(root, runs[2]!.runId).status).toBe('cancelled')
      expect(service.getRun(root, runs[1]!.runId).status).toBe('running')
      expect(service.getRun(root, runs[3]!.runId).status).toBe('running')
      expect(controls.size).toBe(4)
    } finally {
      await service.shutdown('test cleanup')
    }
  })

  test('OpenRouter input waits and native follow-ups do not block other tasks', async () => {
    const identities = ['router-a', 'router-b', 'router-c'].map(openRouterIdentity)
    const controls = new Map<string, ReturnType<typeof controlledHandle>>()
    let pending: any = null
    let resumedSession: string | undefined
    const { service, root } = harness({
      identities,
      startWorker: opts => {
        if (opts.resumeSessionId) {
          resumedSession = opts.resumeSessionId
          return resolvedHandle(result(opts.resumeSessionId))
        }
        const control = controlledHandle()
        controls.set(opts.identity.id, control)
        if (opts.identity.id === identities[0]!.id) {
          queueMicrotask(() => {
            pending = { requestId: 'req-router', questions: [{ id: 'q1', question: 'Proceed?', options: [] }] }
            opts.callbacks?.onNeedsInput?.(pending)
          })
          return {
            ...control.handle,
            pendingInput: () => pending,
            answer: () => { pending = null; control.resolve(result('sid-router')) },
          }
        }
        return control.handle
      },
    })
    try {
      const first = await service.startRun(root, { description: '任务说明', identityIds: [identities[0]!.id], prompt: 'ask if needed' })
      await waitFor(service, root, first.runId, 'needs_input')
      const second = await service.startRun(root, { description: '任务说明', identityIds: [identities[1]!.id], prompt: 'work' })
      const third = await service.startRun(root, { description: '任务说明', identityIds: [identities[2]!.id], prompt: 'wait' })
      await waitForCondition(() => controls.size === 3)
      expect(service.getRun(root, first.runId).status).toBe('needs_input')
      expect(service.getRun(root, third.runId).status).toBe('running')
      await service.answer(root, first.runId, { requestId: 'req-router', answers: { q1: 'yes' } })
      await waitFor(service, root, first.runId, 'completed')
      const follow = await service.followUp(root, first.runId, { description: '任务说明', prompt: 'continue' })
      await waitFor(service, root, follow.runId, 'completed')
      expect(resumedSession).toBe('sid-router')
      expect(service.getRun(root, second.runId).status).toBe('running')
      expect(service.getRun(root, third.runId).status).toBe('running')
    } finally {
      await service.shutdown('test cleanup')
    }
  })

  test('retains an OpenRouter process after failed cancellation without blocking other tasks', async () => {
    const identities = ['router-a', 'router-b', 'router-c'].map(openRouterIdentity)
    const controls = new Map<string, ReturnType<typeof controlledHandle>>()
    let alive = true
    let rejectCancel = true
    const { service, root } = harness({
      identities,
      startWorker: opts => {
        const control = controlledHandle()
        controls.set(opts.identity.id, control)
        if (opts.identity.id !== identities[0]!.id) return control.handle
        return {
          ...control.handle,
          isAlive: () => alive,
          cancel: async () => {
            if (rejectCancel) {
              const error = new Error('kill was not confirmed')
              control.reject(error)
              throw error
            }
            alive = false
          },
        }
      },
    })
    try {
      const first = await service.startRun(root, { description: '任务说明', identityIds: [identities[0]!.id], prompt: 'work' })
      await service.startRun(root, { description: '任务说明', identityIds: [identities[1]!.id], prompt: 'work' })
      const third = await service.startRun(root, { description: '任务说明', identityIds: [identities[2]!.id], prompt: 'wait' })
      await waitForCondition(() => controls.size === 3)
      await expect(service.cancelRun(root, first.runId, 'stop')).rejects.toThrow('kill was not confirmed')
      expect(service.getRun(root, first.runId).status).toBe('failed')
      expect(service.getRun(root, third.runId).status).toBe('running')
      expect(alive).toBe(true)
      rejectCancel = false
      await service.cancelRun(root, first.runId, 'retry stop')
      expect(controls.size).toBe(3)
      expect(alive).toBe(false)
    } finally {
      rejectCancel = false
      await service.shutdown('test cleanup')
    }
  })

  test('failed cancellation keeps the process tracked, surfaces to Session and can be retried', async () => {
    const control = controlledHandle()
    let alive = true
    let rejectCancel = true
    const { service, root } = harness({
      startWorker: () => ({
        ...control.handle,
        isAlive: () => alive,
        cancel: async () => {
          if (rejectCancel) {
            const error = new Error('kill was not confirmed')
            control.reject(error)
            throw error
          }
          alive = false
        },
      }),
    })
    const started = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'work' })
    await waitFor(service, root, started.runId, 'running')
    await new Promise(resolve => setTimeout(resolve, 1))
    await expect(service.cancelSessionRuns(session.sessionName, session.chatId, 'stop'))
      .rejects.toThrow('kill was not confirmed')
    expect(service.getRun(root, started.runId).status).toBe('failed')
    expect(service.getRun(root, started.runId).error).toContain('kill was not confirmed')
    expect(alive).toBe(true)
    await expect(service.followUp(root, started.runId, { description: '任务说明', prompt: 'resume too early' }))
      .rejects.toThrow('process has not stopped')
    rejectCancel = false
    expect(await service.cancelRun(root, started.runId, 'retry stop')).toBe(true)
    expect(alive).toBe(false)
    expect(await service.cancelRun(root, started.runId, 'already stopped')).toBe(false)
  })

  test('saves partial output even when the worker ultimately fails', async () => {
    const { service, root, textArtifacts } = harness({
      startWorker: () => ({
        ...resolvedHandle(result('partial-session')),
        done: Promise.reject(new AgentWorkerFailure(new Error('upstream failed'), '调查结果仍应保留', 'partial-session')),
      }),
    })
    const started = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'investigate' })
    const failed = await waitFor(service, root, started.runId, 'failed')
    expect(failed.workers[0]!.output).toBe('调查结果仍应保留')
    expect(failed.workers[0]!.error).toBe('upstream failed')
    expect([...textArtifacts.values()]).toContain('调查结果仍应保留')
  })

  test('cancellation updates every worker panel when more than eight workers are running', async () => {
    const identities = Array.from({ length: 9 }, (_, i) => identity(`cancel-${i}`))
    const panels = new Map<string, any>()
    let starts = 0
    const { service, root } = harness({
      identities,
      startWorker: () => { starts++; return controlledHandle().handle },
      replaceElementChecked: async (_cardId, id, element) => {
        if (id.startsWith('ar_')) panels.set(id, element)
        return true
      },
    })
    const run = await service.startRun(root, { description: '任务说明', identityIds: identities.map(item => item.id), prompt: 'tasks' })
    await waitForCondition(() => starts === identities.length)
    await service.cancelRun(root, run.runId, '用户取消')
    expect(panels.size).toBe(1)
    for (const panel of panels.values()) {
      expect(panel.header.title.content).toContain('取消')
      expect(panel.expanded).toBe(false)
      for (const item of identities) expect(JSON.stringify(panel)).toContain(item.displayName)
      expect(JSON.stringify(panel)).toContain('停止原因')
      expect(JSON.stringify(panel)).not.toContain('等待执行名额')
    }
    expect(starts).toBe(identities.length)
  })
})

describe('a run without a process always reaches a terminal state', () => {
  const diskFull = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
  const project = () => ({ owner: { kind: 'project' as const, name: session.sessionName, chatId: session.chatId, workDir: session.workDir } })
  const lastRecord = (artifacts: unknown[], runId: string) =>
    (artifacts as AgentRunSnapshot[]).filter(run => run.runId === runId).at(-1)!

  test('one failed write of a failed result still settles the run with its output and reason', async () => {
    let failNext = false
    const control = controlledHandle()
    const { service, root, artifacts } = harness({
      startWorker: () => control.handle,
      beforeWrite: () => { if (failNext) { failNext = false; throw diskFull() } },
    })
    const started = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'work' })
    await waitFor(service, root, started.runId, 'running')
    await new Promise(resolve => setTimeout(resolve, 1))
    failNext = true
    control.reject(new AgentWorkerFailure(new Error('upstream 500'), 'partial output', 'sid-partial'))
    const failed = await waitFor(service, root, started.runId, 'failed')
    expect(failNext).toBe(false)
    expect(failed.workers[0]).toMatchObject({ status: 'failed', error: 'upstream 500', output: 'partial output', sessionId: 'sid-partial' })
    expect(failed.workers[0]!.finishedAt).toBeString()
    await waitForCondition(() => lastRecord(artifacts, started.runId).status === 'failed')
    expect(lastRecord(artifacts, started.runId).workers[0]).toMatchObject({ status: 'failed', error: 'upstream 500', sessionId: 'sid-partial' })
  })

  test('one failed write of a finished result does not turn it into a failure', async () => {
    let failNext = false
    const control = controlledHandle()
    const { service, root, artifacts } = harness({
      startWorker: () => control.handle,
      beforeWrite: () => { if (failNext) { failNext = false; throw diskFull() } },
    })
    const started = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'work' })
    await waitFor(service, root, started.runId, 'running')
    await new Promise(resolve => setTimeout(resolve, 1))
    failNext = true
    control.resolve(result('sid-done', 'finished output'))
    const completed = await waitFor(service, root, started.runId, 'completed')
    expect(failNext).toBe(false)
    expect(completed.workers[0]).toMatchObject({ status: 'completed', output: 'finished output' })
    expect(completed.workers[0]!.error).toBeUndefined()
    await waitForCondition(() => lastRecord(artifacts, started.runId).status === 'completed')
  })

  test('failed writes while a worker runs neither stop it nor hide a delivered answer', async () => {
    let full = false
    const question: AgentInputRequest = { requestId: 'question-1', questions: [{ id: 'q', question: 'Proceed?', options: [] }] }
    const control = controlledHandle()
    let waiting: AgentInputRequest | null = null
    const { service, root } = harness({
      startWorker: opts => {
        // Same contract as the real runner: a throwing callback ends the worker.
        setTimeout(() => {
          full = true
          try {
            opts.callbacks!.onSession!('sid-disk')
            waiting = question
            opts.callbacks!.onNeedsInput!(question)
          } catch (error) { control.reject(error as Error) }
        }, 1)
        return { ...control.handle, pendingInput: () => waiting, answer: () => { waiting = null } }
      },
      beforeWrite: () => { if (full) throw diskFull() },
    })
    const started = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'work' })
    await waitForCondition(() => ['needs_input', 'failed'].includes(service.getRun(root, started.runId).status))
    expect(service.getRun(root, started.runId).status).toBe('needs_input')
    expect((await service.answer(root, started.runId, { requestId: 'question-1', answers: { q: 'yes' } })).status).toBe('running')
    full = false
    control.resolve(result('sid-disk', 'finished output'))
    expect((await waitFor(service, root, started.runId, 'completed')).workers[0]!.output).toBe('finished output')
  })

  test.each(['completed', 'failed'] as const)('a disk that stays full still ends the run and keeps the %s worker', async outcome => {
    let full = false
    const notices: string[] = []
    const control = controlledHandle()
    const { service, root } = harness({
      startWorker: () => control.handle,
      sendTextRaw: async (_chatId, text) => { notices.push(text); return true },
      beforeWrite: () => { if (full) throw diskFull() },
    })
    const started = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'work' })
    await waitFor(service, root, started.runId, 'running')
    await new Promise(resolve => setTimeout(resolve, 1))
    full = true
    if (outcome === 'completed') control.resolve(result('sid-full', 'the output'))
    else control.reject(new AgentWorkerFailure(new Error('upstream 500'), 'the output', 'sid-full'))
    await waitForCondition(() => notices.length > 0)
    const settled = service.getRun(root, started.runId)
    expect(settled.status).toBe('failed')
    expect(settled.error).toContain('ENOSPC')
    expect(settled.workers[0]).toMatchObject({ status: outcome, output: 'the output' })
    expect(notices).toEqual([expect.stringContaining('收尾失败')])
  })

  test.each(['silent', 'card'] as const)('a %s run whose first record could not be written fails and does not hold its request id', async display => {
    let failFirst = true
    let starts = 0
    const panels: string[] = []
    const settings: any[] = []
    const { service, artifacts } = harness({
      startWorker: () => { starts++; return resolvedHandle(result('sid-retry', 'retried output')) },
      replaceElementChecked: async (_cardId, _id, element) => { panels.push(JSON.stringify(element)); return true },
      patchSettingsChecked: async (_cardId, value) => { settings.push(value); return true },
      beforeWrite: () => { if (failFirst) { failFirst = false; throw diskFull() } },
    })
    const principal = service.projectPrincipal(project())
    const input = { description: '任务说明', identityIds: ['agent:a'], prompt: 'work', display, requestId: 'job-disk' }
    expect(String(await service.startRun(principal, input).then(() => null, error => error))).toContain('ENOSPC')
    expect(starts).toBe(0)
    const refused = (artifacts as AgentRunSnapshot[]).at(-1)!
    expect(refused).toMatchObject({ status: 'failed', error: expect.stringContaining('ENOSPC') })
    expect(refused.requestId).toBeUndefined()
    expect(refused.workers[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('ENOSPC') })
    if (display === 'card') {
      expect(panels.at(-1)).toContain('ENOSPC')
      expect(settings.at(-1).config.streaming_mode).toBe(false)
    }
    const retried = await service.startRun(principal, input)
    expect(retried.runId).not.toBe(refused.runId)
    expect((await waitFor(service, principal, retried.runId, 'completed')).workers[0]!.output).toBe('retried output')
    expect(starts).toBe(1)
  })

  test('a run cancelled while its card was opening is cancelled even when that write fails', async () => {
    let entered!: () => void
    let release!: () => void
    const opening = new Promise<void>(resolve => { entered = resolve })
    const released = new Promise<void>(resolve => { release = resolve })
    let failNext = true
    const { service, root } = harness({
      sendCard: async () => { entered(); await released; return 'message-cancelled' },
      startWorker: () => { throw new Error('must not start') },
      beforeWrite: () => { if (failNext) { failNext = false; throw diskFull() } },
    })
    const creating = service.startRun(root, { description: '任务说明', identityIds: ['agent:a'], prompt: 'work' })
    const settled = creating.then(run => run.status, error => String(error))
    await opening
    await service.cancelSessionRuns(session.sessionName, session.chatId, 'stop')
    release()
    expect(await settled).toBe('cancelled')
  })

  /** Two workers; `b` is still alive after the first cancellation. */
  function halfStopped() {
    const calls: Parameters<AgentServiceDeps['startWorker']>[0][] = []
    const panels: any[] = []
    const settings: any[] = []
    const state = { alive: true, killFails: true }
    const h = harness({
      identities: [identity('a'), identity('b')],
      replaceElementChecked: async (_cardId, _id, element) => { panels.push(element); return true },
      patchSettingsChecked: async (_cardId, value) => { settings.push(value); return true },
      startWorker: opts => {
        calls.push(opts)
        if (opts.resumeSessionId) return resolvedHandle(result(opts.resumeSessionId, 'continued'))
        const control = controlledHandle()
        queueMicrotask(() => opts.callbacks?.onSession?.(`sid-${opts.identity.id}`))
        if (opts.identity.id === 'agent:a') return control.handle
        return {
          ...control.handle,
          isAlive: () => state.alive,
          cancel: async reason => {
            control.reject(new AgentWorkerFailure(new Error(reason), 'partial b', `sid-${opts.identity.id}`))
            await control.handle.done.catch(() => {})
            if (state.killFails) throw new Error('process exit not confirmed')
            state.alive = false
          },
        }
      },
    })
    return { ...h, calls, panels, settings, state }
  }

  test('a cancellation that cannot confirm one process settles every worker and releases only the exited ones', async () => {
    const { service, root, calls, panels, settings, state } = halfStopped()
    const started = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a', 'agent:b'], prompt: 'work' })
    await waitForCondition(() => service.getRun(root, started.runId).workers.every(worker => !!worker.sessionId))
    expect(String(await service.cancelRun(root, started.runId, '用户停止').then(() => null, error => error))).toContain('process exit not confirmed')

    const failed = service.getRun(root, started.runId)
    expect(failed).toMatchObject({ status: 'failed', error: expect.stringContaining('process exit not confirmed') })
    expect(failed.finishedAt).toBeString()
    expect(failed.workers.map(worker => [worker.status, worker.error])).toEqual([
      ['cancelled', '用户停止'],
      ['failed', expect.stringContaining('process exit not confirmed')],
    ])
    expect(failed.workers.every(worker => !!worker.finishedAt)).toBe(true)
    expect(failed.workers[1]!.output).toBe('partial b')
    expect(JSON.stringify(panels.at(-1))).toContain('process exit not confirmed')
    expect(settings.at(-1).config.streaming_mode).toBe(false)

    // `a` has exited; `b` may still write its native session until it exits.
    const resume = (id: string) => service.startRun(root, { description: '续接', identityIds: [`agent:${id}`], sessionId: `sid-agent:${id}`, prompt: 'next' })
    await waitFor(service, root, (await resume('a')).runId, 'completed')
    expect(String(await resume('b').then(() => null, error => error))).toContain('already running')
    state.alive = false
    await waitFor(service, root, (await resume('b')).runId, 'completed')
    expect(calls.filter(call => call.resumeSessionId).map(call => call.resumeSessionId)).toEqual(['sid-agent:a', 'sid-agent:b'])
  })

  test('a repeated cancellation stops the remaining process and leaves the settled record alone', async () => {
    const { service, root, state } = halfStopped()
    const started = await service.startRun(root, { description: '任务说明', identityIds: ['agent:a', 'agent:b'], prompt: 'work' })
    await waitForCondition(() => service.getRun(root, started.runId).workers.every(worker => !!worker.sessionId))
    await service.cancelRun(root, started.runId, '用户停止').catch(() => {})
    const settled = service.getRun(root, started.runId)
    state.killFails = false
    expect(await service.cancelRun(root, started.runId, '再停一次')).toBe(true)
    expect(state.alive).toBe(false)
    expect(service.getRun(root, started.runId)).toEqual(settled)
    expect(await service.cancelRun(root, started.runId, '已经停了')).toBe(false)
  })

  test('after a daemon restart the sessions of a half-stopped run can be continued', async () => {
    const before = halfStopped()
    const started = await before.service.startRun(before.root, { description: '任务说明', identityIds: ['agent:a', 'agent:b'], prompt: 'work' })
    await waitForCondition(() => before.service.getRun(before.root, started.runId).workers.every(worker => !!worker.sessionId))
    await before.service.cancelRun(before.root, started.runId, '用户停止').catch(() => {})
    const { service, root } = harness({
      identities: [identity('a'), identity('b')],
      loadArtifacts: () => [structuredClone(lastRecord(before.artifacts, started.runId))],
      startWorker: opts => resolvedHandle(result(opts.resumeSessionId!, 'continued')),
    })
    expect(service.getRun(root, started.runId).workers.map(worker => worker.status)).toEqual(['cancelled', 'failed'])
    for (const id of ['a', 'b']) {
      const next = await service.startRun(root, { description: '续接', identityIds: [`agent:${id}`], sessionId: `sid-agent:${id}`, prompt: 'next' })
      await waitFor(service, root, next.runId, 'completed')
    }
  })

  test('records an older version left with running workers are settled at startup, even when they cannot be rewritten', async () => {
    const old: AgentRunSnapshot = {
      ...completedHistory(1)[0]!, status: 'failed', error: 'Agent cancellation failed: process exit not confirmed',
    }
    old.workers = [{ ...old.workers[0]!, status: 'running', output: '', sessionId: 'sid-old' }]
    for (const full of [false, true]) {
      let writable = !full
      const { service, root, artifacts } = harness({
        loadArtifacts: () => [structuredClone(old)],
        startWorker: opts => resolvedHandle(result(opts.resumeSessionId!, 'continued')),
        beforeWrite: () => { if (!writable) throw diskFull() },
      })
      const loaded = service.getRun(root, old.runId)
      expect(loaded).toMatchObject({ status: 'failed', error: old.error })
      expect(loaded.workers[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('daemon restarted') })
      if (!full) expect(lastRecord(artifacts, old.runId).workers[0]!.status).toBe('failed')
      writable = true
      const next = await service.followUp(root, old.runId, { description: '续接', prompt: 'next' })
      await waitFor(service, root, next.runId, 'completed')
    }
  })
})

describe('project-owned Agent runs', () => {
  const request = { description: '项目独立任务', identityIds: ['agent:a'], prompt: 'work' }
  const context = () => ({ owner: { kind: 'project' as const, name: session.sessionName, chatId: session.chatId, workDir: session.workDir } })

  for (const provider of ['codex', 'claude', 'dsh'] as const) {
    test(`${provider}: independent runs and follow-ups preserve their own backend and effort`, async () => {
      const calls: Parameters<AgentServiceDeps['startWorker']>[0][] = []
      const h = harness({ identities: [{ ...identity('a'), provider }], startWorker: opts => {
        calls.push(opts)
        return resolvedHandle(result(opts.resumeSessionId ?? `${provider}-project-session`))
      } })
      const principal = h.service.projectPrincipal(context())
      const first = await h.service.startRun(principal, { ...request, effort: 'low' })
      const completed = await waitFor(h.service, principal, first.runId, 'completed')
      const next = await h.service.startRun(principal, { identityIds: [], description: '续跑', prompt: 'next', sessionId: completed.workers[0].sessionId })
      await waitFor(h.service, principal, next.runId, 'completed')
      expect(calls.map(call => call.identity.provider)).toEqual([provider, provider])
      expect(calls.map(call => call.effort)).toEqual(['low', 'low'])
      expect(calls.every(call => call.projectBound && call.codexAccountId === undefined)).toBe(true)
      expect(calls[1].resumeSessionId).toBe(`${provider}-project-session`)
    })
  }

  test('same-chat project work survives session cancellation and cannot be accessed through session credentials', async () => {
    const controls = [controlledHandle(), controlledHandle()]
    const calls: Parameters<AgentServiceDeps['startWorker']>[0][] = []
    const h = harness({ startWorker: opts => { calls.push(opts); return controls[calls.length - 1].handle } })
    const project = h.service.projectPrincipal(context())
    const sessionRun = await h.service.startRun(h.root, request)
    const projectRun = await h.service.startRun(project, request)
    await waitFor(h.service, project, projectRun.runId, 'running')
    await waitForCondition(() => calls.length === 2)
    // Silent project runs skip card creation, so start order is not an ordering guarantee.
    const projectCall = calls.findIndex(call => call.projectBound)
    const sessionCall = calls.findIndex(call => !call.projectBound)
    expect(sessionCall).toBeGreaterThanOrEqual(0)
    expect(calls[sessionCall].codexAccountId).toBe('default')
    expect(calls[projectCall].codexAccountId).toBeUndefined()
    expect(calls[projectCall].developerInstructions).toBeUndefined()
    expect(() => h.service.getRun(h.root, projectRun.runId)).toThrow('not found')
    expect(() => h.service.getRun(project, sessionRun.runId)).toThrow('not found')
    const worker = h.service.principalForCapability(calls[projectCall].hostEnv.LODESTAR_AGENT_CAPABILITY!)!
    expect(h.service.getRun(worker, projectRun.runId).runId).toBe(projectRun.runId)
    await h.service.cancelSessionRuns(session.sessionName, session.chatId, 'stop session')
    expect(h.service.getRun(h.root, sessionRun.runId).status).toBe('cancelled')
    expect(h.service.getRun(project, projectRun.runId).status).toBe('running')
    controls[projectCall].resolve(result('project-native', 'independent output'))
    expect((await waitFor(h.service, project, projectRun.runId, 'completed')).workers[0].output).toBe('independent output')
  })

  test('project continuation preserves ownership and directory across daemon reload, excluding legacy session history', async () => {
    const h = harness()
    const project = h.service.projectPrincipal(context())
    const started = await h.service.startRun(project, { ...request, workDir: 'packages/app', effort: 'low' })
    const completed = await waitFor(h.service, project, started.runId, 'completed')
    const cross = await h.service.followUp(h.root, completed.runId, { description: 'cross owner', prompt: 'next' })
    await waitFor(h.service, h.root, cross.runId, 'completed')
    expect(cross.owner?.kind).toBe('session')
    expect(cross.parentRunId).toBeUndefined()
    expect(cross.resumedFromRunId).toBe(completed.runId)
    const calls: any[] = []
    const loaded = harness({ loadArtifacts: () => [structuredClone(completed), ...completedHistory(1)], startWorker: opts => {
      calls.push(opts)
      return resolvedHandle(result(opts.resumeSessionId!, 'continued'))
    } })
    const principal = loaded.service.projectPrincipal(context())
    expect(() => loaded.service.getRun(principal, 'agent_history_0')).toThrow('not found')
    const next = await loaded.service.startRun(principal, { description: '续跑', identityIds: [], sessionId: completed.workers[0].sessionId, prompt: 'next' })
    await waitFor(loaded.service, principal, next.runId, 'completed')
    expect(calls[0]).toMatchObject({ workDir: join(session.workDir, 'packages', 'app'), effort: 'low', resumeSessionId: completed.workers[0].sessionId })
    expect(next.owner).toEqual(context().owner)
    const changed = loaded.service.projectPrincipal({ owner: { ...context().owner, workDir: join(testDir, 'other') } })
    expect(() => loaded.service.getRun(changed, next.runId)).toThrow('different Session or project')
  })

  test('request ids deduplicate concurrent submissions and survive reload; changed requests are rejected', async () => {
    let starts = 0
    const h = harness({ startWorker: () => { starts++; return resolvedHandle(result('idempotent')) } })
    const principal = h.service.projectPrincipal(context())
    const input = { ...request, requestId: 'job-123' }
    const [first, second] = await Promise.all([h.service.startRun(principal, input), h.service.startRun(principal, input)])
    expect(second.runId).toBe(first.runId)
    const completed = await waitFor(h.service, principal, first.runId, 'completed')
    expect(starts).toBe(1)
    await expect(h.service.startRun(principal, { ...input, prompt: 'different' })).rejects.toThrow('different input')
    const loaded = harness({ loadArtifacts: () => [structuredClone(completed)], startWorker: () => { throw new Error('must not restart') } })
    const replay = await loaded.service.startRun(loaded.service.projectPrincipal(context()), input)
    expect(replay).toMatchObject({ runId: first.runId, status: 'completed', requestId: 'job-123' })
    await expect(h.service.startRun(h.root, input)).rejects.toThrow('explicit project mode')
    const follow = { description: '继续', prompt: 'next', requestId: 'job-124' }
    const [a, b] = await Promise.all([h.service.followUp(principal, first.runId, follow), h.service.followUp(principal, first.runId, follow)])
    expect(a.runId).toBe(b.runId)
    await waitFor(h.service, principal, a.runId, 'completed')
    expect(starts).toBe(2)
  })

  test('a carded run whose card failed before the Agent started does not hold its request id; the retry runs', async () => {
    let cards = 0
    let starts = 0
    const h = harness({
      sendCard: async () => { if (++cards === 1) throw new Error('card rejected'); return 'message-retry' },
      startWorker: () => { starts++; return resolvedHandle(result('after-retry', 'retried output')) },
    })
    const principal = h.service.projectPrincipal(context())
    const input = { ...request, display: 'card' as const, requestId: 'job-card' }
    expect(String(await h.service.startRun(principal, input).then(() => null, error => error))).toContain('card rejected')
    expect(starts).toBe(0)
    const retried = await h.service.startRun(principal, input)
    expect(retried.requestId).toBe('job-card')
    expect((await waitFor(h.service, principal, retried.runId, 'completed')).workers[0]!.output).toBe('retried output')
    // From here on the request id belongs to the run that started.
    expect((await h.service.startRun(principal, input)).runId).toBe(retried.runId)
    expect(starts).toBe(1)
    const failed = (h.artifacts as AgentRunSnapshot[]).filter(run => run.runId !== retried.runId)
    expect(failed.length).toBeGreaterThan(0)
    expect(failed.every(run => run.status === 'failed' && run.requestId === undefined)).toBe(true)
  })

  test('project calls reject input requests without entering needs_input or accepting answers', async () => {
    const input: AgentInputRequest = { requestId: 'question-1', toolUseId: 'tool-1', questions: [{ id: 'q', header: '选择', question: '哪一个？', options: [] }] }
    const control = controlledHandle()
    const h = harness({ startWorker: opts => {
      expect(opts.projectBound).toBe(true)
      queueMicrotask(() => {
        try {
          opts.callbacks!.onNeedsInput!(input)
          control.resolve(result('unexpected-input-accepted'))
        } catch (error) { control.reject(error as Error) }
      })
      return control.handle
    } })
    const principal = h.service.projectPrincipal(context())
    const run = await h.service.startRun(principal, request)
    const failed = await waitFor(h.service, principal, run.runId, 'failed')
    expect(failed.workers[0]!.error).toContain('non-interactive')
    expect(failed.workers[0]!.pendingInput).toBeUndefined()
    expect(h.artifacts.some((record: any) => record.status === 'needs_input'
      || record.workers.some((worker: any) => worker.status === 'needs_input' || worker.pendingInput))).toBe(false)
    await expect(h.service.answer(principal, run.runId, { requestId: input.requestId, answers: { q: 'first' } })).rejects.toThrow('non-interactive')
  })

  test('project calls render no card by default, opt in with display=card, and keep session delegation carded', async () => {
    let cards = 0
    const notices: string[] = []
    const calls: Parameters<AgentServiceDeps['startWorker']>[0][] = []
    const h = harness({
      sendCard: async () => `card-${++cards}`,
      sendTextRaw: async (_chatId, text) => { notices.push(text); return true },
      startWorker: opts => { calls.push(opts); return resolvedHandle(result(opts.resumeSessionId ?? 'native-sid', 'agent output')) },
    })
    const project = h.service.projectPrincipal(context())
    const silent = await h.service.startRun(project, request)
    expect(silent).toMatchObject({ display: 'silent' })
    expect(silent.cardMessageId).toBeUndefined()
    expect(h.service.getRun(project, silent.runId).cardMessageId).toBeUndefined()
    const silentDone = await waitFor(h.service, project, silent.runId, 'completed')
    expect(silentDone.workers[0]!.output).toBe('agent output')
    expect(cards).toBe(0)
    expect(notices).toEqual([])

    const carded = await h.service.startRun(project, { ...request, display: 'card' })
    await waitFor(h.service, project, carded.runId, 'completed')
    expect(carded).not.toHaveProperty('display')
    expect(h.service.getRun(project, carded.runId).cardMessageId).toBe('card-1')
    expect(cards).toBe(1)

    const delegated = await h.service.startRun(h.root, request)
    await waitFor(h.service, h.root, delegated.runId, 'completed')
    expect(delegated).not.toHaveProperty('display')
    expect(h.service.getRun(h.root, delegated.runId).cardMessageId).toBe('card-2')
    expect(cards).toBe(2)

    await expect(h.service.startRun(h.root, { ...request, display: 'silent' }))
      .rejects.toThrow('silent agent display is only supported for project calls')
    expect(calls).toHaveLength(3)

    const silentFollowUp = await h.service.followUp(project, silent.runId, { description: '续跑静默', prompt: 'next' })
    expect(silentFollowUp).toMatchObject({ display: 'silent', resumedFromRunId: silent.runId })
    await waitFor(h.service, project, silentFollowUp.runId, 'completed')
    const cardedFollowUp = await h.service.followUp(project, carded.runId, { description: '续跑带卡', prompt: 'next' })
    expect(cardedFollowUp.display).toBeUndefined()
    await waitFor(h.service, project, cardedFollowUp.runId, 'completed')
    expect(cards).toBe(3)
  })

  test('a cross-owner continuation takes the caller owner default display instead of the chain display', async () => {
    let cards = 0
    const h = harness({
      loadArtifacts: () => completedHistory(1), // session-owned, carded
      sendCard: async () => `card-${++cards}`,
      startWorker: opts => resolvedHandle(result(opts.resumeSessionId ?? 'native-sid', 'agent output')),
    })
    const project = h.service.projectPrincipal(context())
    // Project caller continuing a session-owned run: project default is silent.
    const resumed = await h.service.startRun(project, { description: '项目续跑会话任务', identityIds: [], sessionId: 'sid-history-0', prompt: 'next' })
    expect(resumed).toMatchObject({ display: 'silent', resumedFromRunId: 'agent_history_0' })
    await waitFor(h.service, project, resumed.runId, 'completed')
    expect(h.service.getRun(project, resumed.runId).cardMessageId).toBeUndefined()
    expect(cards).toBe(0)
    const followed = await h.service.followUp(project, 'agent_history_0', { description: '项目续跑会话任务 2', prompt: 'next' })
    expect(followed.display).toBe('silent')
    await waitFor(h.service, project, followed.runId, 'completed')
    expect(cards).toBe(0)
    // An explicit card request is still honored.
    const carded = await h.service.followUp(project, 'agent_history_0', { description: '显式建卡', prompt: 'next', display: 'card' })
    await waitFor(h.service, project, carded.runId, 'completed')
    expect(carded.display).toBeUndefined()
    expect(cards).toBe(1)
    // Session delegation continuing the silent project run still gets its own card.
    const back = await h.service.followUp(h.root, resumed.runId, { description: '会话续跑项目任务', prompt: 'next' })
    await waitFor(h.service, h.root, back.runId, 'completed')
    expect(back.display).toBeUndefined()
    expect(cards).toBe(2)
  })

  test('silent runs keep worker failures in the run record without posting to the chat', async () => {
    const notices: string[] = []
    const h = harness({
      sendTextRaw: async (_chatId, text) => { notices.push(text); return true },
      startWorker: opts => ({
        done: Promise.reject(new AgentWorkerFailure(new Error(`${opts.identity.displayName} failed`), '', null)),
        pendingInput: () => null, answer: () => {}, cancel: async () => {},
      }),
    })
    const principal = h.service.projectPrincipal(context())
    const run = await h.service.startRun(principal, request)
    const failed = await waitFor(h.service, principal, run.runId, 'failed')
    expect(failed.error).toBe('一个或多个 Agent 失败')
    expect(failed.workers[0]!.status).toBe('failed')
    expect(failed.workers[0]!.error).toBeTruthy()
    expect(notices).toEqual([])
  })

  test('project card cancellation validates the stored chat, message and project ownership', async () => {
    const control = controlledHandle()
    const h = harness({ startWorker: () => control.handle })
    const principal = h.service.projectPrincipal(context())
    const run = await h.service.startRun(principal, { ...request, display: 'card' })
    await waitFor(h.service, principal, run.runId, 'running')
    expect(run.cardMessageId).toBe('message-1')
    await expect(h.service.cancelProjectRunFromCard(run.runId, 'other', run.cardMessageId!, 'user')).rejects.toThrow('当前对话 ID（chat_id）')
    await expect(h.service.cancelProjectRunFromCard(run.runId, run.chatId, 'forged', 'user')).rejects.toThrow('当前对话 ID（chat_id）')
    await expect(h.service.cancelProjectRunFromCard(run.runId, run.chatId, run.cardMessageId!, '')).rejects.toThrow('当前对话 ID（chat_id）')
    expect(await h.service.cancelProjectRunFromCard(run.runId, run.chatId, run.cardMessageId!, 'user')).toBe(true)
    expect(h.service.getRun(principal, run.runId).status).toBe('cancelled')
  })

  test('a session stop during project card creation does not cancel the project run', async () => {
    let open!: () => void
    const gate = new Promise<void>(resolve => { open = resolve })
    const h = harness({ sendCard: async () => { await gate; return 'project-card' } })
    const principal = h.service.projectPrincipal(context())
    const started = h.service.startRun(principal, { ...request, display: 'card' })
    await h.service.cancelSessionRuns(session.sessionName, session.chatId, 'stop')
    open()
    const run = await started
    await waitFor(h.service, principal, run.runId, 'completed')
  })

  for (const provider of ['codex', 'claude', 'dsh'] as const) {
    for (const legacyMode of ['chat', 'drive'] as const) {
      test(`${provider}/${legacyMode}: new runs and legacy continuations return file markers as data without delivering`, async () => {
        const output = '任务结果\n[[send: /tmp/agent-result.glb]]\n[[send: /tmp/agent-result.json]]'
        const history = completedHistory(1)[0]!
        history.owner = context().owner
        history.deliveryMode = legacyMode
        history.requesterOpenId = 'legacy-requester'
        history.workers[0]!.provider = provider
        history.workers[0]!.output = output
        const calls: Parameters<AgentServiceDeps['startWorker']>[0][] = []
        const before = sentLocalFiles.length
        const h = harness({ identities: [{ ...identity('a'), provider }], loadArtifacts: () => [history], startWorker: opts => {
          calls.push(opts)
          return resolvedHandle(result(opts.resumeSessionId ?? `${provider}-fresh`, output))
        } })
        const principal = h.service.projectPrincipal(context())
        expect(h.service.getRun(principal, history.runId).workers[0]!.output).toBe(output)
        const fresh = await h.service.startRun(principal, { ...request, requesterOpenId: 'requester' })
        const completed = await waitFor(h.service, principal, fresh.runId, 'completed')
        const resumed = await h.service.startRun(principal, { ...request, identityIds: [], sessionId: 'sid-history-0' })
        const resumedResult = await waitFor(h.service, principal, resumed.runId, 'completed')
        const followUp = await h.service.followUp(principal, history.runId, { description: '续跑旧项目任务', prompt: 'next' })
        const followUpResult = await waitFor(h.service, principal, followUp.runId, 'completed')
        for (const run of [completed, resumedResult, followUpResult]) {
          expect(run.workers[0]!.output).toBe(output)
          expect(run.workers[0]!.error).toBeUndefined()
          expect(run.deliveryMode).toBeUndefined()
        }
        expect(calls).toHaveLength(3)
        expect(calls.every(call => call.projectBound && call.developerInstructions === undefined)).toBe(true)
        expect(sentLocalFiles.length).toBe(before)
      })
    }
  }

  test('concurrent project cancellation waits for the worker to exit', async () => {
    const control = controlledHandle()
    let started = false
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const cancel = control.handle.cancel
    control.handle.cancel = async reason => { await gate; await cancel(reason) }
    const h = harness({ startWorker: () => { started = true; return control.handle } })
    const principal = h.service.projectPrincipal(context())
    const run = await h.service.startRun(principal, request)
    await waitForCondition(() => started)
    const first = h.service.cancelRun(principal, run.runId)
    await new Promise(resolve => setTimeout(resolve, 2))
    let secondReturned = false
    const second = h.service.cancelRun(principal, run.runId).then(value => { secondReturned = true; return value })
    await new Promise(resolve => setTimeout(resolve, 2))
    expect(secondReturned).toBe(false)
    release()
    await Promise.all([first, second])
    expect(h.service.getRun(principal, run.runId).status).toBe('cancelled')
  })

  test('daemon shutdown cancels project work and waits for the worker to exit', async () => {
    const control = controlledHandle()
    let started = false
    let stopped = false
    const cancel = control.handle.cancel
    control.handle.cancel = async reason => { await cancel(reason); stopped = true }
    const h = harness({ startWorker: () => { started = true; return control.handle } })
    const principal = h.service.projectPrincipal(context())
    const run = await h.service.startRun(principal, request)
    await waitForCondition(() => started)
    await h.service.shutdown('daemon stop')
    expect(stopped).toBe(true)
    expect(h.service.getRun(principal, run.runId).status).toBe('cancelled')
  })
})

describe('native session-id recovery', () => {
  for (const provider of ['codex', 'claude', 'dsh'] as const) {
    for (const mode of ['session', 'project'] as const) {
      test(`${provider}/${mode}: restores a registered project session with the same native id across binding modes`, async () => {
        const calls: Parameters<AgentServiceDeps['startWorker']>[0][] = []
        const selected = { ...identity('a'), provider }
        const history = completedHistory(1)[0]
        history.workers[0].provider = provider
        history.owner = { kind: mode === 'session' ? 'project' : 'session', name: session.sessionName, chatId: session.chatId, workDir: session.workDir }
        history.sessionWorkDir = session.workDir
        const h = harness({ identities: [selected], loadArtifacts: () => [history], startWorker: opts => {
          calls.push(opts)
          return resolvedHandle(result(opts.resumeSessionId!, 'native history restored'))
        } })
        const principal = mode === 'session' ? h.root : h.service.projectPrincipal({
          owner: { kind: 'project', name: 'project', chatId: session.chatId, workDir: session.workDir },
        })
        const run = await h.service.startRun(principal, {
          description: '原生 ID 恢复', identityIds: [selected.id], sessionId: 'sid-history-0', prompt: 'next',
          workDir: 'packages/app', effort: 'low',
        })
        const completed = await waitFor(h.service, principal, run.runId, 'completed')
        expect(calls).toHaveLength(1)
        expect(calls[0]).toMatchObject({ resumeSessionId: 'sid-history-0', workDir: join(session.workDir, 'packages', 'app'),
          effort: 'low', identity: { provider }, projectBound: mode === 'project' })
        expect(completed.workers[0].sessionId).toBe('sid-history-0')
        expect(completed.parentRunId).toBeUndefined()
        expect(completed.owner?.kind).toBe(mode)
      })
    }
  }

  test('unknown project ownership is rejected even with an identity; known native failures never create a fresh session', async () => {
    const calls: Array<string | undefined> = []
    const h = harness({ loadArtifacts: () => completedHistory(1), startWorker: opts => {
      calls.push(opts.resumeSessionId)
      return { ...resolvedHandle(result('unused')), done: Promise.reject(new AgentWorkerFailure(new Error('native session missing'), '', null)) }
    } })
    for (const identityIds of [[], ['agent:a']]) {
      await expect(h.service.startRun(h.root, { description: '归属未知', identityIds, sessionId: 'unrecorded', prompt: 'next' }))
        .rejects.toThrow('ownership is unknown')
    }
    expect(calls).toHaveLength(0)
    const started = await h.service.startRun(h.root, { description: '交给后端恢复', identityIds: ['agent:a'], sessionId: 'sid-history-0', prompt: 'next' })
    const failed = await waitFor(h.service, h.root, started.runId, 'failed')
    expect(failed.workers[0].error).toBe('native session missing')
    expect(calls).toEqual(['sid-history-0'])
  })

  test('changing binding within the project does not join cancellation trees or inherit requester attribution', async () => {
    const history = completedHistory(1)[0]
    history.owner = { kind: 'project', name: history.sessionName, chatId: history.chatId, workDir: history.workDir }
    history.sessionWorkDir = history.workDir
    history.requesterOpenId = 'original-requester'
    const control = controlledHandle()
    let startedWorker = false
    const h = harness({ loadArtifacts: () => [history], startWorker: () => { startedWorker = true; return control.handle } })
    const old = h.service.projectPrincipal({ owner: history.owner })
    const target = h.service.rootPrincipal(session)
    const started = await h.service.startRun(target, { description: '同项目恢复', identityIds: [], sessionId: 'sid-history-0', prompt: 'next' })
    await waitForCondition(() => startedWorker)
    expect(started).toMatchObject({ resumedFromRunId: history.runId, workDir: history.workDir, owner: { kind: 'session', name: session.sessionName, chatId: session.chatId } })
    expect(started.parentRunId).toBeUndefined()
    expect(started.requesterOpenId).toBeUndefined()
    expect(await h.service.cancelRun(old, history.runId)).toBe(false)
    expect(h.service.getRun(target, started.runId).status).toBe('running')
    expect(() => h.service.getRun(old, started.runId)).toThrow('not found')
    await h.service.cancelRun(target, started.runId)
    expect(h.service.getRun(target, started.runId).status).toBe('cancelled')
  })

  test('project resume history retains its native id and latest model across binding changes and reload', async () => {
    const a = identity('a')
    const b = { ...identity('b'), defaultEffort: 'max' as const }
    const history = completedHistory(1)[0]
    history.workers[0].effort = 'low'
    const h = harness({ identities: [a, b], loadArtifacts: () => [history], startWorker: opts => resolvedHandle(result(opts.resumeSessionId!)) })
    const target = h.service.projectPrincipal({ owner: { kind: 'project', name: 'project', chatId: session.chatId, workDir: session.workDir } })
    const changed = await h.service.startRun(target, { description: '新模型恢复', identityIds: [b.id], sessionId: 'sid-history-0', prompt: 'next', workDir: '.' })
    const completed = await waitFor(h.service, target, changed.runId, 'completed')
    expect(completed.workers[0]).toMatchObject({ identityId: b.id, effort: 'max' })
    const records = [completed, history].map(run => ({ ...run, createdAt: '2026-10-01T00:00:00Z' }))
    const reloaded = harness({ identities: [a, b], loadArtifacts: () => records, startWorker: opts => resolvedHandle(result(opts.resumeSessionId!)) })
    const next = await reloaded.service.startRun(reloaded.root, { description: '沿用最后配置', identityIds: [], sessionId: 'sid-history-0', prompt: 'continue' })
    await waitFor(reloaded.service, reloaded.root, next.runId, 'completed')
    expect(next).toMatchObject({ resumedFromRunId: changed.runId, workDir: session.workDir })
    expect(next.parentRunId).toBeUndefined()
    expect(next.workers[0]).toMatchObject({ identityId: b.id, effort: 'max', sessionId: 'sid-history-0' })
  })

  test('a completed worker can resume while other workers in its original run remain active', async () => {
    const waiting = controlledHandle()
    let calls = 0
    const h = harness({ identities: [identity('a'), identity('b')], startWorker: opts => {
      calls++
      return opts.identity.id === 'agent:b' ? waiting.handle : resolvedHandle(result('native-a'))
    } })
    const first = await h.service.startRun(h.root, { description: '两个 Agent', identityIds: ['agent:a', 'agent:b'], prompt: 'work' })
    await waitForCondition(() => calls === 2 && h.service.getRun(h.root, first.runId).workers[0].status === 'completed')
    expect(h.service.getRun(h.root, first.runId).status).toBe('running')
    const next = await h.service.followUp(h.root, first.runId, { description: '只续跑已完成项', identityId: 'agent:a', prompt: 'next' })
    await waitFor(h.service, h.root, next.runId, 'completed')
    expect(calls).toBe(3)
    await h.service.cancelRun(h.root, first.runId)
  })

  test('project-owned native ids reserve execution before opening a card across binding modes', async () => {
    let open!: () => void
    let entered!: () => void
    const gate = new Promise<void>(resolve => { open = resolve })
    const opening = new Promise<void>(resolve => { entered = resolve })
    const h = harness({ loadArtifacts: () => completedHistory(1), sendCard: async () => { entered(); await gate; return 'new-card' }, startWorker: opts => resolvedHandle(result(opts.resumeSessionId!)) })
    const request = { description: '外部会话', identityIds: ['agent:a'], sessionId: 'sid-history-0', prompt: 'next' }
    const first = h.service.startRun(h.root, request)
    await opening
    const other = h.service.projectPrincipal({ owner: { kind: 'project', name: 'project', chatId: session.chatId, workDir: session.workDir } })
    await expect(h.service.startRun(other, request)).rejects.toThrow('already running or starting')
    open()
    const started = await first
    await waitFor(h.service, h.root, started.runId, 'completed')
  })
})

describe('project-owned session identity boundaries', () => {
  test('explicit identity and workdir cannot import a session from another project or conversation ID', async () => {
    let starts = 0
    let cards = 0
    const h = harness({ loadArtifacts: () => completedHistory(1), identities: [identity('a'), identity('codex')],
      startWorker: opts => { starts++; return resolvedHandle(result(opts.resumeSessionId!)) },
      sendCard: async () => { cards++; return 'unexpected' },
    })
    for (const owner of [
      { kind: 'project' as const, name: 'other', chatId: session.chatId, workDir: join(testDir, 'other') },
      { kind: 'project' as const, name: session.sessionName, chatId: 'other-chat', workDir: session.workDir },
    ]) {
      const principal = h.service.projectPrincipal({ owner })
      for (const identityIds of [[], ['agent:a'], ['agent:codex']]) {
        await expect(h.service.startRun(principal, { identityIds, sessionId: 'sid-history-0', description: '禁止越界', prompt: 'next', workDir: session.workDir }))
          .rejects.toThrow('different project or conversation ID (chat_id)')
      }
      await expect(h.service.followUp(principal, 'agent_history_0', { description: '禁止越界续跑', prompt: 'next', identityId: 'agent:a' }))
        .rejects.toThrow('different project or conversation ID (chat_id)')
    }
    expect(starts).toBe(0)
    expect(cards).toBe(0)
  })

  test('a native session id cannot select another backend or ambiguous ownership records', async () => {
    const history = completedHistory(1)[0]
    const h = harness({ identities: [identity('a'), identity('codex')], loadArtifacts: () => [history] })
    await expect(h.service.startRun(h.root, { identityIds: ['agent:codex'], sessionId: 'sid-history-0', description: '禁止换后端', prompt: 'next' }))
      .rejects.toThrow('different Agent backend')
    const conflicting = structuredClone(history)
    conflicting.runId = 'agent_conflicting'
    conflicting.workers[0].provider = 'codex'
    const duplicate = harness({ loadArtifacts: () => [history, conflicting] })
    await expect(duplicate.service.startRun(duplicate.root, { identityIds: ['agent:a'], sessionId: 'sid-history-0', description: '冲突记录', prompt: 'next' }))
      .rejects.toThrow('conflicting backend records')
    conflicting.workers[0].provider = 'claude'
    conflicting.chatId = 'other-chat'
    const ambiguous = harness({ loadArtifacts: () => [history, conflicting] })
    await expect(ambiguous.service.startRun(ambiguous.root, { identityIds: ['agent:a'], sessionId: 'sid-history-0', description: '归属冲突', prompt: 'next' }))
      .rejects.toThrow('different project or conversation ID (chat_id)')
  })

  test('project aliases share session ids but resume directories cannot escape the project', async () => {
    const alias = join(testDir, 'resume-project-alias')
    symlinkSync(session.workDir, alias, 'dir')
    const escape = join(session.workDir, 'resume-project-escape')
    symlinkSync(join(testDir, 'other'), escape, 'dir')
    const h = harness({ loadArtifacts: () => completedHistory(1), startWorker: opts => resolvedHandle(result(opts.resumeSessionId!)) })
    const principal = h.service.projectPrincipal({ owner: { kind: 'project', name: 'project-alias', chatId: session.chatId, workDir: alias } })
    const restored = await h.service.startRun(principal, { identityIds: [], sessionId: 'sid-history-0', description: '同项目别名恢复', prompt: 'next' })
    const complete = await waitFor(h.service, principal, restored.runId, 'completed')
    expect(complete.workers[0].sessionId).toBe('sid-history-0')
    expect(complete.runId).not.toBe('agent_history_0')
    expect(complete.owner).toMatchObject({ kind: 'project', chatId: session.chatId, workDir: alias })
    for (const workDir of ['../other', escape, join(testDir, 'other')]) {
      await expect(h.service.startRun(principal, { identityIds: [], sessionId: 'sid-history-0', description: '拒绝越界目录', prompt: 'next', workDir }))
        .rejects.toThrow('main Agent working directory')
    }
  })
})


test('project runs never persist or return the caller open_id', async () => {
  const h = harness()
  const principal = h.service.projectPrincipal({ owner: {
    kind: 'project', name: session.sessionName, chatId: session.chatId, workDir: session.workDir,
  } })
  const run = await h.service.startRun(principal, {
    identityIds: ['agent:a'], description: '任务说明', prompt: 'work', requesterOpenId: 'ou_secret_requester',
  })
  await waitFor(h.service, principal, run.runId, 'completed')
  const persisted = h.artifacts.filter((value: any) => value.runId === run.runId).at(-1) as any
  expect(persisted).toBeDefined()
  expect(persisted.requesterOpenId).toBeUndefined()
  expect(JSON.stringify(persisted)).not.toContain('ou_secret_requester')
})
