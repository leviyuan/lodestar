import { homedir, tmpdir } from 'node:os'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync, symlinkSync, realpathSync } from 'node:fs'
import { delimiter, join, win32 } from 'node:path'
import { beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as logModule from './log'
import { readClaudeChildSettings, readClaudeNotificationBatch } from './claude-transcript'

const {
  buildClaudeSpawnPath,
  CLAUDE_PERMISSION_MODE,
  ClaudeAgentProcess,
  claudeTranscriptPath,
  claudeTranscriptDir,
  readLastCallUsageFromTranscript,
  readProjectMcpServers,
  resetClaudeContextWindowCache,
  resolveClaudeExecutableConfig,
  settingSourcesFromProfile,
  toolsFromProfile,
  claudeManagedSkillOptions,
} = await import('./claude-agent-process')
const {
  resolveClaudeSdkModel,
} = await import('./claude-models')
const { config } = await import('./config')
const agentUpdates = await import('./agent-updates')
const { acquireClaudeSessionLease } = await import('./claude-session-lease')

// context window 是 daemon 全局缓存(按路由 key 跨 session 共享),
// 每个用例前重置,避免互相污染。
beforeEach(() => resetClaudeContextWindowCache())

describe('Claude native initialization and shared writer ownership', () => {
  function sdkFixture(closeMode: 'exit' | 'stay' = 'exit') {
    const captures: any[] = []
    const queries: any[] = []
    const spy = spyOn(agentUpdates, 'loadClaudeSdk').mockResolvedValue({
      query({ options }: any) {
        captures.push(options)
        let finish!: () => void
        const ended = new Promise<void>(resolve => { finish = resolve })
        const q = {
          accountInfo: async () => ({ subscriptionType: 'max', email: 'synthetic@example.invalid' }),
          supportedModels: async () => [],
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({ rate_limits_available: false, rate_limits: null }),
          close() { if (closeMode === 'exit') finish() },
          finish,
          async *[Symbol.asyncIterator]() { await ended },
        }
        queries.push(q)
        return q
      },
    } as any)
    return { spy, captures, queries }
  }
  function directories() {
    const root = mkdtempSync(join(tmpdir(), 'claude-process-lease-'))
    mkdirSync(join(root, 'shared'))
    for (const name of ['A', 'B']) {
      mkdirSync(join(root, name))
      symlinkSync(join(root, 'shared'), join(root, name, 'projects'), 'junction')
    }
    return { root, a: join(root, 'A'), b: join(root, 'B'), history: join(root, 'shared'), cleanup: () => rmSync(root, { recursive: true, force: true }) }
  }

  test('pins fresh native IDs before query and refuses another account until confirmed exit', async () => {
    const sdk = sdkFixture(), d = directories()
    const first = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.a }) })
    let second: InstanceType<typeof ClaudeAgentProcess> | undefined
    try {
      await first.initializationPromise()
      const id = sdk.captures[0].sessionId
      expect(id).toMatch(/^[0-9a-f-]{36}$/)
      second = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', resumeSessionId: id, transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.b }) })
      await expect(second.initializationPromise()).rejects.toThrow('会话正在使用')
      expect(sdk.captures).toHaveLength(1)
      await first.kill()
      const again = acquireClaudeSessionLease({ historyRoot: join(d.b, 'projects'), sessionId: id })
      again.release()
    } finally { await first.kill(); await second?.kill(); sdk.spy.mockRestore(); d.cleanup() }
  })

  test('scrubs host identity and internal paths from the SDK environment', async () => {
    const sdk = sdkFixture(), d = directories()
    const proc = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', controlOnly: true, hostEnv: {
      LODESTAR_RESTART_CONTINUE_CHAT_ID: 'oc_secret',
      LODESTAR_DATA_DIR: '/tmp/secret-data',
      LODESTAR_CONFIG: '/tmp/secret-config.toml',
      FEISHU_APP_SECRET: 'secret',
    }, transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.a }) })
    try {
      await proc.initializationPromise()
      const env = sdk.captures[0].env
      expect(env.LODESTAR_AGENT_SESSION).toBeUndefined()
      expect(env.LODESTAR_RESTART_CONTINUE_CHAT_ID).toBeUndefined()
      expect(env.LODESTAR_DATA_DIR).toBeUndefined()
      expect(env.LODESTAR_CONFIG).toBeUndefined()
      expect(env.FEISHU_APP_SECRET).toBeUndefined()
    } finally { await proc.kill(); sdk.spy.mockRestore(); d.cleanup() }
  })

  test('control-only account/models/usage queries do not lock or accept model input', async () => {
    const sdk = sdkFixture(), d = directories()
    const writer = acquireClaudeSessionLease({ historyRoot: d.history, sessionId: 'owned-session' })
    const control = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', controlOnly: true, resumeSessionId: 'owned-session', transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.b }) })
    try {
      await expect(control.readAccountInfo()).resolves.toMatchObject({ subscriptionType: 'max' })
      await expect(control.listModels()).resolves.toEqual([])
      await expect(control.readSubscriptionUsage()).resolves.toMatchObject({ rate_limits_available: false })
      expect(sdk.captures[0].sessionId).toBeUndefined()
      expect(sdk.captures[0].hooks).toBeUndefined()
      const errors: Error[] = []
      control.on('error', error => errors.push(error))
      control.sendUserText('must not reach native input')
      expect(errors.at(-1)?.message).toContain('控制查询')
      expect((control as any).input.items).toHaveLength(0)
      await expect(control.compactThread()).rejects.toThrow('控制查询')
    } finally { await control.kill(); writer.release(); sdk.spy.mockRestore(); d.cleanup() }
  })

  test('only tracked children report applied effort while running and their own reply on stop', async () => {
    const sdk = sdkFixture(), d = directories()
    const proc = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', model: 'claude-opus-5-5',
      transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.a }) }) as any
    const updates: unknown[] = []
    proc.on('bg_task_updated', (event: unknown) => updates.push(event))
    try {
      await proc.initializationPromise()
      const { hooks } = sdk.captures[0]
      expect(sdk.captures[0].forwardSubagentText).toBe(true)
      const beforeTool = hooks.PreToolUse[0].hooks[0]
      const observe = hooks.SubagentStop[0].hooks[0]
      const start = (id: string, extra = {}) => proc.handleMessage({
        type: 'system', subtype: 'task_started', task_id: id, task_type: 'local_agent', description: '检查', ...extra,
      })
      start('child')
      start('ambient', { ambient: true })
      start('command', { task_type: 'local_bash' })
      const stop = { hook_event_name: 'SubagentStop', agent_id: 'child', effort: { level: 'low' } }
      for (const event of [
        { ...stop, hook_event_name: 'Stop' }, { ...stop, agent_id: 'missing' }, { ...stop, agent_id: 'ambient' },
        { ...stop, agent_id: 'command' }, { ...stop, effort: undefined }, { ...stop, effort: { level: 'default' } },
        { ...stop, effort: { level: 'invalid' } },
      ]) expect(await observe(event)).toEqual({})
      expect(updates).toEqual([])
      const child = { ...stop, model: 'claude-haiku-5-5' }
      const tool = { ...child, hook_event_name: 'PreToolUse' }
      expect(await beforeTool({ ...tool, agent_id: undefined })).toEqual({})
      expect(await beforeTool({ ...tool, agent_id: 'ambient' })).toEqual({})
      expect(updates).toEqual([])
      expect(await beforeTool(tool)).toEqual({})
      expect(await beforeTool(tool)).toEqual({})
      expect(updates).toEqual([{ task_id: 'child', patch: { model: 'claude-haiku-5-5', effort: 'low' } }])
      expect(await observe(child)).toEqual({})
      expect(updates).toHaveLength(1)
      await observe({ ...child, effort: { level: 'medium' }, last_assistant_message: '子代理的完整汇报' })
      expect(updates.at(-1)).toEqual({ task_id: 'child', patch: { effort: 'medium', reply: '子代理的完整汇报' } })
      expect(proc.lastEffort).toBe('max')
      expect(proc.lastModel).toBe('claude:claude-opus-5-5')
      start('child', { run_id: 'next' })
      proc.handleMessage({ type: 'assistant', agent_id: 'child', parent_tool_use_id: 'tool',
        message: { model: 'claude-haiku-5-5', content: [] } })
      await observe(child)
      expect(updates.at(-1)).toEqual({ task_id: 'child', patch: { effort: 'low' } })
    } finally { await proc.kill(); sdk.spy.mockRestore(); d.cleanup() }
  })

  test('a tool-free Claude child reports its own request before replying, even if the parent requested max', async () => {
    const sdk = sdkFixture(), d = directories()
    const proc = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', model: 'claude-opus-5-5',
      transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.a, CLAUDE_CODE_PROJECT_DIR_NAME: 'effort-test' }) }) as any
    const updates: any[] = []
    proc.on('bg_task_updated', (event: unknown) => updates.push(event))
    try {
      await proc.initializationPromise()
      const sessionId = sdk.captures[0].sessionId
      const dir = join(d.history, 'effort-test', sessionId, 'subagents')
      mkdirSync(dir, { recursive: true })
      const path = join(dir, 'agent-child.jsonl')
      const start = (run_id: string, when: number) => proc.handleMessage({
        type: 'system', subtype: 'task_started', task_id: 'child', tool_use_id: 'spawn-' + run_id, run_id,
        session_id: sessionId, written_at: new Date(when).toISOString(), task_type: 'local_agent', description: '检查',
      })
      const record = (when: number, effort: string) => JSON.stringify({ type: 'api-request', sessionId,
        agentId: 'child', querySource: 'agent:builtin:general-purpose', timestamp: new Date(when).toISOString(),
        params: { model: 'claude-sonnet-5-6', output_config: { effort } } }) + '\n'
      const waitForLevel = async (level: string) => {
        const until = Date.now() + 2000
        while (updates.at(-1)?.patch.effort !== level && Date.now() < until) await Bun.sleep(10)
        expect(updates.at(-1)).toEqual({ task_id: 'child', patch: { effort: level, model: 'claude-sonnet-5-6' } })
      }
      start('r1', 1000)
      // The file may not exist on the first attempt. Ignore the old run
      // while the CLI is still appending this one's request.
      await Bun.sleep(65)
      writeFileSync(path, record(1001, 'medium'))
      await waitForLevel('medium')
      start('r2', 2000)
      await Bun.sleep(65)
      expect(updates).toHaveLength(1)
      writeFileSync(path, record(1001, 'medium') + record(2002, 'low'))
      await waitForLevel('low')
      expect(updates).toHaveLength(2)
      expect(proc.lastEffort).toBe('max')
      expect(proc.lastModel).toBe('claude:claude-opus-5-5')
      start('r3', 3000)
      writeFileSync(path, record(3002, 'xhigh'))
      await sdk.captures[0].hooks.PreToolUse[0].hooks[0]({
        hook_event_name: 'PreToolUse', agent_id: 'child', model: 'claude-sonnet-5-6', effort: { level: 'high' },
      })
      await Bun.sleep(80)
      expect(updates.map(e => e.patch.effort)).toEqual(['medium', 'low', 'high'])
    } finally { await proc.kill(); sdk.spy.mockRestore(); d.cleanup() }
  })

  test('a valid Agent receipt reads the child request written between launch and receipt without a task_started', async () => {
    const sdk = sdkFixture(), d = directories()
    const proc = new ClaudeAgentProcess({ workDir: d.root, effort: 'max',
      transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.a, CLAUDE_CODE_PROJECT_DIR_NAME: 'receipt-test' }) }) as any
    const updates: any[] = []
    proc.on('bg_task_updated', (e: unknown) => updates.push(e))
    try {
      await proc.initializationPromise()
      const { sessionId } = sdk.captures[0]
      const dir = join(d.history, 'receipt-test', sessionId, 'subagents')
      mkdirSync(dir, { recursive: true })
      const invoke = (id: string, name: string, agentId: string) => {
        proc.handleMessage({ type: 'assistant', session_id: sessionId, written_at: new Date(1000).toISOString(),
          message: { content: [{ type: 'tool_use', id, name, input: {} }] } })
        proc.handleMessage({ type: 'user', session_id: sessionId,
          message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
          tool_use_result: { status: 'async_launched', agentId } })
      }
      invoke('other', 'Bash', 'not-agent')
      expect(proc.pendingChildSettings('not-agent')).toBeUndefined()
      writeFileSync(join(dir, 'agent-child.jsonl'), JSON.stringify({
        sessionId, agentId: 'child', type: 'api-request', timestamp: new Date(1001).toISOString(),
        params: { model: 'sonnet', output_config: { effort: 'medium' } },
      }))
      invoke('launch', 'Agent', 'child')
      const pending = proc.pendingChildSettings('child', 'launch')
      expect(pending).toBeDefined()
      await pending
      expect(updates).toEqual([{ task_id: 'child', patch: { model: 'sonnet', effort: 'medium' } }])
      // A late start is a confirmation, even when it omits the tool ID.
      proc.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'child', run_id: 'r1', task_type: 'local_agent' })
      proc.handleMessage({ type: 'assistant', agent_id: 'child', parent_tool_use_id: 'launch',
        message: { model: 'rerouted', content: [] } })
      expect(updates.at(-1)).toEqual({ task_id: 'child', patch: { model: 'rerouted' } })
    } finally { await proc.kill(); sdk.spy.mockRestore(); d.cleanup() }
  })

  test('native default mode ignores the CLI placeholder high even on SubagentStop', async () => {
    const sdk = sdkFixture(), d = directories()
    const proc = new ClaudeAgentProcess({ workDir: d.root, effort: 'default',
      transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.a }) }) as any
    const updates: any[] = []
    proc.on('bg_task_updated', (e: any) => updates.push(e.patch))
    try {
      await proc.initializationPromise()
      const { sessionId, hooks } = sdk.captures[0]
      proc.handleMessage({ type: 'system', subtype: 'task_started', task_type: 'local_agent',
        task_id: 'child', session_id: sessionId, description: '核对' })
      await hooks.SubagentStop[0].hooks[0]({ hook_event_name: 'SubagentStop', agent_id: 'child',
        effort: { level: 'high' }, last_assistant_message: '已核对' })
      expect(updates).toEqual([{ reply: '已核对' }])
    } finally { await proc.kill(); sdk.spy.mockRestore(); d.cleanup() }
  })

  test('a merged Claude report accepts only directly linked notifications from the current main thread', async () => {
    const d = directories()
    const path = join(d.history, 'batch.jsonl')
    mkdirSync(d.history, { recursive: true })
    const note = (uuid: string, parentUuid: string, extra: object = {}) => JSON.stringify({
      type: 'user', sessionId: 'batch', uuid, parentUuid, origin: { kind: 'task-notification', runId: 'run-' + uuid }, ...extra,
    }) + '\n'
    const batch = (id: string) => readClaudeNotificationBatch(d.history, 'batch', 'run-' + id)
    try {
      const chain = note('prior', 'none') + note('answer', 'prior', { type: 'assistant' })
        + note('one', 'answer') + note('sibling', 'answer') + note('two', 'one') + note('three', 'two')
      writeFileSync(path, chain + '{"type":')
      expect(await batch('three')).toEqual(['run-three', 'run-two', 'run-one'])
      expect(await batch('missing')).toEqual([])
      expect(await readClaudeNotificationBatch(d.history, '../batch', 'run-one')).toEqual([])
      for (const extra of [{ sessionId: 'other' }, { agentId: 'child' }, { isSidechain: true },
        { origin: { kind: 'peer', runId: 'untrusted' } },
        { origin: { kind: 'task-notification', subkind: 'external-event', runId: 'untrusted' } }]) {
        writeFileSync(path, note('other', 'none', extra) + note('target', 'other'))
        expect(await batch('target')).toEqual(['run-target'])
      }
      writeFileSync(path, note('one', 'two') + note('two', 'one'))
      expect(await batch('two')).toEqual([])
      writeFileSync(path, note('old', 'none') + 'x'.repeat(300_000) + '\n' + note('new', 'old'))
      expect(await batch('new')).toEqual(['run-new'])
    } finally { d.cleanup() }
  })

  test('only settings recorded by the current child count, and only an actual request can establish default', async () => {
    const d = directories()
    const dir = join(d.history, 'session', 'subagents')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'agent-child.jsonl')
    const read = (uuid?: string) => readClaudeChildSettings(d.history, 'session', 'child', 1000, uuid)
    const base = { type: 'api-request', sessionId: 'session', agentId: 'child', timestamp: new Date(1001).toISOString(),
      params: { model: 'example', output_config: { effort: 'high' } } }
    const row = (extra: object) => JSON.stringify({ ...base, ...extra }) + '\n'
    try {
      writeFileSync(file, row({ sessionId: 'other' }) + row({ agentId: 'other' }) + row({ querySource: 'title' })
        + row({ timestamp: new Date(900).toISOString() }) + row({ type: 'api-request-blob' })
        + row({ params: { model: 'example', output_config: { effort: 'unexpected' } } })
        + row({ type: 'user', message: { content: 'effort high' } }) + '{"type":"api-request",')
      expect(await read()).toBeUndefined()
      expect(await readClaudeChildSettings(d.history, '../session', 'child', 0)).toBeUndefined()
      expect(await readClaudeChildSettings(d.history, 'session', '../../child', 0)).toBeUndefined()
      writeFileSync(file, row({ params: { model: 'example', output_config: {} } }))
      expect(await read()).toEqual({ model: 'example', effort: 'default' })
      writeFileSync(file, 'x'.repeat(300_000) + '\n' + row({ type: 'assistant', message: { model: 'answer' },
        uuid: 'reply', timestamp: undefined, effort: 'xhigh', perTurnEffort: 'low' }))
      expect(await read('earlier')).toBeUndefined()
      expect(await read('reply')).toEqual({ model: 'answer', effort: 'xhigh' })
    } finally { d.cleanup() }
  })

  test('text-only queries do not install subagent hooks', async () => {
    const sdk = sdkFixture()
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'low', textOnly: true })
    try {
      await proc.initializationPromise()
      expect(sdk.captures[0].hooks).toBeUndefined()
    } finally { await proc.kill(); sdk.spy.mockRestore() }
  })

  test('initialization waits for async account validation and preserves its rejection', async () => {
    const sdk = sdkFixture(), d = directories()
    let allow!: () => void
    const validation = new Promise<void>(resolve => { allow = resolve })
    const proc = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', controlOnly: true, validateAccount: () => validation })
    let settled = false
    try {
      const ready = proc.initializationPromise().then(() => { settled = true })
      await new Promise(resolve => setTimeout(resolve, 1))
      expect(settled).toBe(false)
      allow()
      await ready
      expect(settled).toBe(true)
      await proc.kill()
      const rejected = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', controlOnly: true,
        validateAccount: async () => { throw new Error('native identity mismatch') } })
      await expect(rejected.initializationPromise()).rejects.toThrow('native identity mismatch')
      await expect(rejected.readAccountInfo()).rejects.toThrow('native identity mismatch')
      expect(rejected.isAlive()).toBe(false)
    } finally { allow(); await proc.kill(); sdk.spy.mockRestore(); d.cleanup() }
  })

  test('a failed shutdown after account validation never replaces the validation error', async () => {
    const d = directories()
    const spy = spyOn(agentUpdates, 'loadClaudeSdk').mockResolvedValue({
      query() {
        let finish!: () => void
        const ended = new Promise<void>(resolve => { finish = resolve })
        return {
          accountInfo: async () => ({ subscriptionType: 'max' }),
          close() { finish(); throw new Error('native close refused') },
          async *[Symbol.asyncIterator]() { await ended },
        }
      },
    } as any)
    const errors: Error[] = []
    const proc = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', controlOnly: true,
      validateAccount: () => { throw new Error('Claude 订阅未登录') } })
    proc.on('error', error => errors.push(error))
    try {
      await expect(proc.initializationPromise()).rejects.toThrow('Claude 订阅未登录')
      await expect(proc.readAccountInfo()).rejects.toThrow('Claude 订阅未登录')
      expect(errors.map(error => error.message)).toEqual(['Claude 订阅未登录'])
      expect(proc.isAlive()).toBe(false)
    } finally { spy.mockRestore(); d.cleanup() }
  })

  test('unconfirmed SDK shutdown keeps ownership until the read loop really exits', async () => {
    const sdk = sdkFixture('stay'), d = directories()
    const proc = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', resumeSessionId: 'shutdown-session', transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.a }) }) as any
    try {
      await proc.initializationPromise()
      await expect(proc.kill(2)).rejects.toThrow('did not exit')
      expect(() => acquireClaudeSessionLease({ historyRoot: join(d.b, 'projects'), sessionId: 'shutdown-session' })).toThrow('会话正在使用')
      sdk.queries[0].finish()
      await proc.exitPromise
      const next = acquireClaudeSessionLease({ historyRoot: d.history, sessionId: 'shutdown-session' })
      next.release()
    } finally { sdk.queries[0]?.finish(); await proc.exitPromise; sdk.spy.mockRestore(); d.cleanup() }
  })

  test('fork reserves its source through native initialization and uses a separate native destination ID', async () => {
    const sdk = sdkFixture(), d = directories()
    const fork = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', resumeSessionId: 'source-session', forkSession: true,
      transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.b }) }) as any
    try {
      await fork.initializationPromise()
      const options = sdk.captures[0]
      expect(options.resume).toBe('source-session')
      expect(options.sessionId).not.toBe('source-session')
      expect(options.forkSession).toBe(true)
      expect(() => acquireClaudeSessionLease({ historyRoot: d.history, sessionId: 'source-session' })).toThrow('会话正在使用')
      fork.handleMessage({ type: 'system', subtype: 'init', session_id: options.sessionId })
      const source = acquireClaudeSessionLease({ historyRoot: d.history, sessionId: 'source-session' })
      source.release()
      expect(() => acquireClaudeSessionLease({ historyRoot: d.history, sessionId: options.sessionId })).toThrow('会话正在使用')
    } finally { await fork.kill(); sdk.spy.mockRestore(); d.cleanup() }
  })

  test('stopping a pending SDK load never starts a late process or retains its lease', async () => {
    const d = directories()
    let load!: (sdk: any) => void, calls = 0
    const spy = spyOn(agentUpdates, 'loadClaudeSdk').mockImplementation(() => new Promise(resolve => { load = resolve }) as any)
    const proc = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', resumeSessionId: 'pending-session', transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.a }) }) as any
    try {
      proc.sendInitialize()
      await proc.kill()
      load({ query() { calls++; throw new Error('late native spawn') } })
      await proc.queryStart
      expect(calls).toBe(0)
      const next = acquireClaudeSessionLease({ historyRoot: d.history, sessionId: 'pending-session' })
      next.release()
    } finally { spy.mockRestore(); d.cleanup() }
  })

  test('a process killed before initialization never initializes later: no lease, no SDK query', async () => {
    const sdk = sdkFixture(), d = directories()
    const proc = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', resumeSessionId: 'killed-session',
      transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.a }) })
    const errors: Error[] = []
    proc.on('error', error => errors.push(error))
    try {
      await proc.kill()
      expect(String(await proc.initializationPromise().then(() => undefined, error => error))).toContain('已退出')
      expect(String(await proc.listModels().then(() => undefined, error => error))).toContain('not initialized')
      expect(sdk.captures).toHaveLength(0)
      // 没有为已停止的进程取会话租约：别的进程可以续接这个会话。
      const next = acquireClaudeSessionLease({ historyRoot: d.history, sessionId: 'killed-session' })
      next.release()
      expect(errors).toEqual([])
    } finally { sdk.spy.mockRestore(); d.cleanup() }
  })

  test('usage reads the effective child config directory instead of the daemon environment', async () => {
    const sdk = sdkFixture(), d = directories()
    const proc = new ClaudeAgentProcess({ workDir: d.root, effort: 'max',
      transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.a, CLAUDE_CODE_PROJECT_DIR_NAME: 'usage-project' }) }) as any
    try {
      await proc.initializationPromise()
      const id = sdk.captures[0].sessionId
      const dir = claudeTranscriptDir(d.root, { configDir: d.a, projectDirName: 'usage-project' })
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify({ type: 'assistant', message: { model: 'GLM-5.3-Flash', usage: { input_tokens: 177, output_tokens: 2 } } }))
      proc.handleMessage({ type: 'result', subtype: 'success', session_id: id, usage: { input_tokens: 999, output_tokens: 2 }, duration_ms: 10, num_turns: 1 })
      expect(proc.lastContextTokens).toBe(177)
    } finally { await proc.kill(); sdk.spy.mockRestore(); d.cleanup() }
  })

  test('a living idle parent supports full forks and a busy parent supports an earlier checkpoint fork', async () => {
    const sdk = sdkFixture(), d = directories()
    const parent = new ClaudeAgentProcess({ workDir: d.root, effort: 'max', transformEnv: env => ({ ...env, CLAUDE_CONFIG_DIR: d.a }) }) as any
    const forks: any[] = []
    try {
      await parent.initializationPromise()
      const id = sdk.captures[0].sessionId
      parent.handleMessage({ type: 'system', subtype: 'init', session_id: id })
      parent.sendUserText('first turn')
      parent.handleMessage({ type: 'result', subtype: 'success', session_id: id, usage: { input_tokens: 10, output_tokens: 2 } })
      const options = { workDir: d.root, effort: 'max' as const, resumeSessionId: id, forkSession: true,
        transformEnv: (env: Record<string, string | undefined>) => ({ ...env, CLAUDE_CONFIG_DIR: d.b }) }
      const idle = new ClaudeAgentProcess(options) as any; forks.push(idle)
      await idle.initializationPromise()
      expect(parent.isAlive()).toBe(true)
      idle.handleMessage({ type: 'system', subtype: 'init', session_id: sdk.captures.at(-1).sessionId })
      parent.sendUserText('a later turn is pending')
      const full = new ClaudeAgentProcess(options); forks.push(full)
      await expect(full.initializationPromise()).rejects.toThrow('暂时不能分叉')
      const checkpoint = new ClaudeAgentProcess({ ...options, resumeSessionAt: 'first-completed-checkpoint' }); forks.push(checkpoint)
      await checkpoint.initializationPromise()
      expect(sdk.captures.at(-1).resumeSessionAt).toBe('first-completed-checkpoint')
      expect(parent.isAlive()).toBe(true)
      expect(() => acquireClaudeSessionLease({ historyRoot: d.history, sessionId: id })).toThrow('会话正在使用')
    } finally { await Promise.all(forks.map(proc => proc.kill())); await parent.kill(); sdk.spy.mockRestore(); d.cleanup() }
  })
})

describe('Claude native steering', () => {
  function running() {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
    proc.started = true
    const events: any[] = []
    proc.on('result', (result: any) => events.push(result))
    proc.handleMessage({ type: 'system', subtype: 'session_state_changed', state: 'running', uuid: 'turn-1' })
    return { proc, events }
  }
  function result(proc: any, ids: string[], extra = {}) {
    proc.handleMessage({ type: 'result', subtype: 'success', uuid: 'result',
      user_message_uuids: ids, queued_turn_count: 0,
      usage: { input_tokens: 10, output_tokens: 2 }, duration_ms: 100, num_turns: 1, ...extra })
  }

  test('streams guidance at the next native input boundary, with an independent input id', async () => {
    const { proc, events } = running()
    const consumed: any[] = []
    proc.on('user_input_consumed', (event: any) => consumed.push(event))
    expect(await proc.steerUserText('extra context', ['/tmp/input.txt'], 'input-1')).toBe(true)
    const { value } = await proc.input.next()
    expect(value.priority).toBe('next')
    expect(value.message.content).toEqual([{ type: 'text', text: '[file: /tmp/input.txt]\n\nextra context' }])
    expect(value.uuid).toBeString()
    expect(events).toEqual([])
    expect(consumed).toEqual([])
    proc.handleMessage({ type: 'command_lifecycle', command_uuid: value.uuid, state: 'queued' })
    expect(consumed).toEqual([])
    proc.handleMessage({ type: 'command_lifecycle', command_uuid: 'unknown-input', state: 'started' })
    proc.handleMessage({ type: 'command_lifecycle', command_uuid: value.uuid, state: 'started' })
    proc.handleMessage({ type: 'command_lifecycle', command_uuid: value.uuid, state: 'completed' })
    expect(consumed).toEqual([{ inputId: 'input-1' }])
    result(proc, [value.uuid])
    expect(events).toHaveLength(1)
    expect(proc.steeringInputs.size).toBe(0)
  })

  test('headless input can be steered without session_state_changed and lifecycle receipts consume every input', async () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
    proc.started = true
    const events: any[] = []
    proc.on('result', (event: any) => events.push(event))
    proc.sendUserText('original request')
    await proc.input.next()
    expect(proc.turnActive).toBe(false)
    for (let i = 0; i < 65; i++) {
      expect(await proc.steerUserText(`guidance ${i}`)).toBe(true)
      const { value } = await proc.input.next()
      proc.handleMessage({ type: 'command_lifecycle', command_uuid: value.uuid, state: 'started' })
    }
    // Native result uuid lists are capped; per-command receipts must suffice.
    result(proc, [])
    expect(events).toHaveLength(1)
    expect(proc.steeringInputs.size).toBe(0)
  })

  test('headless steering needs both an autonomous turn and a live main SDK signal', async () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
    const steer = () => proc.steerUserText('late guidance', [], 'extra', 'bg_task_resume')
    const init = { type: 'system', subtype: 'init' }
    expect(await steer()).toBe(false)
    proc.handleMessage({ ...init, parent_tool_use_id: 'child' })
    expect(await steer()).toBe(false)
    proc.handleMessage(init)
    expect(await proc.steerUserText('bare init')).toBe(false)
    expect(proc.nativeTurnPending).toBe(false)
    result(proc, [])
    expect(await steer()).toBe(false)
    proc.handleMessage(init)
    proc.handleMessage({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    expect(await steer()).toBe(false)
    proc.handleMessage(init)
    proc.sendInterrupt()
    expect(await steer()).toBe(false)
    expect(proc.input.size).toBe(0)
  })

  test('only a running turn that no host input started counts as autonomous', async () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
    proc.started = true
    const init = { type: 'system', subtype: 'init' }
    expect(proc.hasAutonomousTurn()).toBe(false)
    proc.handleMessage(init)
    expect(proc.hasAutonomousTurn()).toBe(true)
    proc.compactionPending = true
    expect(proc.hasAutonomousTurn()).toBe(false)
    proc.compactionPending = false
    result(proc, [])
    expect(proc.hasAutonomousTurn()).toBe(false)
    proc.sendUserText('ordinary input')
    proc.handleMessage(init)
    expect(proc.hasAutonomousTurn()).toBe(false)
  })

  test('an input waiting behind an autonomous turn lets the next one join, and both end in one result', async () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
    proc.started = true
    const events: any[] = []
    proc.on('result', (event: any) => events.push(event))
    const init = { type: 'system', subtype: 'init' }
    proc.handleMessage(init)
    expect(await proc.steerUserText('first', [], 'input-1', 'bg_task_resume')).toBe(true)
    // The visible card now belongs to the user's message, so the next one arrives as an ordinary addition.
    expect(await proc.steerUserText('second', [], 'input-2')).toBe(true)
    result(proc, [])
    expect(events).toEqual([])
    for (const id of ['input-1', 'input-2']) proc.handleMessage({ type: 'command_lifecycle', command_uuid: id, state: 'started' })
    proc.handleMessage(init)
    result(proc, ['input-1', 'input-2'])
    expect(events).toHaveLength(1)
    expect(proc.lastResult.num_turns).toBe(2)
    expect(proc.hasAutonomousTurn()).toBe(false)
  })

  test('the empty turn reporting tasks lost with the previous process does not end an input queued behind it', async () => {
    const orphanNotice = { num_turns: 0, origin: { kind: 'task-notification' }, usage: undefined }
    for (const submit of ['sendUserText', 'steerUserText'] as const) {
      const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
      proc.started = true
      const events: any[] = []
      proc.on('result', (event: any) => events.push(event))
      const init = { type: 'system', subtype: 'init' }
      // Nothing waits behind the notice: it ends its own turn as usual.
      proc.handleMessage(init)
      result(proc, [], orphanNotice)
      expect(events).toHaveLength(1)
      proc.handleMessage(init)
      await proc[submit]('go on', [], ...(submit === 'steerUserText' ? ['input-1', 'bg_task_resume'] : []))
      result(proc, [], orphanNotice)
      expect(events).toHaveLength(1)
      proc.handleMessage({ type: 'command_lifecycle', command_uuid: 'input-1', state: 'started' })
      proc.handleMessage(init)
      result(proc, ['input-1'])
      expect(events).toHaveLength(2)
      expect(proc.lastUsage.input_tokens).toBe(10)
      expect(proc.lastResult.num_turns).toBe(1)
    }
  })

  test('the empty turn still ends an interrupt, and a failed one is still reported, with an input queued behind it', async () => {
    const orphanNotice = { num_turns: 0, origin: { kind: 'task-notification' }, usage: undefined }
    for (const [interrupted, extra] of [[true, {}], [false, { is_error: true, subtype: 'error_during_execution' }]] as const) {
      const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
      proc.started = true
      const events: any[] = []
      proc.on('result', (event: any) => events.push(event))
      proc.sendUserText('first')
      // The stopped input was cancelled in the native queue: no result of its own will follow.
      if (interrupted) { proc.sendInterrupt(); proc.sendUserText('second') }
      proc.handleMessage({ type: 'system', subtype: 'init' })
      result(proc, [], { ...orphanNotice, ...extra })
      expect(events.map(event => event.is_error)).toEqual([!interrupted])
      proc.handleMessage({ type: 'system', subtype: 'init' })
      result(proc, [])
      expect(events).toHaveLength(2)
      proc.sendUserText('/cost')
      proc.handleMessage({ type: 'system', subtype: 'init' })
      result(proc, [], orphanNotice)
      expect(events).toHaveLength(2)
      // A local slash command calls no model either, but its result is its own.
      result(proc, [], { ...orphanNotice, origin: undefined })
      expect(events).toHaveLength(3)
    }
  })

  test('a result preceding consumption keeps one logical task and aggregates native turns', async () => {
    const { proc, events } = running()
    const starts: any[] = []
    proc.on('turn_started', (event: any) => starts.push(event))
    await proc.steerUserText('arrived at boundary')
    const { value } = await proc.input.next()
    result(proc, ['original'], { queued_turn_count: 1 })
    expect(events).toEqual([])
    proc.handleMessage({ type: 'system', subtype: 'session_state_changed', state: 'running', uuid: 'turn-2' })
    expect(starts[0].retry).toBe(true)
    result(proc, [value.uuid])
    expect(events).toHaveLength(1)
    expect(events[0].duration_ms).toBe(200)
    expect(proc.lastUsage.input_tokens).toBe(20)
    expect(proc.lastResult.num_turns).toBe(2)
    expect(proc.steeringResults).toEqual([])
  })

  test('intermediate failures remain visible and cannot become a successful aggregate', async () => {
    const { proc, events } = running()
    const failures: any[] = []
    proc.on('turn_input_error', (event: any) => failures.push(event))
    await proc.steerUserText('follow-up')
    const { value } = await proc.input.next()
    result(proc, [], { is_error: true, subtype: 'error_during_execution', errors: ['upstream failed'] })
    expect(failures).toEqual([{ error: 'upstream failed' }])
    result(proc, [value.uuid])
    expect(events[0].is_error).toBe(true)
    expect(events[0].error).toBe('upstream failed')
  })

  test('stop clears unwritten guidance and requests native cancellation of queued inputs', async () => {
    const { proc, events } = running()
    const interruptions: any[] = []
    proc.query = { interrupt: async (options: any) => { interruptions.push(options); return { still_queued: [], cancelled: [] } } }
    await proc.steerUserText('must be cancelled')
    proc.sendInterrupt()
    expect(interruptions).toEqual([{ cancelQueued: true }])
    expect(proc.input.items).toEqual([])
    expect(proc.steeringInputs.size).toBe(0)
    result(proc, [], { is_error: true, subtype: 'interrupted' })
    expect(events).toHaveLength(1)
    expect(await proc.steerUserText('idle')).toBe(false)
    proc.alive = false
    await expect(proc.steerUserText('closed')).rejects.toThrow('已关闭')
  })

  test('an upstream cancellation after a deferred result fails visibly without waiting forever', async () => {
    const { proc, events } = running()
    const failures: any[] = []
    proc.on('turn_input_error', (event: any) => failures.push(event))
    await proc.steerUserText('cancelled upstream')
    const { value } = await proc.input.next()
    result(proc, [])
    expect(events).toEqual([])
    proc.handleMessage({ type: 'command_lifecycle', command_uuid: value.uuid, state: 'cancelled' })
    expect(events).toHaveLength(1)
    expect(events[0].is_error).toBe(true)
    expect(events[0].error).toContain('取消')
    expect(failures).toHaveLength(1)
    expect(proc.steeringInputs.size).toBe(0)
    expect(proc.steeringResults).toEqual([])
  })

  test('stop releases the native busy state for input the SDK never took', async () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
    proc.started = true
    proc.sendUserText('still waiting in the local queue')
    expect(proc.nativeTurnPending).toBe(true)
    proc.sendInterrupt()
    expect(proc.nativeTurnPending).toBe(false)

    proc.sendUserText('written to native')
    await proc.input.next()
    proc.sendUserText('queued behind it')
    proc.sendInterrupt()
    // The written turn still owns the session until its native result.
    expect(proc.nativeTurnPending).toBe(true)
    proc.handleMessage({ type: 'result', subtype: 'error_during_execution', is_error: true, uuid: 'interrupted' })
    expect(proc.nativeTurnPending).toBe(false)
  })
})

describe('Claude manual compaction', () => {
  function idle() {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
    proc.started = true
    proc.sessionId = 'compact-session'
    return proc
  }
  function localCommand(proc: any, text: string, failed = false) {
    const tag = failed ? 'local-command-stderr' : 'local-command-stdout'
    proc.handleMessage({ type: 'assistant', uuid: `local-${text}`, parent_tool_use_id: null,
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] },
      local_command_source: `<${tag}>${text}</${tag}>`,
      ...(failed ? { local_command_outcome: { kind: 'failed' } } : {}) })
  }
  async function settle(promise: Promise<void>) {
    return promise.then(() => 'compacted' as const, (error: Error) => error)
  }

  test('only the compact boundary completes it, even after a successful result', async () => {
    const proc = idle()
    const compaction = proc.compactThread()
    expect((await proc.input.next()).value.message.content).toEqual([{ type: 'text', text: '/compact' }])
    expect(proc.compactionPending).toBe(true)
    proc.handleMessage({ type: 'assistant', parent_tool_use_id: 'background-child',
      message: { content: [{ type: 'text', text: 'Not enough messages to compact.' }] } })
    expect(proc.compactionPending).toBe(true)
    proc.handleMessage({ type: 'result', subtype: 'success', uuid: 'r', usage: { input_tokens: 1, output_tokens: 1 } })
    let done = false
    void compaction.then(() => { done = true })
    await Promise.resolve()
    expect(done).toBe(false)
    proc.handleMessage({ type: 'system', subtype: 'compact_boundary', session_id: 'compact-session', uuid: 'b',
      compact_metadata: { trigger: 'manual', pre_tokens: 1000 } })
    await expect(settle(compaction)).resolves.toBe('compacted')
    expect(proc.compactionPending).toBe(false)
  })

  test('the result of a turn stopped just before the compaction does not end it', async () => {
    const proc = idle()
    proc.sendUserText('long task')
    await proc.input.next()
    // `stop` closes the card without waiting for the native result; `cm` follows at once.
    proc.sendInterrupt()
    const compaction = proc.compactThread()
    await proc.input.next()
    let outcome: unknown
    void settle(compaction).then(value => { outcome = value })
    proc.handleMessage({ type: 'result', subtype: 'error_during_execution', is_error: true, uuid: 'interrupted-turn' })
    await Promise.resolve()
    expect(outcome).toBeUndefined()
    expect(proc.compactionPending).toBe(true)
    // Its own failure still ends it.
    proc.handleMessage({ type: 'result', subtype: 'error_during_execution', is_error: true, uuid: 'compaction' })
    await expect(settle(compaction)).resolves.toBeInstanceOf(Error)

    const again = proc.compactThread()
    proc.handleMessage({ type: 'system', subtype: 'compact_boundary', session_id: 'compact-session', uuid: 'b2',
      compact_metadata: { trigger: 'manual', pre_tokens: 1000 } })
    await expect(settle(again)).resolves.toBe('compacted')
  })

  test('both native nothing-to-compact outputs mean nothing to compact', async () => {
    const { NothingToCompactError } = await import('./agent-process')
    const proc = idle()
    const tooFew = proc.compactThread()
    localCommand(proc, 'Not enough messages to compact.')
    expect(await settle(tooFew)).toBeInstanceOf(NothingToCompactError)
    const empty = proc.compactThread()
    localCommand(proc, 'Error: No messages to compact', true)
    expect(await settle(empty)).toBeInstanceOf(NothingToCompactError)
    // Older natives without the local-command marker still send the fixed text.
    const legacy = proc.compactThread()
    proc.handleMessage({ type: 'assistant', uuid: 'legacy', message: { content: [{ type: 'text', text: 'Not enough messages to compact.' }] } })
    expect(await settle(legacy)).toBeInstanceOf(NothingToCompactError)
    expect(proc.compactionPending).toBe(false)
  })

  test('cancelled, skipped and failed compactions reject with the native text', async () => {
    const { NothingToCompactError } = await import('./agent-process')
    const proc = idle()
    for (const [text, failed] of [
      ['Compaction canceled.', false],
      ['Interrupted', false],
      ['Not compacted · blocked by policy', false],
      ['Compaction failed · conversation could not be reduced below the context limit', true],
      ['Error during compaction: upstream overloaded', true],
    ] as const) {
      const compaction = proc.compactThread()
      localCommand(proc, text, failed)
      const outcome = await settle(compaction)
      expect(outcome).toBeInstanceOf(Error)
      expect(outcome).not.toBeInstanceOf(NothingToCompactError)
      expect((outcome as Error).message).toBe(text)
      expect(proc.compactionPending).toBe(false)
    }
  })

  test('an error result while pending rejects with the native error', async () => {
    const proc = idle()
    const compaction = proc.compactThread()
    proc.handleMessage({ type: 'result', subtype: 'error_during_execution', is_error: true, uuid: 'r',
      errors: ['Error during compaction: request timed out'] })
    const outcome = await settle(compaction)
    expect(outcome).toBeInstanceOf(Error)
    expect((outcome as Error).message).toBe('Error during compaction: request timed out')
    expect(proc.listenerCount('result')).toBe(0)
    expect(proc.listenerCount('local_command_output')).toBe(0)
  })

  test('a process that has already exited rejects immediately without writing input', async () => {
    const proc = idle()
    proc.alive = false
    await expect(proc.compactThread()).rejects.toThrow('已退出')
    expect(proc.input.items).toEqual([])
    expect(proc.compactionPending).toBe(false)
  })
})

describe('Claude tool event de-duplication', () => {
  test('keeps de-duplicating recent ids while the id history stays bounded', () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
    const uses: string[] = []
    const results: string[] = []
    proc.on('tool_use', (event: any) => uses.push(event.id))
    proc.on('tool_result', (event: any) => results.push(event.tool_use_id))
    const emit = (id: string) => proc.handleMessage({ type: 'assistant', uuid: `a-${id}`, message: { content: [
      { type: 'tool_use', id, name: 'Bash', input: {} },
      { type: 'tool_result', tool_use_id: id, content: 'ok' },
    ] } })
    for (let i = 0; i < 5000; i++) emit(`tool-${i}`)
    expect(proc.emittedToolUseIds.size).toBeLessThanOrEqual(4096)
    expect(proc.emittedToolResultIds.size).toBeLessThanOrEqual(4096)
    emit('tool-4999')
    emit('tool-1000')
    expect(uses).toHaveLength(5000)
    expect(results).toHaveLength(5000)
  })

  test('forwards the SDK tool_use_result only when the message carries exactly one tool_result', () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
    const results: any[] = []
    proc.on('tool_result', (event: any) => results.push(event))
    proc.handleMessage({ type: 'user', parent_tool_use_id: null,
      tool_use_result: { tasks: [{ id: '1', subject: '读代码', status: 'pending', blockedBy: [] }] },
      message: { content: [{ type: 'tool_result', tool_use_id: 'list', content: '#1 [pending] 读代码' }] } })
    proc.handleMessage({ type: 'user', parent_tool_use_id: null, tool_use_result: { stdout: 'shared', stderr: '' },
      message: { content: [
        { type: 'tool_result', tool_use_id: 'first', content: 'one' },
        { type: 'tool_result', tool_use_id: 'second', content: 'two' },
      ] } })
    proc.handleMessage({ type: 'user', parent_tool_use_id: null,
      message: { content: [{ type: 'tool_result', tool_use_id: 'plain', content: 'Task #1 created successfully: 甲' }] } })
    expect(results).toEqual([
      { tool_use_id: 'list', content: '#1 [pending] 读代码', is_error: false, parentToolUseId: null,
        structured: { tasks: [{ id: '1', subject: '读代码', status: 'pending', blockedBy: [] }] } },
      { tool_use_id: 'first', content: 'one', is_error: false, parentToolUseId: null },
      { tool_use_id: 'second', content: 'two', is_error: false, parentToolUseId: null },
      { tool_use_id: 'plain', content: 'Task #1 created successfully: 甲', is_error: false, parentToolUseId: null },
    ])
  })
})

describe('Claude model profiles', () => {
  test('SDK launches opt into task tracking while preserving routing and project tool restrictions', async () => {
    const captured: any[] = []
    const sdk = spyOn(agentUpdates, 'loadClaudeSdk').mockResolvedValue({
      query: ({ options }: any) => {
        captured.push(options)
        return (async function* () {})()
      },
    } as any)
    try {
      for (const resumed of [false, true]) {
        const proc = new ClaudeAgentProcess({
          workDir: tmpdir(), model: resumed ? 'GLM-5.3-Flash' : 'claude-opus-5', effort: 'max',
          ...(resumed ? { resumeSessionId: 'task-session' } : {}),
          profile: resumed ? { tools: 'Read,TaskCreate,TaskUpdate,TaskList', loadProjectMcp: false } : { loadProjectMcp: false },
          settingSources: resumed ? ['project', 'local'] : ['user', 'project', 'local'],
          transformEnv: env => ({ ...env, CLAUDE_CODE_ENABLE_TODO_TOOLS: '0',
            ANTHROPIC_BASE_URL: 'https://provider.invalid', ANTHROPIC_AUTH_TOKEN: 'test-only' }),
        }) as any
        proc.sendInitialize()
        await proc.queryStart
        expect(captured).toHaveLength(resumed ? 2 : 1)
        const options = captured.at(-1)
        expect(options.env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('1')
        expect(options.env.ANTHROPIC_BASE_URL).toBe('https://provider.invalid')
        expect(options.env.ANTHROPIC_AUTH_TOKEN).toBe('test-only')
        expect(options.resume).toBe(resumed ? 'task-session' : undefined)
        expect(options.tools).toEqual(resumed
          ? ['Read', 'TaskCreate', 'TaskUpdate', 'TaskList']
          : { type: 'preset', preset: 'claude_code' })
      }
    } finally { sdk.mockRestore() }
  })

  test('thinking estimates update progress without changing billed usage', () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
    const progress: unknown[] = []
    proc.on('thinking_progress', (event: unknown) => progress.push(event))
    proc.handleMessage({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 123, estimated_tokens_delta: 4 })
    expect(proc.lastThinkingTokens).toBe(123)
    expect(proc.lastUsage).toBeNull()
    expect(progress).toEqual([{ estimatedTokens: 123 }])
    proc.handleMessage({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: -1 })
    expect(proc.lastThinkingTokens).toBe(123)
  })

  test('an empty upstream tool name remains visible as MISS with its original tool id', () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
    const uses: unknown[] = []
    proc.on('tool_use', (event: unknown) => uses.push(event))
    proc.handleMessage({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'invalid-tool', name: '', input: {} }] } })
    expect(uses).toEqual([{ id: 'invalid-tool', name: 'MISS', input: {}, parentToolUseId: null }])
  })
  test('hot settings preserve explicit max and reject a change requiring a different process environment', async () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
    const updates: unknown[] = []
    proc.started = true
    proc.query = { setModel: async () => {}, applyFlagSettings: async (settings: unknown) => { updates.push(settings) } }
    await proc.setModelSettings('moonshotai/kimi-k3', 'max')
    await expect(proc.setModelSettings('xiaomi/mimo-v2.5-pro', 'default')).rejects.toThrow('启动环境')
    await proc.setModelSettings('google/gemini-3.8-flash', 'high')
    expect(updates).toEqual([
      { effortLevel: 'max', ultracode: null },
      { effortLevel: 'high', ultracode: null },
    ])
    expect(proc.lastEffort).toBe('high')
    const nativeDefault = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'default' }) as any
    nativeDefault.started = true
    nativeDefault.query = proc.query
    await nativeDefault.setModelSettings('minimax/minimax-m3', 'default')
    expect(updates.at(-1)).toEqual({ effortLevel: null, ultracode: null })
  })
  test('a rejected model control does not attempt effort or report the old settings as confirmed', async () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), model: 'old-model', effort: 'high' }) as any
    proc.started = true
    let flagCalls = 0
    proc.query = {
      setModel: async () => { throw new Error('model control transport closed') },
      applyFlagSettings: async () => { flagCalls++ },
    }
    await expect(proc.setModelSettings('new-model', 'max')).rejects.toMatchObject({
      confirmedModel: null, message: '模型设置未确认：model control transport closed',
    })
    expect(flagCalls).toBe(0)
    expect(proc.lastModel).toBeNull()
    expect(proc.lastEffort).toBeNull()
  })

  test('loads daemon-managed Skills as a plugin only when user settings are excluded', () => {
    expect(claudeManagedSkillOptions(['project', 'local'], '/data/lodestar-plugin')).toEqual({
      plugins: [{ type: 'local', path: '/data/lodestar-plugin', skipMcpDiscovery: true }],
      skills: 'all',
    })
    expect(claudeManagedSkillOptions(['user', 'project'], '/data/lodestar-plugin')).toEqual({})
  })
  test('uses SDK default executable when no global Claude command is found', () => {
    const executable = resolveClaudeExecutableConfig({
      platform: 'win32',
      pathEnv: '',
      configuredBin: null,
      exists: () => false,
    })

    expect(executable).toEqual({ description: 'sdk-default' })
  })

  test('Windows default uses the managed SDK even when an unrelated global npm shim exists', () => {
    const binDir = 'C:\\Users\\me\\AppData\\Roaming\\npm'
    const shim = win32.join(binDir, 'claude.cmd')
    const executable = resolveClaudeExecutableConfig({
      platform: 'win32',
      pathEnv: binDir,
      configuredBin: null,
      exists: path => path === shim,
    })

    expect(executable).toEqual({ description: 'sdk-default' })
  })

  test('win32 native exe falls through to SDK default entry (not passed directly, so dialog tools work)', () => {
    const binDir = 'C:\\Program Files\\ClaudeCode'
    const exe = win32.join(binDir, 'claude.exe')
    const shim = win32.join(binDir, 'claude.cmd')
    const executable = resolveClaudeExecutableConfig({
      platform: 'win32',
      pathEnv: binDir,
      configuredBin: null,
      exists: path => path === exe || path === shim,
    })

    // 走 SDK 默认入口(不显式传 pathToClaudeCodeExecutable):显式传会让 claude 走
    // CLI stream-json 模式,不下发 AskUserQuestion 等 dialog 工具。SDK 默认入口
    // 自己解析平台 native binary。见 resolveClaudeExecutableConfig 201-204 注释。
    expect(executable.pathToClaudeCodeExecutable).toBeUndefined()
    expect(executable.spawnClaudeCodeProcess).toBeUndefined()
    expect(executable.description).toBe('sdk-default')
  })

  test.skipIf(process.platform === 'win32')('keeps npm-global, local bins, and existing PATH in Claude spawn PATH', () => {
    const originalPath = process.env.PATH
    try {
      process.env.PATH = ['/opt/custom/bin', '/usr/bin'].join(delimiter)
      const entries = buildClaudeSpawnPath().split(delimiter)

      expect(entries).toContain(join(homedir(), '.local', 'npm-global', 'bin'))
      expect(entries).toContain(join(homedir(), '.local', 'bin'))
      expect(entries).toContain('/opt/custom/bin')
      expect(entries.filter(entry => entry === '/usr/bin')).toHaveLength(1)
    } finally {
      process.env.PATH = originalPath
    }
  })

  test('maps claude profiles to SDK model alias', () => {
    const previousModels = config.claude.models
    config.claude.models = {
      custom: { model: ' sonnet ' },
      empty: {},
      'real-model': { model: 'haiku' },
      default: { model: 'haiku' },
    }
    try {
      expect(resolveClaudeSdkModel(null)).toBe('opus')
      expect(resolveClaudeSdkModel('claude:default')).toBe('opus')
      expect(resolveClaudeSdkModel('claude:glm')).toBe('opus')
      expect(resolveClaudeSdkModel('claude:custom')).toBe('sonnet')
      expect(resolveClaudeSdkModel('claude:empty')).toBe('opus')
      expect(resolveClaudeSdkModel('claude:unlisted')).toBe('unlisted')
      expect(resolveClaudeSdkModel('real-model')).toBe('real-model')
      expect(resolveClaudeSdkModel('GLM-5.2[1m]')).toBe('GLM-5.2[1m]')
      config.claude.models.glm = { model: 'custom-glm' }
      expect(resolveClaudeSdkModel('claude:glm')).toBe('custom-glm')
    } finally {
      config.claude.models = previousModels
    }
  })
})

describe('Claude configured executable ([claude] bin)', () => {
  test('uses configured bin as the SDK executable', () => {
    const bin = '/home/me/.local/bin/claude-wrapper'
    const executable = resolveClaudeExecutableConfig({
      platform: 'linux',
      configuredBin: bin,
      exists: path => path === bin,
    })

    expect(executable.pathToClaudeCodeExecutable).toBe(bin)
    expect(executable.spawnClaudeCodeProcess).toBeUndefined()
    expect(executable.description).toBe(`config:${bin}`)
  })

  test('throws instead of silently falling back when configured bin is missing', () => {
    expect(() => resolveClaudeExecutableConfig({
      platform: 'linux',
      configuredBin: '/nope/claude-wrapper',
      exists: () => false,
    })).toThrow('/nope/claude-wrapper')
  })

  test('runs configured Windows .cmd bin through the shell shim spawn hook', () => {
    const bin = win32.join('C:\\Users\\me\\bin', 'claude-wrapper.cmd')
    const executable = resolveClaudeExecutableConfig({
      platform: 'win32',
      configuredBin: bin,
      exists: path => path === bin,
    })

    expect(executable.pathToClaudeCodeExecutable).toBe(bin)
    expect(typeof executable.spawnClaudeCodeProcess).toBe('function')
    expect(executable.description).toBe(`windows-shell-shim:${bin}`)
  })

  test('explicit null configuredBin falls back to auto discovery', () => {
    const executable = resolveClaudeExecutableConfig({
      platform: 'win32',
      pathEnv: '',
      configuredBin: null,
      exists: () => false,
    })

    expect(executable).toEqual({ description: 'sdk-default' })
  })

  test('sendInitialize 配错 bin 路径时走 error/exit 事件而非同步抛出', () => {
    // [claude].bin 指向不存在的路径 → resolveClaudeExecutableConfig 同步抛出;
    // 修复确保该抛出在 sendInitialize 的 try/catch 内被捕获,转为事件输出,
    // 调用方不会收到同步异常,session 层可通过 error/exit 事件做正常清理。
    const previousBin = config.claude.bin
    ;(config.claude as any).bin = '/nope/claude-wrapper'
    try {
      const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' })
      const errors: Error[] = []
      const exits: any[] = []
      proc.on('error', (err: Error) => errors.push(err))
      proc.on('exit', (ev: any) => exits.push(ev))

      // 不能同步抛出
      expect(() => proc.sendInitialize()).not.toThrow()

      // error 事件携带路径信息
      expect(errors).toHaveLength(1)
      expect(errors[0].message).toContain('/nope/claude-wrapper')

      // exit 事件 code=1
      expect(exits).toHaveLength(1)
      expect(exits[0].code).toBe(1)
    } finally {
      if (previousBin === undefined) delete (config.claude as any).bin
      else config.claude.bin = previousBin
    }
  })

  test('原生目录、额度和设置查询保留初始化失败的原始错误', async () => {
    // sendInitialize 因配错 bin 走 catch → this.query 保持 undefined。
    // 旧实现此时调 listModels/setModelSettings 会抛模糊的
    // "Cannot read properties of undefined (reading 'supportedModels')";
    // 保留初始化的原始路径错误，不能用泛化的 SDK 错误掩盖原因。
    const previousBin = config.claude.bin
    ;(config.claude as any).bin = '/nope/claude-wrapper'
    try {
      const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' })
      proc.sendInitialize() // 走 catch,this.query 仍 undefined

      await expect(proc.listModels()).rejects.toThrow('[claude].bin not found: /nope/claude-wrapper')
      await expect(proc.readSubscriptionUsage()).rejects.toThrow('[claude].bin not found: /nope/claude-wrapper')
      await expect(proc.setModelSettings('opus', 'high')).rejects.toThrow('[claude].bin not found: /nope/claude-wrapper')
    } finally {
      if (previousBin === undefined) delete (config.claude as any).bin
      else config.claude.bin = previousBin
    }
  })
})

describe('Claude permission mode', () => {
  test('runs Claude Code in default mode so canUseTool can intercept AskUserQuestion', () => {
    // bypassPermissions 会 shadow canUseTool(SDK CLAUDE_SDK_CAN_USE_TOOL_SHADOWED),
    // AskUserQuestion 被秒批空答案;改 default 后 canUseTool 才能拦下渲染卡片。
    expect(CLAUDE_PERMISSION_MODE).toBe('default')
  })
})

describe('Claude shutdown reliability', () => {
  test('drops queued user inputs when the process is killed', async () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    proc.input.push({ type: 'user', message: { role: 'user', content: [] } })

    await proc.kill()

    await expect(proc.input.next()).resolves.toEqual({ value: undefined, done: true })
  })

  test('resolves pending SDK permissions with a legal deny on exit', async () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    const ac = new AbortController()
    const permission = proc.canUseTool(
      'AskUserQuestion',
      { question: 'Continue?', options: ['Yes', 'No'] },
      { signal: ac.signal, toolUseID: 'dialog-stop-1' },
    )

    proc.finishExit(0, null)

    await expect(permission).resolves.toEqual({ behavior: 'deny', message: 'claude process exited' })
    expect(proc.pendingPermissions.size).toBe(0)
  })

  test('uses SDK close and abort, then waits for the read loop exit', async () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    const exits: any[] = []
    let closeCalls = 0
    proc.started = true
    proc.query = {
      close: () => {
        closeCalls++
        queueMicrotask(() => proc.finishExit(null, null))
      },
    }
    proc.on('exit', (event: any) => exits.push(event))

    await expect(proc.kill(20)).resolves.toBeUndefined()

    expect(closeCalls).toBe(1)
    expect(proc.abortController.signal.aborted).toBe(true)
    expect(exits).toEqual([{ code: null, signal: null, expected: true }])
  })

  describe('after a finished turn', () => {
    /** Reads its input to the end, prints its last lines and exits, like the CLI. */
    function idleProcess(lastLines: any[], exits = true) {
      const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
      const seen: any[] = []
      let closed!: () => void
      const closing = new Promise<void>(resolve => { closed = resolve })
      proc.started = true
      proc.lastResult = { ...proc.lastResult, subtype: 'success' }
      proc.query = {
        close: () => { seen.push('close'); closed() },
        async *[Symbol.asyncIterator]() {
          while (!(await proc.input.next()).done) { /* drained */ }
          if (!exits) await closing
          yield* lastLines
        },
      }
      proc.on('session_writes_lost', (event: any) => seen.push(event))
      proc.on('exit', (event: any) => seen.push(event))
      void proc.readLoop(proc.query)
      return { proc, seen }
    }
    const lost = (kinds: string[]) => ({ type: 'system', subtype: 'session_writes_lost', error_code: 'ENOSPC', lost: kinds,
      transcript_session_ids: ['native'], uuid: 'lost-1', session_id: 'native' })
    const exit = { code: null, signal: null, expected: true }

    test('the lines native prints while exiting are still read: a full disk is reported', async () => {
      const { proc, seen } = idleProcess([lost(['global_config', 'transcript'])])
      await proc.kill()
      expect(seen).toEqual([{ errorCode: 'ENOSPC' }, exit])
    })

    test('lost changes to the global config alone say nothing about the conversation', async () => {
      const { proc, seen } = idleProcess([lost(['global_config'])])
      await proc.kill()
      expect(seen).toEqual([exit])
    })

    test('a process that does not exit by itself is still closed', async () => {
      const { proc, seen } = idleProcess([], false)
      await proc.kill(20)
      expect(seen).toEqual(['close', exit])
    })

    test('a running turn is closed at once', async () => {
      const { proc, seen } = idleProcess([], false)
      proc.turnActive = true
      const killed = proc.kill()
      expect(seen).toEqual(['close'])
      await killed
    })

    test('a running turn is asked to shut down first, and its last lines are read', async () => {
      const { proc, seen } = idleProcess([lost(['transcript'])])
      proc.turnActive = true
      // The request travels over the same stdin: once the input ended it could not be sent.
      proc.query.shutDownForHostClosing = async () => { seen.push(proc.input.closed ? 'too late' : 'shut down') }
      await proc.kill()
      expect(seen).toEqual(['shut down', { errorCode: 'ENOSPC' }, exit])
    })

    test('a shutdown request that is refused or has no effect is followed by a close', async () => {
      for (const [answer, timeoutMs] of [
        // Refused: closed at once, without waiting for an exit that will not come.
        [() => Promise.reject(new Error('unsupported')), 60_000],
        [() => Promise.resolve(), 20],
      ] as const) {
        const { proc, seen } = idleProcess([], false)
        proc.turnActive = true
        proc.query.shutDownForHostClosing = answer
        const began = Date.now()
        await proc.kill(timeoutMs)
        expect(seen).toEqual(['close', exit])
        expect(Date.now() - began).toBeLessThan(2_000)
      }
    })
  })

  test('does not fabricate SIGKILL success when SDK close/abort never exits', async () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    const exits: any[] = []
    proc.started = true
    proc.query = { close: () => {} }
    proc.on('exit', (event: any) => exits.push(event))

    await expect(proc.kill(5)).rejects.toThrow('did not exit within 5ms')

    expect(proc.abortController.signal.aborted).toBe(true)
    expect(proc.alive).toBe(true)
    expect(exits).toEqual([])
  })

  test('surfaces SDK close errors even when abort completes shutdown', async () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    proc.started = true
    proc.query = {
      close: () => {
        queueMicrotask(() => proc.finishExit(null, null))
        throw new Error('close exploded')
      },
    }

    await expect(proc.kill(20)).rejects.toThrow('SDK close failed: close exploded')
    expect(proc.alive).toBe(false)
  })
})

describe('Claude background task protocol validation', () => {
  test('does not turn an unknown terminal status into completed', () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    const settled: any[] = []
    proc.on('bg_task_settled', (event: any) => settled.push(event))

    proc.handleMessage({
      type: 'system', subtype: 'task_notification', task_id: 'task-1', status: 'future_status',
    })
    expect(settled).toEqual([])

    proc.handleMessage({
      type: 'system', subtype: 'task_notification', task_id: 'task-1', status: 'completed',
    })
    expect(settled).toEqual([{ task_id: 'task-1', status: 'completed', tool_use_id: undefined, summary: undefined, usage: undefined }])
  })

  test('counts live background processes from the SDK level, without subagents or ambient tasks', async () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    // The level is per process and nothing is sent at startup: no level yet.
    expect(await proc.backgroundProcessCount()).toBeUndefined()

    proc.handleMessage({
      type: 'system', subtype: 'background_tasks_changed', uuid: 'level-1', session_id: 'session-1',
      tasks: [
        { task_id: 'bash-1', task_type: 'local_bash', description: 'dev server' },
        { task_id: 'agent-1', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'review' },
        { task_id: 'flow-1', task_type: 'local_workflow', description: 'spec' },
        { task_id: 'watch-1', task_type: 'monitor_ws', description: 'watch', ambient: true },
      ],
    })
    expect(await proc.backgroundProcessCount()).toBe(2)

    // REPLACE semantics: each payload is the whole live set.
    proc.handleMessage({ type: 'system', subtype: 'background_tasks_changed', uuid: 'level-2', session_id: 'session-1', tasks: [] })
    expect(await proc.backgroundProcessCount()).toBe(0)
  })

  test('an unreadable level is an error until the next valid payload', async () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    const diagnostic = spyOn(logModule, 'logDiagnostic').mockImplementation(() => {})
    try {
      proc.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bash-1' }] })
      const error = await proc.backgroundProcessCount().then(() => undefined, (failure: Error) => failure)
      expect(error?.message).toBe('Claude 后台任务列表无法识别')
      expect(diagnostic).toHaveBeenCalledWith('claude-agent-process: malformed background task level')

      proc.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: 'not-a-list' })
      expect(await proc.backgroundProcessCount().then(() => undefined, (failure: Error) => failure)).toBeInstanceOf(Error)

      proc.handleMessage({
        type: 'system', subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'bash-1', task_type: 'local_bash', description: 'dev server' }],
      })
      expect(await proc.backgroundProcessCount()).toBe(1)
    } finally { diagnostic.mockRestore() }
  })
})

describe('Claude user dialog bridge', () => {
  test('emits only SDK meta string prompts as scheduled turn input', () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    const scheduled: any[] = []
    proc.on('scheduled_turn_input', (event: any) => scheduled.push(event))

    proc.handleMessage({
      type: 'user',
      isMeta: true,
      promptSource: 'sdk',
      promptId: 'cron-prompt-1',
      permissionMode: 'default',
      message: { role: 'user', content: '【CrossEX 半小时运行巡检】检查服务并汇报。' },
    })
    // 手动用户消息由 Lodestar 自己的 input claim/card 负责，不是 scheduled。
    proc.handleMessage({
      type: 'user',
      isMeta: false,
      promptSource: 'sdk',
      promptId: 'manual-prompt',
      permissionMode: 'default',
      message: { role: 'user', content: [{ type: 'text', text: '手动检查一下' }] },
    })
    // Claude 图片结果也是 meta string，但不是 SDK prompt，不能误开定时卡。
    proc.handleMessage({
      type: 'user',
      isMeta: true,
      promptId: 'image-result',
      message: { role: 'user', content: '[Image: original 1440x2400]' },
    })

    expect(scheduled).toEqual([{
      text: '【CrossEX 半小时运行巡检】检查服务并汇报。',
      promptId: 'cron-prompt-1',
    }])
  })

  // 真机探测（Claude Code 2.1.357）：CronCreate 任务触发时只有命令生命周期帧标出来源，随后是没有宿主输入的
  // init，流里不再有 user 行，提示词也不出现。
  test('a scheduler fire marked on the command lifecycle is scheduled turn input', async () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'high' }) as any
    const scheduled: any[] = []
    const consumed: any[] = []
    proc.on('scheduled_turn_input', (event: any) => scheduled.push(event))
    proc.on('user_input_consumed', (event: any) => consumed.push(event))
    const lifecycle = (command_uuid: string, state: string, extra: any = {}) =>
      proc.handleMessage({ type: 'command_lifecycle', command_uuid, state, ...extra })

    // 还在排队的触发、普通命令、没开始就被移出队列的触发（只有终态、不带来源）都不是定时轮的开始。
    lifecycle('queued-fire', 'queued', { wakeup_source: 'schedule_wakeup' })
    lifecycle('plain', 'started')
    lifecycle('dropped-fire', 'cancelled')
    expect(scheduled).toEqual([])
    expect(await proc.steerUserText('too early', [], 'extra-0', 'scheduled_wakeup')).toBe(false)

    lifecycle('fire-1', 'started', { wakeup_source: 'schedule_wakeup' })
    expect(scheduled).toEqual([{ text: '', promptId: 'fire-1' }])
    // 定时轮已经开始：这时来的追加消息可以直接送进这一轮。
    expect(await proc.steerUserText('late guidance', [], 'extra-1', 'scheduled_wakeup')).toBe(true)
    lifecycle('fire-1', 'completed')
    // 动态 /loop 的 ScheduleWakeup 用另一个来源值。
    lifecycle('fire-2', 'started', { wakeup_source: 'loop_wakeup', scheduled_for: '2026-01-01T00:00:00Z' })
    expect(scheduled).toEqual([{ text: '', promptId: 'fire-1' }, { text: '', promptId: 'fire-2' }])
    // 定时触发不是宿主提交的追加消息，不产生“已消费”回执。
    expect(consumed).toEqual([])
    await proc.kill()
  })

  test('marks subagent assistant text with its parent and never promotes its UUID to the main checkpoint', () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    const texts: any[] = []
    const stops: any[] = []
    proc.on('assistant_text', (event: any) => texts.push(event))
    proc.on('assistant_block_stop', (event: any) => stops.push(event))

    proc.handleMessage({
      type: 'assistant',
      uuid: 'assistant-child',
      parent_tool_use_id: 'task-main-1',
      message: {
        model: 'opus',
        content: [{ type: 'text', text: '子 Agent 的阶段性独白' }],
      },
    })

    expect(texts).toEqual([{
      uuid: 'assistant-child',
      text: '子 Agent 的阶段性独白',
      parentToolUseId: 'task-main-1',
    }])
    expect(stops).toEqual([{
      index: 'assistant-child',
      parentToolUseId: 'task-main-1',
    }])
    expect(proc.lastAssistantUuid).toBeNull()

    proc.handleMessage({
      type: 'assistant',
      uuid: 'assistant-main',
      message: {
        model: 'opus',
        content: [{ type: 'text', text: '主 Agent 正文' }],
      },
    })

    expect(texts.at(-1)).toEqual({
      uuid: 'assistant-main',
      text: '主 Agent 正文',
      parentToolUseId: null,
    })
    expect(stops.at(-1)).toEqual({
      index: 'assistant-main',
      parentToolUseId: null,
    })
    expect(proc.lastAssistantUuid).toBe('assistant-main')
  })

  test('forwarded child text cannot advance the main checkpoint, expose thinking or start a scheduled turn', () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    const texts: unknown[] = []
    const wakes: unknown[] = []
    proc.on('assistant_text', (event: unknown) => texts.push(event))
    proc.on('scheduled_turn_input', (event: unknown) => wakes.push(event))
    proc.handleMessage({ type: 'assistant', uuid: 'main', message: { model: 'claude-opus-5-5', content: [] } })
    proc.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'worker', tool_use_id: 'spawn',
      task_type: 'local_agent', description: '核对' })
    proc.handleMessage({ type: 'assistant', uuid: 'child', agent_id: 'worker', thinking_display: 'updates',
      message: { model: 'claude-sonnet-5-5', content: [
        { type: 'thinking', thinking: '' }, { type: 'thinking', thinking: '不显示' }, { type: 'text', text: '仅详情可见' },
      ] } })
    proc.handleMessage({ type: 'user', agent_id: 'worker', isMeta: true, promptSource: 'sdk', message: { content: '子代理输入' } })
    proc.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'worker', tool_use_id: 'resume',
      task_type: 'local_agent', description: '继续' })
    proc.handleMessage({ type: 'assistant', uuid: 'late', agent_id: 'worker', parent_tool_use_id: 'spawn',
      message: { content: [{ type: 'text', text: '上轮迟到消息' }] } })
    expect(texts).toEqual([{ uuid: 'child', parentToolUseId: 'spawn', text: '仅详情可见' }])
    expect(proc.lastAssistantUuid).toBe('main')
    expect(wakes).toEqual([])
  })

  test('uses session_state_changed running as turn start boundary', () => {
    const proc = new ClaudeAgentProcess({
      workDir: '/tmp',
      effort: 'high',
    }) as any
    const inits: any[] = []
    const started: any[] = []
    proc.on('init', (event: any) => inits.push(event))
    proc.on('turn_started', (event: any) => started.push(event))

    proc.handleMessage({
      type: 'system',
      subtype: 'init',
      uuid: 'init-1',
      session_id: 'claude-session-1',
      model: 'sonnet',
    })
    expect(inits).toHaveLength(1)
    expect(started).toEqual([])

    proc.handleMessage({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'running',
      uuid: 'turn-1',
      session_id: 'claude-session-1',
    })
    proc.handleMessage({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'requires_action',
      uuid: 'turn-1-permission',
      session_id: 'claude-session-1',
    })
    proc.handleMessage({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'running',
      uuid: 'turn-1-resumed',
      session_id: 'claude-session-1',
    })
    expect(started).toEqual([{ turn_id: 'turn-1', thread_id: 'claude-session-1' }])

    proc.handleMessage({
      type: 'result',
      subtype: 'success',
      uuid: 'result-1',
      session_id: 'claude-session-1',
      is_error: false,
      duration_ms: 10,
      num_turns: 1,
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
    })
    proc.handleMessage({
      type: 'system',
      subtype: 'session_state_changed',
      state: 'running',
      uuid: 'turn-2',
      session_id: 'claude-session-1',
    })
    expect(started).toEqual([
      { turn_id: 'turn-1', thread_id: 'claude-session-1' },
      { turn_id: 'turn-2', thread_id: 'claude-session-1' },
    ])
  })

  test('emits a turn-local Claude checkpoint and clears it at the next turn boundary', () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    const results: any[] = []
    proc.on('result', (event: any) => results.push(event))
    proc.handleMessage({
      type: 'system', subtype: 'session_state_changed', state: 'running',
      uuid: 'turn-1', session_id: 'claude-session-1',
    })
    proc.handleMessage({
      type: 'assistant', uuid: 'assistant-1',
      message: { model: 'opus', content: [{ type: 'text', text: 'done' }] },
    })
    proc.handleMessage({
      type: 'result', subtype: 'success', session_id: 'claude-session-1',
      is_error: false, duration_ms: 1, usage: {}, modelUsage: {},
    })
    expect(results[0].checkpoint).toEqual({
      provider: 'claude', kind: 'assistant-message', id: 'assistant-1',
      source: { provider: 'claude', sessionId: 'claude-session-1', cwd: '/tmp' },
    })

    proc.handleMessage({
      type: 'system', subtype: 'session_state_changed', state: 'running',
      uuid: 'turn-2', session_id: 'claude-session-1',
    })
    expect(proc.lastAssistantUuid).toBeNull()
    proc.handleMessage({
      type: 'result', subtype: 'error', session_id: 'claude-session-1',
      is_error: true, duration_ms: 1, usage: {}, modelUsage: {},
    })
    expect(results[1].checkpoint).toBeNull()
  })

  test('routes AskUserQuestion through canUseTool permission flow', async () => {
    const proc = new ClaudeAgentProcess({
      workDir: '/tmp',
      effort: 'high',
    }) as any
    const toolUses: any[] = []
    const permissions: any[] = []
    proc.on('tool_use', (event: any) => toolUses.push(event))
    proc.on('can_use_tool', (event: any) => {
      permissions.push(event)
      proc.sendPermissionResponse(event.request_id, 'allow', {
        updatedInput: {
          ...event.input,
          answers: { 'Pick one?': 'A' },
        },
      })
    })

    const abortController = new AbortController()
    const resultPromise = proc.canUseTool(
      'AskUserQuestion',
      { question: 'Pick one?', options: ['A', 'B'] },
      { signal: abortController.signal, toolUseID: 'tool_dialog_1' },
    )

    expect(toolUses).toEqual([{
      id: 'tool_dialog_1',
      name: 'AskUserQuestion',
      input: {
        question: 'Pick one?',
        options: ['A', 'B'],
        questions: [{
          question: 'Pick one?',
          options: [{ label: 'A' }, { label: 'B' }],
        }],
      },
      parentToolUseId: null,
    }])
    expect(permissions).toHaveLength(1)
    expect(permissions[0].tool_name).toBe('AskUserQuestion')
    expect(permissions[0].tool_use_id).toBe('tool_dialog_1')

    await expect(resultPromise).resolves.toEqual({
      behavior: 'allow',
      updatedInput: {
        question: 'Pick one?',
        options: ['A', 'B'],
        questions: [{
          question: 'Pick one?',
          options: [{ label: 'A' }, { label: 'B' }],
        }],
        answers: { 'Pick one?': 'A' },
      },
    })
  })

  test('canUseTool auto-allows non-AskUserQuestion tools (replicates bypass)', async () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    const toolUses: any[] = []
    const permissions: any[] = []
    proc.on('tool_use', (event: any) => toolUses.push(event))
    proc.on('can_use_tool', (event: any) => permissions.push(event))
    const ac = new AbortController()
    const result = await proc.canUseTool(
      'Bash',
      { command: 'echo hi' },
      { signal: ac.signal, toolUseID: 'call_bash_1' },
    )
    // allow 分支 updatedInput 运行时必填(SDK Zod),回传原 input=不改
    expect(result).toEqual({ behavior: 'allow', updatedInput: { command: 'echo hi' } })
    // 非 AskUserQuestion 不走卡片机器:不发 tool_use、不发 can_use_tool
    expect(toolUses).toEqual([])
    expect(permissions).toEqual([])
  })

  test('bridges provider server tools and suppresses scaffold text', () => {
    const proc = new ClaudeAgentProcess({
      workDir: '/tmp',
      effort: 'high',
    }) as any
    const events: Array<[string, any]> = []
    proc.on('assistant_text', (event: any) => events.push(['assistant_text', event]))
    proc.on('tool_use', (event: any) => events.push(['tool_use', event]))
    proc.on('tool_result', (event: any) => events.push(['tool_result', event]))

    proc.handleMessage({
      type: 'assistant',
      uuid: 'assistant-intro',
      message: {
        model: 'opus',
        content: [{ type: 'text', text: '我用视觉分析工具来看这两张图。' }],
      },
    })
    proc.handleMessage({
      type: 'assistant',
      uuid: 'assistant-server-tool-scaffold',
      message: {
        model: 'opus',
        content: [{
          type: 'text',
          text: '**🌐 Z.ai Built-in Tool: analyze_image**\n\n**Input:**\n```json\n{"imageSource":"https://signed.example/img","prompt":"识别截图内容"}\n```',
        }],
      },
    })
    proc.handleMessage({
      type: 'assistant',
      uuid: 'assistant-server-tool-use',
      message: {
        model: 'opus',
        content: [{
          type: 'server_tool_use',
          id: 'call_image_1',
          name: 'analyze_image',
          input: {},
        }],
      },
    })
    proc.handleMessage({
      type: 'assistant',
      uuid: 'assistant-server-tool-output-scaffold',
      message: {
        model: 'opus',
        content: [{
          type: 'text',
          text: '**Output:**\n**analyze_image_result_summary:** [{"text":"完整识图结果"}]',
        }],
      },
    })
    proc.handleMessage({
      type: 'assistant',
      uuid: 'assistant-server-tool-result',
      message: {
        model: 'opus',
        content: [{
          type: 'tool_result',
          tool_use_id: 'call_image_1',
          content: '["完整识图结果"]',
        }],
      },
    })

    expect(events).toEqual([
      ['assistant_text', {
        uuid: 'assistant-intro',
        text: '我用视觉分析工具来看这两张图。',
        parentToolUseId: null,
      }],
      ['tool_use', {
        id: 'call_image_1',
        name: 'server_tool:analyze_image',
        input: {
          tool: 'analyze_image',
          input: {
            imageSource: 'https://signed.example/img',
            prompt: '识别截图内容',
          },
        },
        parentToolUseId: null,
      }],
      ['tool_result', {
        tool_use_id: 'call_image_1',
        content: '完整识图结果',
        is_error: false,
        parentToolUseId: null,
      }],
    ])
  })
})

describe('Claude token accounting', () => {
  test('SDK cache creation can be split by TTL, while the aggregate and thinking are never added twice', () => {
    const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high' }) as any
    proc.handleMessage({
      type: 'result', subtype: 'success', uuid: 'example', session_id: 'example', is_error: false,
      duration_ms: 100, num_turns: 1,
      usage: { input_tokens: 50, cache_read_input_tokens: 200, output_tokens: 40,
        cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 20 },
        output_tokens_details: { thinking_tokens: 7 } },
      modelUsage: { model: { inputTokens: 50, cacheReadInputTokens: 200, outputTokens: 40, thinkingTokens: 7,
        cacheCreationInputTokens: 50, cacheCreationEphemeral5mInputTokens: 30, cacheCreationEphemeral1hInputTokens: 20 } },
    })
    const expected = { input_tokens: 50, cache_read_input_tokens: 200, output_tokens: 40,
      cache_creation_input_tokens: 50, reasoning_output_tokens: 7, total_tokens: 340 }
    expect(proc.lastResult.usage).toMatchObject(expected)
    expect(proc.lastTotalUsage).toMatchObject(expected)
  })

  test('accumulates per-result usage when modelUsage totals are absent', () => {
    const proc = new ClaudeAgentProcess({
      workDir: '/tmp',
      effort: 'high',
    }) as any
    const usageEvents: any[] = []
    proc.on('token_usage', (event: any) => usageEvents.push(event))

    proc.handleMessage({
      type: 'result',
      subtype: 'success',
      uuid: 'result-1',
      session_id: 'claude-session-1',
      is_error: false,
      duration_ms: 10,
      num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 2 },
      modelUsage: {},
    })
    proc.handleMessage({
      type: 'result',
      subtype: 'success',
      uuid: 'result-2',
      session_id: 'claude-session-1',
      is_error: false,
      duration_ms: 12,
      num_turns: 1,
      usage: {
        input_tokens: 7,
        output_tokens: 1,
        cache_creation_input_tokens: 1,
        cache_read_input_tokens: 3,
      },
      modelUsage: {},
    })

    expect(usageEvents).toHaveLength(2)
    expect(usageEvents[0].usage).toEqual({
      input_tokens: 10,
      output_tokens: 2,
      total_tokens: 12,
    })
    expect(usageEvents[0].totalUsage).toEqual({
      input_tokens: 10,
      output_tokens: 2,
      total_tokens: 12,
    })
    expect(usageEvents[1].usage).toEqual({
      input_tokens: 7,
      output_tokens: 1,
      cache_creation_input_tokens: 1,
      cache_read_input_tokens: 3,
      total_tokens: 12,
    })
    expect(usageEvents[1].totalUsage).toEqual({
      input_tokens: 17,
      output_tokens: 3,
      cache_creation_input_tokens: 1,
      cache_read_input_tokens: 3,
      total_tokens: 24,
    })
    expect(proc.lastTotalUsage).toEqual(usageEvents[1].totalUsage)
  })

  test('parses camelCase per-result usage fields', () => {
    const proc = new ClaudeAgentProcess({
      workDir: '/tmp',
      effort: 'high',
    }) as any
    const usageEvents: any[] = []
    proc.on('token_usage', (event: any) => usageEvents.push(event))

    proc.handleMessage({
      type: 'result',
      subtype: 'success',
      uuid: 'result-camel-usage',
      session_id: 'claude-session-1',
      is_error: false,
      duration_ms: 10,
      num_turns: 1,
      usage: {
        inputTokens: 10,
        outputTokens: 2,
        cacheCreationInputTokens: 1,
        cacheReadInputTokens: 3,
      },
      modelUsage: {},
    })

    expect(usageEvents).toHaveLength(1)
    expect(usageEvents[0].usage).toEqual({
      input_tokens: 10,
      output_tokens: 2,
      cache_creation_input_tokens: 1,
      cache_read_input_tokens: 3,
      total_tokens: 16,
    })
    expect(usageEvents[0].totalUsage).toEqual({
      input_tokens: 10,
      output_tokens: 2,
      cache_creation_input_tokens: 1,
      cache_read_input_tokens: 3,
      total_tokens: 16,
    })
  })

  test('uses modelUsage as authoritative cumulative totals when present', () => {
    const proc = new ClaudeAgentProcess({
      workDir: '/tmp',
      effort: 'high',
    }) as any
    const usageEvents: any[] = []
    proc.on('token_usage', (event: any) => usageEvents.push(event))

    proc.handleMessage({
      type: 'result',
      subtype: 'success',
      uuid: 'result-1',
      session_id: 'claude-session-1',
      is_error: false,
      duration_ms: 10,
      num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 2 },
      modelUsage: {
        opus: {
          inputTokens: 100,
          outputTokens: 20,
          cacheCreationInputTokens: 5,
          cacheReadInputTokens: 30,
          contextWindow: 200000,
          costUSD: 0.25,
        },
      },
    })
    expect(proc.lastResult.cost_usd).toBeNull()
    expect(proc.lastResult.cost_delta_usd).toBeNull()
    proc.handleMessage({
      type: 'result',
      subtype: 'success',
      uuid: 'result-2',
      session_id: 'claude-session-1',
      is_error: false,
      duration_ms: 12,
      num_turns: 1,
      usage: { input_tokens: 4, output_tokens: 1 },
      modelUsage: {
        glm: {
          input_tokens: 130,
          output_tokens: 25,
          cache_creation_input_tokens: 8,
          cache_read_input_tokens: 40,
          context_window: 258000,
          cost_usd: 0.31,
        },
      },
    })

    expect(usageEvents[0].usage).toEqual({
      input_tokens: 10,
      output_tokens: 2,
      total_tokens: 12,
    })
    expect(usageEvents[0].totalUsage).toEqual({
      input_tokens: 100,
      output_tokens: 20,
      reasoning_output_tokens: 0,
      cache_creation_input_tokens: 5,
      cache_read_input_tokens: 30,
      total_tokens: 155,
    })
    expect(usageEvents[0].contextWindow).toBe(200000)

    expect(usageEvents[1].usage).toEqual({
      input_tokens: 4,
      output_tokens: 1,
      total_tokens: 5,
    })
    expect(usageEvents[1].totalUsage).toEqual({
      input_tokens: 130,
      output_tokens: 25,
      reasoning_output_tokens: 0,
      cache_creation_input_tokens: 8,
      cache_read_input_tokens: 40,
      total_tokens: 203,
    })
    expect(usageEvents[1].contextWindow).toBe(258000)
    // 占用从 transcript 读 per-call usage,test 环境无 transcript → null(MISS)。
    // (result.usage 是 turn 聚合、modelUsage 是 session 累计,都不代表当前上下文)
    expect(proc.lastContextTokens).toBeNull()
    expect(proc.lastResult.cost_usd).toBeNull()
    expect(proc.lastResult.cost_delta_usd).toBeNull()
  })

  test('uses model_usage alias as authoritative cumulative totals when present', () => {
    const proc = new ClaudeAgentProcess({
      workDir: '/tmp',
      effort: 'high',
    }) as any
    const usageEvents: any[] = []
    proc.on('token_usage', (event: any) => usageEvents.push(event))

    proc.handleMessage({
      type: 'result',
      subtype: 'success',
      uuid: 'result-snake-model-usage',
      session_id: 'claude-session-1',
      is_error: false,
      duration_ms: 10,
      num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 2 },
      model_usage: {
        opus: {
          inputTokens: 100,
          outputTokens: 20,
          cacheCreationInputTokens: 5,
          cacheReadInputTokens: 30,
          contextWindow: 200000,
          costUSD: 0.25,
        },
      },
    })

    expect(usageEvents).toHaveLength(1)
    expect(usageEvents[0].usage).toEqual({
      input_tokens: 10,
      output_tokens: 2,
      total_tokens: 12,
    })
    expect(usageEvents[0].totalUsage).toEqual({
      input_tokens: 100,
      output_tokens: 20,
      reasoning_output_tokens: 0,
      cache_creation_input_tokens: 5,
      cache_read_input_tokens: 30,
      total_tokens: 155,
    })
    expect(usageEvents[0].contextWindow).toBe(200000)
    expect(proc.lastResult.cost_usd).toBeNull()
    expect(proc.lastResult.cost_delta_usd).toBeNull()
  })

  test('single SDK context-window report becomes the locked denominator', () => {
    // 优先采用 SDK 当前明确上报的窗口。
    const proc = new ClaudeAgentProcess({
      workDir: '/tmp',
      effort: 'high',
      model: 'claude:glm',
    }) as any
    const usageEvents: any[] = []
    proc.on('token_usage', (event: any) => usageEvents.push(event))

    proc.handleMessage({
      type: 'result',
      subtype: 'success',
      uuid: 'result-glm-sdk-window',
      session_id: 'claude-session-1',
      is_error: false,
      duration_ms: 10,
      num_turns: 1,
      usage: { input_tokens: 87_000, output_tokens: 700 },
      modelUsage: {
        opus: {
          inputTokens: 87_000,
          outputTokens: 700,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          contextWindow: 100_000,
        },
      },
    })

    expect(usageEvents).toHaveLength(1)
    // SDK 实测 100K 优先于 profile 声明的 1M
    expect(usageEvents[0].contextWindow).toBe(100_000)
    expect(proc.lastContextWindow).toBe(100_000)
    // 占用从 transcript 读 per-call usage,test 无 transcript → null
    expect(proc.lastContextTokens).toBeNull()
  })

  test('context window follows fresh reports even when capacity decreases', () => {
    // 新上报的窗口无论变大还是变小，都不能被历史缓存覆盖。
    const proc = new ClaudeAgentProcess({
      workDir: '/tmp',
      effort: 'high',
      model: 'claude:glm',
    }) as any
    const events: any[] = []
    proc.on('token_usage', (e: any) => events.push(e))

    const result = (ctx: number) => proc.handleMessage({
      type: 'result',
      subtype: 'success',
      uuid: `r-${ctx}`,
      session_id: 'claude-session-1',
      is_error: false,
      duration_ms: 1,
      num_turns: 1,
      usage: { input_tokens: 1000, output_tokens: 10 },
      modelUsage: { opus: { inputTokens: 1000, outputTokens: 10, contextWindow: ctx } },
    })

    result(200_000)
    expect(events).toHaveLength(1)
    expect(proc.lastContextWindow).toBe(200_000)
    expect(events[0].contextWindow).toBe(200_000)
    result(1_000_000)
    expect(proc.lastContextWindow).toBe(1_000_000) // 升到真实窗口
    expect(events[1].contextWindow).toBe(1_000_000)
    result(200_000)
    expect(proc.lastContextWindow).toBe(200_000)
    expect(events[2].contextWindow).toBe(200_000)
    result(258_000)
    expect(proc.lastContextWindow).toBe(258_000)
  })

  test('fresh context windows update their route without crossing sources', () => {
    // 同路由新的 SDK 上报可更新缓存，不同来源与路由仍然隔离。
    const proc1 = new ClaudeAgentProcess({
      workDir: '/tmp', effort: 'high', model: 'claude:glm', tokenSourceId: 'glm',
    }) as any
    proc1.handleMessage({
      type: 'result', subtype: 'success', uuid: 'r-global-1', session_id: 's1',
      is_error: false, duration_ms: 1, num_turns: 1,
      usage: { input_tokens: 1000, output_tokens: 10 },
      modelUsage: { opus: { inputTokens: 1000, outputTokens: 10, contextWindow: 1_000_000 } },
    })
    expect(proc1.lastContextWindow).toBe(1_000_000)

    // 同路由的新实例收到更小的明确数值，应采用该值。
    const proc2 = new ClaudeAgentProcess({
      workDir: '/tmp', effort: 'high', model: 'claude:glm', tokenSourceId: 'glm',
    }) as any
    proc2.handleMessage({
      type: 'result', subtype: 'success', uuid: 'r-global-2', session_id: 's2',
      is_error: false, duration_ms: 1, num_turns: 1,
      usage: { input_tokens: 1000, output_tokens: 10 },
      modelUsage: { opus: { inputTokens: 1000, outputTokens: 10, contextWindow: 200_000 } },
    })
    expect(proc2.lastContextWindow).toBe(200_000)

    // 不同路由不串扰:default 路由的探测独立于 glm 路由
    const proc3 = new ClaudeAgentProcess({
      workDir: '/tmp', effort: 'high', model: 'claude:default',
    }) as any
    proc3.handleMessage({
      type: 'result', subtype: 'success', uuid: 'r-global-3', session_id: 's3',
      is_error: false, duration_ms: 1, num_turns: 1,
      usage: { input_tokens: 1000, output_tokens: 10 },
      modelUsage: { opus: { inputTokens: 1000, outputTokens: 10, contextWindow: 200_000 } },
    })
    expect(proc3.lastContextWindow).toBe(200_000) // default 路由独立, 200K

    const proc4 = new ClaudeAgentProcess({
      workDir: '/tmp', effort: 'high', model: 'claude:glm', tokenSourceId: 'deepseek',
    }) as any
    proc4.handleMessage({
      type: 'result', subtype: 'success', uuid: 'r-global-4', session_id: 's4',
      is_error: false, duration_ms: 1, num_turns: 1,
      usage: { input_tokens: 1000, output_tokens: 10 },
      modelUsage: { opus: { inputTokens: 1000, outputTokens: 10, contextWindow: 200_000 } },
    })
    expect(proc4.lastContextWindow).toBe(200_000) // 同 model slug、不同 source 不串扰
  })

  test('context errors preserve the observed window and expose the actual SDK error list', async () => {
    const { observedContextWindow } = await import('./context-window-observe')
    const proc = new ClaudeAgentProcess({
      workDir: '/tmp', effort: 'high', model: 'audit-window[1m]', tokenSourceId: 'audit-window-source',
    }) as any
    const results: any[] = []
    proc.on('result', (result: any) => results.push(result))
    proc.handleMessage({
      type: 'result', subtype: 'success', session_id: 'window-session', is_error: false,
      modelUsage: { 'audit-window[1m]': { inputTokens: 100, outputTokens: 10, contextWindow: 1_000_000 } },
    })
    proc.handleMessage({
      type: 'result', subtype: 'error_during_execution', session_id: 'window-session', is_error: true,
      result: 'prompt is too long', errors: ['Request exceeds the context window', 'Reduce this request'],
      modelUsage: {},
    })
    expect(observedContextWindow('audit-window-source', 'audit-window')).toBe(1_000_000)
    expect(proc.opts.model).toBe('audit-window[1m]')
    expect(results.at(-1)).toMatchObject({
      is_error: true, error: 'Request exceeds the context window\nReduce this request',
    })
  })

  test('context window stays null when SDK does not report one', () => {
    // SDK 没上报 contextWindow → null,不为它兜底假窗口(no fallback)。
    const proc = new ClaudeAgentProcess({
      workDir: '/tmp',
      effort: 'high',
      model: 'claude:glm',
    }) as any
    const usageEvents: any[] = []
    proc.on('token_usage', (event: any) => usageEvents.push(event))

    proc.handleMessage({
      type: 'result',
      subtype: 'success',
      uuid: 'result-glm-no-sdk-window',
      session_id: 'claude-session-1',
      is_error: false,
      duration_ms: 10,
      num_turns: 1,
      usage: { input_tokens: 87_000, output_tokens: 700 },
      modelUsage: {
        opus: {
          inputTokens: 87_000,
          outputTokens: 700,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
        },
      },
    })

    expect(usageEvents).toHaveLength(1)
    expect(usageEvents[0].contextWindow).toBeNull()
    expect(proc.lastContextWindow).toBeNull()
  })
})

describe('Claude transcript context tokens', () => {
  test('claudeTranscriptPath encodes cwd slashes to dashes', () => {
    const p = claudeTranscriptPath('/home/leviyuan/feishu', 'sid-1')
    expect(p.endsWith('projects/-home-leviyuan-feishu/sid-1.jsonl')).toBe(true)
  })

  test('history lookup canonicalizes a cwd alias and honors an explicit account directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'claude-history-path-'))
    try {
      const work = join(root, 'work'), alias = join(root, 'alias')
      mkdirSync(work)
      symlinkSync(work, alias, 'junction')
      const options = { configDir: join(root, 'account-B'), projectDirName: '' }
      expect(claudeTranscriptPath(alias, 'sid', options)).toBe(claudeTranscriptPath(realpathSync(work), 'sid', options))
      expect(claudeTranscriptDir(work, options).startsWith(options.configDir)).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  test.skipIf(process.platform === 'win32')('long native project names retain the exact native signed-hash suffix', () => {
    const cwd = '/home/user/' + 'segment-'.repeat(40) + 'repo'
    const dir = claudeTranscriptDir(cwd, { configDir: '/isolated/claude', projectDirName: '' })
    expect(dir).toBe('/isolated/claude/projects/' + cwd.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200) + '-aq3j7p')
  })

  test('native project-name overrides are restricted to valid names and an explicit config directory', () => {
    const cwd = join(tmpdir(), 'history-project')
    expect(claudeTranscriptDir(cwd, { configDir: '/isolated/claude', projectDirName: 'named-project' })).toBe(join('/isolated/claude/projects', 'named-project'))
    const fallback = claudeTranscriptDir(cwd, { configDir: '/isolated/claude', projectDirName: '' })
    for (const projectDirName of ['../outside', 'CON', 'x'.repeat(65)]) {
      expect(claudeTranscriptDir(cwd, { configDir: '/isolated/claude', projectDirName })).toBe(fallback)
    }
    expect(claudeTranscriptDir(cwd, { configDir: '', projectDirName: 'ignored' })).toBe(claudeTranscriptDir(cwd, { configDir: '', projectDirName: '' }))
  })

  test('readLastCallUsageFromTranscript returns the last assistant per-call usage', () => {
    const tmp = join(tmpdir(), `lodestar-t-${Date.now()}.jsonl`)
    writeFileSync(tmp, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 100, cache_read_input_tokens: 200, cache_creation_input_tokens: 50 } } }),
      JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 30, cache_read_input_tokens: 41728, cache_creation_input_tokens: 0 } } }),
    ].join('\n'))
    // 取最后一条 assistant 的 per-call usage(transcript finalize 后的真实值,
    // = session 当前上下文,与 omc hud context_window.current_usage 同口径)
    expect(readLastCallUsageFromTranscript(tmp)).toEqual({ input_tokens: 30, cache_read_input_tokens: 41728, cache_creation_input_tokens: 0 })
    unlinkSync(tmp)
  })

  test('readLastCallUsageFromTranscript returns null when file missing', () => {
    expect(readLastCallUsageFromTranscript(join(tmpdir(), 'lodestar-no-such.jsonl'))).toBeNull()
  })

  test('readLastCallUsageFromTranscript reads backwards in blocks and matches a whole-file scan', () => {
    // Reference: the former implementation, which loaded and split the entire transcript.
    const reference = (content: string) => {
      const lines = content.split('\n')
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const usage = JSON.parse(lines[i]!.trim())?.message?.usage
          if (JSON.parse(lines[i]!.trim()).type !== 'assistant' || !usage) continue
          if ((usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0) > 0) return usage
        } catch { /* blank or malformed line */ }
      }
      return null
    }
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-transcript-tail-'))
    const file = join(dir, 'transcript.jsonl')
    let seed = 20261113
    const random = (limit: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % limit
    const line = (): string => {
      switch (random(6)) {
        case 0: return JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 1 + random(900), cache_read_input_tokens: random(5000), output_tokens: random(40) } } })
        case 1: return JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } } })
        case 2: return JSON.stringify({ type: 'user', message: { role: 'user', content: '多字节内容🚀'.repeat(random(40)) } })
        case 3: return '{"type":"assistant","message":{"usage":{"input_tokens":7' // torn write
        case 4: return ''
        default: return JSON.stringify({ type: 'last-prompt', lastPrompt: '结尾提示' })
      }
    }
    try {
      for (let round = 0; round < 60; round++) {
        const content = Array.from({ length: random(14) }, line).join('\n') + (random(2) ? '\n' : '')
        writeFileSync(file, content)
        // Blocks smaller than a line, cutting through multi-byte characters, up to one read.
        for (const block of [1, 2, 3, 7, 16, 64, 257, 4096, 256 * 1024]) {
          expect(readLastCallUsageFromTranscript(file, block)).toEqual(reference(content))
        }
      }
      // The match can lie far before the tail block, behind a line longer than a block.
      const usage = { input_tokens: 5, cache_read_input_tokens: 9 }
      writeFileSync(file, [
        JSON.stringify({ type: 'assistant', message: { usage } }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: '结果'.repeat(300_000) } }),
        JSON.stringify({ type: 'last-prompt', lastPrompt: 'x' }), '',
      ].join('\n'))
      expect(readLastCallUsageFromTranscript(file)).toEqual(usage)
      writeFileSync(file, '')
      expect(readLastCallUsageFromTranscript(file)).toBeNull()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('Claude project profile overrides', () => {
  test('settingSourcesFromProfile falls back to project+local when absent (排除 user: settings.json env 段不覆盖 token source spawnEnv)', () => {
    expect(settingSourcesFromProfile(undefined)).toEqual(['project', 'local'])
    expect(settingSourcesFromProfile({})).toEqual(['project', 'local'])
  })

  test('settingSourcesFromProfile splits and trims comma-separated sources', () => {
    expect(settingSourcesFromProfile({ settingSources: 'project' })).toEqual(['project'])
    expect(settingSourcesFromProfile({ settingSources: 'user, project' })).toEqual(['user', 'project'])
  })

  test('settingSourcesFromProfile falls back to project+local when only blanks given', () => {
    expect(settingSourcesFromProfile({ settingSources: '' })).toEqual(['project', 'local'])
    expect(settingSourcesFromProfile({ settingSources: ' , ' })).toEqual(['project', 'local'])
  })

  test('toolsFromProfile falls back to claude_code preset when absent', () => {
    expect(toolsFromProfile(undefined)).toEqual({ type: 'preset', preset: 'claude_code' })
    expect(toolsFromProfile({})).toEqual({ type: 'preset', preset: 'claude_code' })
  })

  test('toolsFromProfile splits comma-separated built-in tool names', () => {
    expect(toolsFromProfile({ tools: 'Read,Write,Edit,Bash,Glob,Grep' })).toEqual([
      'Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep',
    ])
  })

  test('toolsFromProfile falls back when only blanks given', () => {
    expect(toolsFromProfile({ tools: '' })).toEqual({ type: 'preset', preset: 'claude_code' })
    expect(toolsFromProfile({ tools: ' , ' })).toEqual({ type: 'preset', preset: 'claude_code' })
  })

  test('readProjectMcpServers reads <workDir>/.mcp.json mcpServers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-mcp-'))
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({
      mcpServers: { evolving: { command: '/bin/evolving', args: ['mcp-notify'] } },
    }))
    expect(readProjectMcpServers(dir)).toEqual({
      evolving: { command: '/bin/evolving', args: ['mcp-notify'] },
    })
  })

  test('readProjectMcpServers returns undefined when .mcp.json missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-mcp-'))
    expect(readProjectMcpServers(dir)).toBeUndefined()
  })

  test('readProjectMcpServers rejects malformed json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-mcp-'))
    writeFileSync(join(dir, '.mcp.json'), '{ not json')
    try { expect(() => readProjectMcpServers(dir)).toThrow('project .mcp.json parse failed') }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('readProjectMcpServers rejects missing and non-object mcpServers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-mcp-'))
    try {
      for (const value of [{ foo: 'bar' }, { mcpServers: [] }, { mcpServers: null }, null]) {
        writeFileSync(join(dir, '.mcp.json'), JSON.stringify(value))
        expect(() => readProjectMcpServers(dir)).toThrow('no valid mcpServers object')
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('readProjectMcpServers exposes filesystem errors instead of omitting configured tools', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-mcp-'))
    mkdirSync(join(dir, '.mcp.json'))
    try { expect(() => readProjectMcpServers(dir)).toThrow('project .mcp.json not readable') }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('invalid project MCP configuration fails initialization before the SDK starts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-mcp-'))
    writeFileSync(join(dir, '.mcp.json'), '{ not json')
    const sdk = spyOn(agentUpdates, 'loadClaudeSdk')
    const proc = new ClaudeAgentProcess({ workDir: dir, effort: 'high' })
    const errors: Error[] = []
    const exits: unknown[] = []
    proc.on('error', error => errors.push(error))
    proc.on('exit', event => exits.push(event))
    try {
      await expect(proc.listModels()).rejects.toThrow('project .mcp.json parse failed')
      expect(sdk).not.toHaveBeenCalled()
      expect(errors).toHaveLength(1)
      expect(exits).toEqual([{ code: 1, signal: null, expected: false }])
      expect(proc.isAlive()).toBe(false)
    } finally {
      sdk.mockRestore()
      await proc.kill()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})


describe('Claude message dispatch isolation', () => {
  test('a throwing host listener does not end the Claude turn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'claude-dispatch-'))
    const logged = spyOn(logModule, 'logError').mockImplementation(() => {})
    const spy = spyOn(agentUpdates, 'loadClaudeSdk').mockResolvedValue({
      query() {
        let finish!: () => void
        const ended = new Promise<void>(resolve => { finish = resolve })
        return {
          accountInfo: async () => ({ subscriptionType: 'max' }),
          supportedModels: async () => [],
          close() { finish() },
          async *[Symbol.asyncIterator]() {
            yield { type: 'system', subtype: 'init', session_id: 'dispatch-session' }
            yield { type: 'assistant', session_id: 'dispatch-session', uuid: 'dispatch-1',
              message: { model: 'claude-sonnet-4-5-20250929', content: [{ type: 'text', text: 'proof' }] } }
            yield { type: 'result', subtype: 'success', session_id: 'dispatch-session',
              usage: { input_tokens: 3, output_tokens: 1 }, duration_ms: 5, num_turns: 1 }
            await ended
          },
        }
      },
    } as any)
    const proc = new ClaudeAgentProcess({ workDir: root, effort: 'max' })
    const errors: Error[] = []
    proc.on('error', error => errors.push(error))
    // A card/render bug in one streamed event used to look like an SDK failure
    // and end a healthy process; Codex contains the same class of exception.
    proc.on('assistant_text', () => { throw new Error('card render bug') })
    const result = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('result was never emitted')), 5_000)
      proc.once('result', value => { clearTimeout(timer); resolve(value) })
    })
    try {
      await proc.initializationPromise()
      expect(await result).toMatchObject({ is_error: false })
      expect(errors).toEqual([])
      expect(proc.isAlive()).toBe(true)
    } finally {
      await proc.kill().catch(() => {})
      spy.mockRestore()
      logged.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('a throwing token_usage listener still lets the same result message end the turn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'claude-dispatch-'))
    const logged = spyOn(logModule, 'logError').mockImplementation(() => {})
    const spy = spyOn(agentUpdates, 'loadClaudeSdk').mockResolvedValue({
      query() {
        let finish!: () => void
        const ended = new Promise<void>(resolve => { finish = resolve })
        return {
          accountInfo: async () => ({ subscriptionType: 'max' }),
          supportedModels: async () => [],
          close() { finish() },
          async *[Symbol.asyncIterator]() {
            yield { type: 'system', subtype: 'init', session_id: 'usage-session' }
            yield { type: 'result', subtype: 'success', session_id: 'usage-session',
              usage: { input_tokens: 3, output_tokens: 1 }, duration_ms: 5, num_turns: 1 }
            await ended
          },
        }
      },
    } as any)
    const proc = new ClaudeAgentProcess({ workDir: root, effort: 'max' })
    const errors: Error[] = []
    proc.on('error', error => errors.push(error))
    // token_usage 与 result 来自同一条 SDK result 消息：footer 渲染抛错不能吞掉 result。
    proc.on('token_usage', () => { throw new Error('footer usage render bug') })
    const result = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('result was never emitted')), 5_000)
      proc.once('result', value => { clearTimeout(timer); resolve(value) })
    })
    try {
      await proc.initializationPromise()
      expect(await result).toMatchObject({ is_error: false })
      expect(errors).toEqual([])
      expect(proc.isAlive()).toBe(true)
      expect(logged.mock.calls.map(call => call[0])).toContain('claude-agent-process: message dispatch failed')
    } finally {
      await proc.kill().catch(() => {})
      spy.mockRestore()
      logged.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('throwing listeners do not drop later blocks of the same assistant or user message', () => {
    const logged = spyOn(logModule, 'logError').mockImplementation(() => {})
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'max' }) as any
    const seen: string[] = []
    proc.on('local_command_output', () => { throw new Error('local output render bug') })
    proc.on('tool_use', (event: any) => {
      seen.push(`tool_use:${event.id}`)
      if (event.id === 'tool-first') throw new Error('tool card bug')
    })
    proc.on('assistant_text', () => { throw new Error('text render bug') })
    proc.on('assistant_block_stop', () => seen.push('block_stop'))
    proc.on('tool_result', (event: any) => {
      seen.push(`tool_result:${event.tool_use_id}`)
      throw new Error('result card bug')
    })
    try {
      expect(() => proc.handleMessage({ type: 'assistant', uuid: 'a', local_command_source: 'x', message: {
        model: 'claude-opus-5-5',
        content: [
          { type: 'text', text: 'out' },
          { type: 'tool_use', id: 'tool-first', name: 'Bash', input: { command: 'ls' } },
          { type: 'tool_use', id: 'tool-after', name: 'Read', input: { file_path: '/tmp/x' } },
        ],
      } })).not.toThrow()
      expect(() => proc.handleMessage({ type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: 'tool-first', content: 'one' },
        { type: 'tool_result', tool_use_id: 'tool-after', content: 'two' },
      ] } })).not.toThrow()
      expect(seen).toEqual(['block_stop', 'tool_use:tool-first', 'tool_use:tool-after',
        'tool_result:tool-first', 'tool_result:tool-after'])
      expect(logged.mock.calls.map(call => call[0])
        .filter(event => event === 'claude-agent-process: message dispatch failed')).toHaveLength(5)
    } finally {
      logged.mockRestore()
    }
  })

  test('a throwing exit listener is logged instead of being reported as a read loop failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'claude-dispatch-'))
    const logged = spyOn(logModule, 'logError').mockImplementation(() => {})
    const spy = spyOn(agentUpdates, 'loadClaudeSdk').mockResolvedValue({
      query() {
        return {
          accountInfo: async () => ({ subscriptionType: 'max' }),
          supportedModels: async () => [],
          close() {},
          async *[Symbol.asyncIterator]() {
            yield { type: 'system', subtype: 'init', session_id: 'exit-session' }
          },
        }
      },
    } as any)
    const proc = new ClaudeAgentProcess({ workDir: root, effort: 'max' })
    const errors: Error[] = []
    const exits: any[] = []
    proc.on('error', error => errors.push(error))
    proc.on('exit', event => exits.push(event))
    proc.on('exit', () => { throw new Error('host exit listener bug') })
    try {
      await proc.initializationPromise()
      await (proc as any).exitPromise
      await Bun.sleep(0)
      expect(exits).toHaveLength(1)
      expect(errors).toEqual([])
      const events = logged.mock.calls.map(call => call[0])
      expect(events).toContain('claude-agent-process: exit dispatch failed')
      expect(events).not.toContain('claude-agent-process: read loop failed')
    } finally {
      await proc.kill().catch(() => {})
      spy.mockRestore()
      logged.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('Claude safety refusal fallback', () => {
  const explanation = 'Cyber safeguards flagged this message. private-user /private/source.ts'
  function capture() {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), model: 'claude-opus-5-5', effort: 'max' }) as any
    const notices: unknown[] = []
    proc.on('model_refusal', (notice: unknown) => notices.push(notice))
    return { proc, notices }
  }
  function fallback(extra: Record<string, unknown> = {}) {
    return {
      type: 'system', subtype: 'model_refusal_fallback', trigger: 'refusal', direction: 'retry', scope: 'session',
      original_model: 'claude-opus-5-5', fallback_model: 'claude-opus-4-8', request_id: 'req-private',
      api_refusal_category: 'cyber', api_refusal_explanation: explanation, retracted_message_uuids: [],
      refused_user_message_uuid: 'private-user-message', content: explanation, uuid: 'u', session_id: 'private-session',
      ...extra,
    }
  }

  test('a main-thread reply from the original model ends the fallback even with a dated id or a [1m] original', () => {
    const diagnostic = spyOn(logModule, 'logDiagnostic').mockImplementation(() => {})
    try {
      const cases: Array<[string, string, boolean]> = [
        ['claude-opus-5-5', 'claude-opus-5-5', true],
        ['claude-opus-5-5', 'claude-opus-5-5-20261101', true],
        ['claude-opus-5-5[1m]', 'claude-opus-5-5', true],
        ['claude:claude-opus-5-5', 'claude-opus-5-5-20261101', true],
        // The fallback model itself, or another model, keeps the session marked as degraded.
        ['claude-opus-5-5', 'claude-opus-4-8', false],
        ['claude-opus-5-5', 'claude-opus-5-5-mini', false],
      ]
      for (const [original, reply, cleared] of cases) {
        const { proc } = capture()
        proc.handleMessage(fallback({ original_model: original }))
        proc.handleMessage({ type: 'assistant', uuid: 'r', message: { model: reply, content: [] } })
        expect([original, reply, proc.refusalFallback === null]).toEqual([original, reply, cleared])
      }
    } finally { diagnostic.mockRestore() }
  })

  test('a session-scoped fallback is reported and the session stays on the fallback model until set again', async () => {
    const diagnostic = spyOn(logModule, 'logDiagnostic').mockImplementation(() => {})
    try {
      const { proc, notices } = capture()
      // The first stop is only a native banner; the retry outcome follows as model_refusal_*.
      proc.handleMessage({ type: 'system', subtype: 'informational', level: 'notice', uuid: 'i',
        content: "Opus 5.5's safeguards stopped the response above · continuing once with that noted" })
      expect(notices).toEqual([])
      proc.handleMessage(fallback())
      expect(notices).toEqual([{ kind: 'fallback', scope: 'session', originalModel: 'claude-opus-5-5',
        fallbackModel: 'claude-opus-4-8', category: 'cyber', explanation, uuid: 'u', retracted: [] }])
      expect(proc.refusalFallback).toEqual({ originalModel: 'claude-opus-5-5', fallbackModel: 'claude-opus-4-8' })
      expect(proc.lastModel).toBe('claude:claude-opus-4-8')
      // Replies from the fallback model keep it; a later explicit model setting ends it.
      proc.handleMessage({ type: 'assistant', uuid: 'a', message: { model: 'claude-opus-4-8', content: [] } })
      expect(proc.refusalFallback).not.toBeNull()
      proc.started = true
      proc.query = { setModel: async () => {}, applyFlagSettings: async () => {} }
      await proc.setModelSettings('claude-opus-5-5', 'max')
      expect(proc.refusalFallback).toBeNull()
      expect(proc.lastModel).toBe('claude:claude-opus-5-5')
      expect(diagnostic.mock.calls).toEqual([['claude-agent-process: model refusal fallback']])
    } finally { diagnostic.mockRestore() }
  })

  test('an older CLI without scope counts as a session fallback; a main-thread reply from the original model ends it', () => {
    const { proc, notices } = capture()
    proc.handleMessage(fallback({ scope: undefined, api_refusal_category: undefined, api_refusal_explanation: null }))
    expect(notices).toEqual([{ kind: 'fallback', scope: 'session', originalModel: 'claude-opus-5-5',
      fallbackModel: 'claude-opus-4-8', category: null, explanation: null, uuid: 'u', retracted: [] }])
    expect(proc.refusalFallback).not.toBeNull()
    proc.handleMessage({ type: 'assistant', uuid: 'b', message: { model: 'claude-opus-5-5', content: [] } })
    expect(proc.refusalFallback).toBeNull()
    expect(proc.lastModel).toBe('claude:claude-opus-5-5')
  })

  test('a local fallback (subagent or side question) leaves the session model unchanged', () => {
    const { proc, notices } = capture()
    proc.handleMessage(fallback({ scope: 'local', retracted_message_uuids: ['partial-1', 7, '', 'notice-0'] }))
    expect(notices).toEqual([{ kind: 'fallback', scope: 'local', originalModel: 'claude-opus-5-5',
      fallbackModel: 'claude-opus-4-8', category: 'cyber', explanation, uuid: 'u', retracted: ['partial-1', 'notice-0'] }])
    expect(proc.refusalFallback).toBeNull()
    expect(proc.lastModel).toBe('claude:claude-opus-5-5')
  })

  test('a refusal without a fallback model is reported as a terminated turn', () => {
    const diagnostic = spyOn(logModule, 'logDiagnostic').mockImplementation(() => {})
    try {
      const { proc, notices } = capture()
      proc.handleMessage({ type: 'system', subtype: 'model_refusal_no_fallback', original_model: 'claude-opus-5-5',
        request_id: null, api_refusal_category: 'bio', content: 'stopped', uuid: 'n', session_id: 's' })
      expect(notices).toEqual([{ kind: 'no_fallback', scope: 'session', originalModel: 'claude-opus-5-5',
        fallbackModel: null, category: 'bio', explanation: null, uuid: 'n', retracted: [] }])
      expect(proc.refusalFallback).toBeNull()
      expect(diagnostic.mock.calls).toEqual([['claude-agent-process: model refusal without fallback']])
    } finally { diagnostic.mockRestore() }
  })

  test('a malformed notice is still reported, with a fixed diagnostic and no session swap', () => {
    const diagnostic = spyOn(logModule, 'logDiagnostic').mockImplementation(() => {})
    try {
      const { proc, notices } = capture()
      proc.handleMessage(fallback({ fallback_model: '', original_model: 42 }))
      expect(notices).toEqual([{ kind: 'fallback', scope: 'session', originalModel: null,
        fallbackModel: null, category: 'cyber', explanation, uuid: 'u', retracted: [] }])
      expect(proc.refusalFallback).toBeNull()
      expect(proc.lastModel).toBe('claude:claude-opus-5-5')
      expect(diagnostic.mock.calls).toEqual([
        ['claude-agent-process: malformed model refusal'],
        ['claude-agent-process: model refusal fallback'],
      ])
    } finally { diagnostic.mockRestore() }
  })

  test('subagent and synthetic assistant messages do not replace the main model', () => {
    const { proc } = capture()
    proc.handleMessage({ type: 'assistant', uuid: 'sub', parent_tool_use_id: 'task-1',
      message: { model: 'claude-haiku-5-5', content: [] } })
    proc.handleMessage({ type: 'assistant', uuid: 'local', message: { model: '<synthetic>', content: [] } })
    expect(proc.lastModel).toBe('claude:claude-opus-5-5')
    proc.handleMessage({ type: 'assistant', uuid: 'main', message: { model: 'claude-opus-5-5-20261101', content: [] } })
    expect(proc.lastModel).toBe('claude:claude-opus-5-5-20261101')
  })

  test('a child reply patches only its task, including older SDK replies with just the parent tool id', () => {
    const { proc } = capture()
    const updates: unknown[] = []
    proc.on('bg_task_updated', (event: unknown) => updates.push(event))
    const start = (tool: string) => proc.handleMessage({ type: 'system', subtype: 'task_started',
      task_id: 'child', tool_use_id: tool, task_type: 'local_agent', description: '检查' })
    const reply = (tool: string, model: string, agentId?: string) => proc.handleMessage({
      type: 'assistant', parent_tool_use_id: tool, agent_id: agentId, message: { model, content: [] },
    })
    start('launch')
    reply('launch', 'claude-haiku-5-5', 'child')
    reply('launch', 'claude-haiku-5-5', 'child')
    reply('launch', '<synthetic>', 'child')
    reply('launch', 'claude-sonnet-5-5')
    start('resume')
    reply('launch', 'stale', 'child')
    reply('resume', 'claude-opus-5-5', 'child')
    expect(updates).toEqual([
      { task_id: 'child', patch: { model: 'claude-haiku-5-5' } },
      { task_id: 'child', patch: { model: 'claude-sonnet-5-5' } },
      { task_id: 'child', patch: { model: 'claude-opus-5-5' } },
    ])
    expect(proc.lastModel).toBe('claude:claude-opus-5-5')
  })
})

describe('Claude protocol log privacy', () => {
  test('known progress events are silent and unknown events log only fixed diagnoses', () => {
    const diagnostic = spyOn(logModule, 'logDiagnostic').mockImplementation(() => {})
    const failure = spyOn(logModule, 'logError').mockImplementation(() => {})
    try {
      const proc = new ClaudeAgentProcess({ workDir: '/private/project', effort: 'high' }) as any
      const privateText = 'private-user private-group private-task /private/source.ts'
      proc.handleMessage({ type: 'tool_progress', session_id: 'private-session', tool_use_id: privateText })
      for (const subtype of ['vcs_state_changed', 'hook_started', 'hook_response', 'informational']) {
        proc.handleMessage({ type: 'system', subtype, session_id: 'private-session', text: privateText })
      }
      proc.handleMessage({
        type: 'system', subtype: 'background_tasks_changed', session_id: 'private-session',
        tasks: [{ task_id: privateText, task_type: 'local_bash', description: privateText }],
      })
      expect(diagnostic).not.toHaveBeenCalled()
      expect(failure).not.toHaveBeenCalled()
      proc.handleMessage({ type: privateText, session_id: 'private-session', text: privateText })
      proc.handleMessage({ type: 'system', subtype: privateText, text: privateText })
      proc.handleMessage({ type: 'command_lifecycle', command_uuid: privateText, state: privateText })
      proc.handleMessage({ type: 'system', subtype: 'background_tasks_changed', session_id: 'private-session', text: privateText })
      expect(diagnostic.mock.calls).toEqual([
        ['claude-agent-process: unknown message'],
        ['claude-agent-process: unknown system event'],
        ['claude-agent-process: malformed command lifecycle'],
        ['claude-agent-process: malformed background task level'],
      ])
    } finally { diagnostic.mockRestore(); failure.mockRestore() }
  })
})

describe.skipIf(process.platform === 'win32')('Claude launcher', () => {
  function fixture(wrapperBody: string) {
    const root = mkdtempSync(join(tmpdir(), 'claude-process-launcher-'))
    mkdirSync(join(root, 'sdk'))
    const native = join(root, 'sdk', 'claude')
    writeFileSync(native, '#!/bin/sh\necho "native:$*"\n', { mode: 0o755 })
    const wrapper = join(root, 'reclaude')
    writeFileSync(wrapper, `#!/bin/sh\n${wrapperBody}\n`, { mode: 0o755 })
    const captures: any[] = []
    let started: Promise<{ code: number | null; stdout: string }> | undefined
    // The SDK transport: start the process it resolved, then report a non-zero exit as an error.
    const start = (options: any) => started ??= new Promise(resolve => {
      const child = options.spawnClaudeCodeProcess({ command: native, args: ['--verbose'], cwd: root, env: options.env,
        signal: options.abortController.signal })
      let stdout = ''
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk })
      child.once('exit', (code: number | null) => resolve({ code, stdout }))
    })
    const spy = spyOn(agentUpdates, 'loadClaudeSdk').mockResolvedValue({
      query({ options }: any) {
        captures.push(options)
        const exit = async () => {
          const { code } = await start(options)
          if (code !== 0) throw new Error(`Claude Code process exited with code ${code}`)
        }
        return {
          supportedModels: async () => { await exit(); return [] },
          close() {},
          async *[Symbol.asyncIterator]() { await exit() },
        }
      },
    } as any)
    const launcher = { command: wrapper, args: ['--org', '7', 'cli'], diagnosticPrefix: 'reclaude:' }
    return { root, launcher, captures, output: () => started!, cleanup: () => { spy.mockRestore(); rmSync(root, { recursive: true, force: true }) } }
  }

  test('starts the binary the SDK resolved through the launcher, with the launcher arguments first', async () => {
    // Like reclaude: consume its own arguments, then exec the first `claude` on PATH.
    const f = fixture('[ "$1 $2 $3" = "--org 7 cli" ] || exit 9\nshift 3\nexec claude "$@"')
    const proc = new ClaudeAgentProcess({ workDir: f.root, effort: 'max', controlOnly: true, launcher: f.launcher })
    try {
      expect(await proc.listModels()).toEqual([])
      expect(typeof f.captures[0].spawnClaudeCodeProcess).toBe('function')
      expect(f.captures[0].pathToClaudeCodeExecutable).toBeUndefined()
      expect(await f.output()).toEqual({ code: 0, stdout: 'native:--verbose\n' })
    } finally {
      await proc.kill().catch(() => {})
      f.cleanup()
    }
  })

  test('a launcher that fails before handing over is reported with its own explanation', async () => {
    const f = fixture('echo "同步配置…" >&2\necho "reclaude: 本机还没有绑定组织 7，请先运行 reclaude org bind 7" >&2\nexit 1')
    const logged = spyOn(logModule, 'logError').mockImplementation(() => {})
    const proc = new ClaudeAgentProcess({ workDir: f.root, effort: 'max', controlOnly: true, launcher: f.launcher })
    const errors: string[] = []
    proc.on('error', (error: Error) => errors.push(error.message))
    const exited = new Promise(resolve => proc.once('exit', resolve))
    const expected = 'Claude Code process exited with code 1：reclaude: 本机还没有绑定组织 7，请先运行 reclaude org bind 7'
    try {
      await expect(proc.listModels()).rejects.toThrow(expected)
      await exited
      expect(errors).toEqual([expected])
      expect(proc.isAlive()).toBe(false)
    } finally {
      logged.mockRestore()
      f.cleanup()
    }
  })

  test('without a launcher the SDK starts Claude Code itself', async () => {
    const captures: any[] = []
    const spy = spyOn(agentUpdates, 'loadClaudeSdk').mockResolvedValue({
      query({ options }: any) {
        captures.push(options)
        let finish!: () => void
        const ended = new Promise<void>(resolve => { finish = resolve })
        return { close: finish, async *[Symbol.asyncIterator]() { await ended } }
      },
    } as any)
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'max', controlOnly: true })
    try {
      await proc.initializationPromise()
      expect('spawnClaudeCodeProcess' in captures[0]).toBe(false)
    } finally {
      await proc.kill()
      spy.mockRestore()
    }
  })
})

describe('Claude SDK background task filtering and metadata forwarding', () => {
  test('filters ambient/housekeeping and subagent-owned foreground shells while forwarding is_backgrounded and no_resume_turn', async () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'max', controlOnly: true }) as any
    const started: any[] = []
    const progress: any[] = []
    const updated: any[] = []
    const settled: any[] = []
    const levels: string[][] = []
    proc.on('bg_task_started', (e: any) => started.push(e))
    proc.on('bg_task_progress', (e: any) => progress.push(e))
    proc.on('bg_task_updated', (e: any) => updated.push(e))
    proc.on('bg_task_settled', (e: any) => settled.push(e))
    proc.on('bg_tasks_level', (e: any) => levels.push(e.activeTaskIds))

    // 1. Auto-started ambient UDS watcher & post_turn_memory & subagent foreground Bash -> ignored completely
    proc.handleMessage({
      type: 'system', subtype: 'task_started', task_id: 'amb-ws', task_type: 'monitor_ws',
      description: 'Unix socket watcher', ambient: true, is_backgrounded: true,
    })
    proc.handleMessage({
      type: 'system', subtype: 'task_started', task_id: 'mem-1', task_type: 'post_turn_memory',
      description: 'saving memories', skip_transcript: true, ambient: true,
    })
    proc.handleMessage({
      type: 'system', subtype: 'task_started', task_id: 'sub-fg-bash', task_type: 'local_bash',
      description: 'ls', parent_task_id: 'agent-bg', is_backgrounded: false,
    })
    proc.handleMessage({ type: 'system', subtype: 'task_progress', task_id: 'amb-ws', description: 'tick' })
    proc.handleMessage({ type: 'system', subtype: 'task_updated', task_id: 'amb-ws', patch: { status: 'running' } })
    proc.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 'mem-1', status: 'completed', summary: 'saved' })
    proc.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 'sub-fg-bash', status: 'completed', summary: 'ok' })

    // 2. Real custom background subagent + foreground main-thread Bash -> forwarded with is_backgrounded
    proc.handleMessage({
      type: 'system', subtype: 'task_started', task_id: 'agent-bg', task_type: 'local_agent',
      subagent_type: 'monster-worker', description: '制作野猪怪', is_backgrounded: true,
    })
    proc.handleMessage({
      type: 'system', subtype: 'task_started', task_id: 'main-fg-bash', task_type: 'local_bash',
      description: 'git status', is_backgrounded: false,
    })

    // 3. background_tasks_changed excludes ambient/housekeeping tasks from both activeTaskIds and workload count
    proc.handleMessage({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [
        { task_id: 'amb-ws', task_type: 'monitor_ws', description: 'watcher', ambient: true },
        { task_id: 'mem-2', task_type: 'post_turn_memory', description: 'saving', ambient: false },
        { task_id: 'agent-bg', task_type: 'local_agent', subagent_type: 'monster-worker', description: '制作野猪怪' },
        { task_id: 'bg-sh', task_type: 'local_bash', description: 'blender render' },
      ],
    })

    // 4. Orphan cleanup notification (unfinished_at_resume) carries no_resume_turn: true
    proc.handleMessage({
      type: 'system', subtype: 'task_notification', task_id: 'orphan-1',
      status: 'stopped', reason: 'unfinished_at_resume', summary: 'orphaned',
    })
    proc.handleMessage({
      type: 'system', subtype: 'task_notification', task_id: 'agent-bg',
      status: 'completed', summary: '完成',
    })

    expect(started).toEqual([
      {
        task_id: 'agent-bg', tool_use_id: undefined, task_type: 'local_agent',
        description: '制作野猪怪', subagent_type: 'monster-worker', workflow_name: undefined,
        prompt: undefined, is_backgrounded: true,
      },
      {
        task_id: 'main-fg-bash', tool_use_id: undefined, task_type: 'local_bash',
        description: 'git status', subagent_type: undefined, workflow_name: undefined,
        prompt: undefined, is_backgrounded: false,
      },
    ])
    expect(progress).toEqual([])
    expect(updated).toEqual([])
    expect(levels).toEqual([['agent-bg', 'bg-sh']])
    expect(await proc.backgroundProcessCount()).toBe(1)
    expect(settled).toEqual([
      { task_id: 'orphan-1', tool_use_id: undefined, status: 'stopped', summary: 'orphaned', usage: undefined, no_resume_turn: true },
      { task_id: 'agent-bg', tool_use_id: undefined, status: 'completed', summary: '完成', usage: undefined },
    ])
    await proc.kill()
  })

  // 真机探测（Claude Code 2.1.357）记录的顺序：子 Agent 自己启动的后台命令还在跑时它结束一轮，
  // 原生发它的 task_updated(completed) 与 task_notification，电平里只剩那条命令并用 waiting_task_ids
  // 列出子 Agent；命令结束后原生唤醒它（同一 task_id、新的 run_id），再汇报一次才是真正结束。
  test('a subagent ending a turn while its own background command runs is reported as waiting, not settled', async () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'max', controlOnly: true }) as any
    const events: Array<[string, any]> = []
    for (const name of ['bg_task_started', 'bg_task_progress', 'bg_task_updated', 'bg_task_settled']) {
      proc.on(name, (e: any) => events.push([name, e]))
    }
    const levels: string[][] = []
    proc.on('bg_tasks_level', (e: any) => levels.push(e.activeTaskIds))
    const sys = (subtype: string, extra: any) => proc.handleMessage({ type: 'system', subtype, ...extra })
    const agent = { task_id: 'agent', task_type: 'local_agent', subagent_type: 'general-purpose' }
    const child = { task_id: 'build', task_type: 'local_bash', parent_task_id: 'agent' }

    sys('background_tasks_changed', { tasks: [agent] })
    sys('task_started', { ...agent, run_id: 'run-1', tool_use_id: 'spawn', description: '构建', is_backgrounded: true })
    sys('background_tasks_changed', { tasks: [agent, child] })
    sys('task_started', { ...child, run_id: 'run-c', tool_use_id: 'sh', owned_by_subagent: true, is_backgrounded: true, description: 'make' })
    sys('task_updated', { task_id: 'agent', run_id: 'run-1', patch: { status: 'completed', end_time: 5 } })
    sys('task_notification', { task_id: 'agent', run_id: 'run-1', tool_use_id: 'spawn', status: 'completed', summary: '已开始构建，等它结束' })
    sys('background_tasks_changed', { tasks: [child], waiting_task_ids: ['agent'] })
    expect(events.slice(1)).toEqual([
      ['bg_task_updated', { task_id: 'agent', patch: { waiting: true, is_backgrounded: true } }],
      ['bg_task_updated', { task_id: 'agent', patch: { status: 'running', waiting: true, is_backgrounded: true } }],
      ['bg_task_progress', { task_id: 'agent', summary: '已开始构建，等它结束' }],
    ])
    // 子 Agent 结束一轮后电平里只剩它的命令：它名下还有工作、原生也说它在等，仍算在运行。
    expect(levels).toEqual([['agent'], ['agent', 'build'], ['agent']])
    // 那条命令不计入主会话的后台进程数。
    expect(await proc.backgroundProcessCount()).toBe(0)

    events.length = 0
    levels.length = 0
    sys('task_updated', { task_id: 'build', run_id: 'run-c', patch: { status: 'completed', end_time: 40 } })
    sys('task_notification', { task_id: 'build', run_id: 'run-c', tool_use_id: 'sh', owned_by_subagent: true, status: 'completed' })
    sys('background_tasks_changed', { tasks: [], waiting_task_ids: ['agent'] })
    sys('background_tasks_changed', { tasks: [agent] })
    sys('task_started', { ...agent, run_id: 'run-2', tool_use_id: 'spawn', description: '构建', is_backgrounded: true })
    sys('task_updated', { task_id: 'agent', run_id: 'run-2', patch: { status: 'completed', end_time: 45 } })
    sys('task_notification', {
      task_id: 'agent', run_id: 'run-2', tool_use_id: 'spawn', status: 'completed', summary: '构建通过', summary_is_report: true,
    })
    sys('background_tasks_changed', { tasks: [] })
    expect(events.map(([name]) => name)).toEqual(['bg_task_started', 'bg_task_updated', 'bg_task_settled'])
    expect(events[1][1]).toEqual({ task_id: 'agent', patch: { status: 'completed', end_time: 45 } })
    expect(events[2][1]).toEqual({ task_id: 'agent', tool_use_id: 'spawn', run_id: 'run-2', status: 'completed', summary: '构建通过', usage: undefined })
    expect(levels).toEqual([['agent'], ['agent'], []])
    await proc.kill()
  })

  test('a notification the SDK marks as waiting keeps the subagent running; its real end still settles', async () => {
    for (const flag of ['waiting_on_agents', 'summary_ends_in_waiting_note']) {
      const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'max', controlOnly: true }) as any
      const updated: any[] = []
      const settled: any[] = []
      proc.on('bg_task_updated', (e: any) => updated.push(e))
      proc.on('bg_task_settled', (e: any) => settled.push(e))
      const sys = (subtype: string, extra: any) => proc.handleMessage({ type: 'system', subtype, ...extra })
      sys('task_started', { task_id: 'lead', task_type: 'local_agent', tool_use_id: 'spawn', description: '带队', is_backgrounded: true })
      sys('task_notification', { task_id: 'lead', tool_use_id: 'spawn', status: 'completed', summary: '等下属', [flag]: true })
      expect(updated).toEqual([{ task_id: 'lead', patch: { status: 'running', waiting: true, is_backgrounded: true } }])
      expect(settled).toEqual([])
      // 失败、被停止的通知不是等待；之后不带标记的 completed 才是结束。
      sys('task_notification', { task_id: 'lead', tool_use_id: 'spawn', status: 'completed', summary: '全部完成' })
      expect(settled).toEqual([{ task_id: 'lead', tool_use_id: 'spawn', status: 'completed', summary: '全部完成', usage: undefined }])
      sys('task_notification', { task_id: 'lead', tool_use_id: 'spawn', status: 'stopped', summary: '已停止', [flag]: true })
      expect(settled).toHaveLength(2)
      expect(settled[1]).toMatchObject({ task_id: 'lead', status: 'stopped' })
      await proc.kill()
    }
  })

  test('a subagent child of a subagent keeps its own row and does not make its parent wait', async () => {
    const proc = new ClaudeAgentProcess({ workDir: tmpdir(), effort: 'max', controlOnly: true }) as any
    const updated: any[] = []
    const settled: any[] = []
    const levels: string[][] = []
    proc.on('bg_task_updated', (e: any) => updated.push(e))
    proc.on('bg_task_settled', (e: any) => settled.push(e))
    proc.on('bg_tasks_level', (e: any) => levels.push(e.activeTaskIds))
    const sys = (subtype: string, extra: any) => proc.handleMessage({ type: 'system', subtype, ...extra })
    const lead = { task_id: 'lead', task_type: 'local_agent', subagent_type: 'general-purpose' }
    const sub = { task_id: 'sub', task_type: 'local_agent', subagent_type: 'general-purpose', parent_task_id: 'lead' }
    const watch = { task_id: 'watch', task_type: 'monitor_mcp', parent_task_id: 'lead' }
    // 记在它名下的内务任务（记忆整理）不是它派出的工作。
    const memory = { task_id: 'mem', task_type: 'dream', parent_task_id: 'lead' }
    sys('task_started', { ...lead, tool_use_id: 'spawn', description: '带队', is_backgrounded: true })
    sys('background_tasks_changed', { tasks: [lead, sub, watch, memory] })
    // lead 派出的子 Agent 和它挂的监控都还在，但 lead 自己结束了：原生不会再唤醒它。
    sys('task_updated', { task_id: 'lead', patch: { status: 'completed', end_time: 5 } })
    sys('task_notification', { task_id: 'lead', tool_use_id: 'spawn', status: 'completed', summary: '已派出', summary_is_report: true })
    sys('background_tasks_changed', { tasks: [sub, watch, memory] })
    expect(updated).toEqual([{ task_id: 'lead', patch: { status: 'completed', end_time: 5 } }])
    expect(settled).toEqual([{ task_id: 'lead', tool_use_id: 'spawn', status: 'completed', summary: '已派出', usage: undefined }])
    expect(levels).toEqual([['lead', 'sub', 'watch'], ['sub', 'watch']])
    await proc.kill()
  })
})
