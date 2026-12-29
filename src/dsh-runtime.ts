import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { dirname, join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import spawn from 'cross-spawn'
import type { ChildProcess } from 'node:child_process'
import type { ProjectProfile } from './config'
import { envRuleName, scrubAgentHostEnv } from './agent-env'
import { DSH_HOME_DIR } from './paths'
import { DSH_PROTOCOL_VERSION, dshLine, type DshModel, type DshNotification } from './dsh-protocol'
import { agentRuntimeRoot } from './agent-updates'
import { log, logError } from './log'
import { terminateProcessTree } from './process-tree'

export interface DshRuntimeOptions {
  cwd: string
  env: Record<string, string | undefined>
  home?: string
  profile?: ProjectProfile
  managedSkillDir?: string
  /** Explicit overlays used by isolated runtime integration tests as well as deployments. */
  patches?: string[]
}

export function dshProviderPatches(env: Record<string, string | undefined>): object[] {
  const provider = env.LODESTAR_DSH_PROVIDER ?? 'deepseek-official'
  if (provider === 'deepseek-official') return []
  if (provider !== 'zai-coding-cn' && provider !== 'zai' && provider !== 'openai-relay') throw new Error(`Unsupported DSH provider: ${provider}`)
  const modelIds: unknown = env.LODESTAR_DSH_MODELS === undefined ? undefined : JSON.parse(env.LODESTAR_DSH_MODELS)
  if (modelIds !== undefined && (!Array.isArray(modelIds) || !modelIds.every(id => typeof id === 'string' && id))) {
    throw new Error('Invalid DSH GLM model catalog')
  }
  const apiKeyEnv = provider === 'openai-relay' ? 'LODESTAR_DSH_OPENAI_API_KEY' : 'LODESTAR_DSH_GLM_API_KEY'
  return [
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-pi-ai', disabled: false, config: { providers: { [provider]: {
      apiKeyEnv, baseURL: env.LODESTAR_DSH_BASE_URL,
      ...(provider === 'openai-relay' ? { api: 'openai-completions' } : {}),
      compat: { supportsReasoningEffort: true },
      reasoning: 'high', ...(Array.isArray(modelIds) ? { models: modelIds.map(id => ({ id,
        reasoningEfforts: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
      })) } : {}),
    } } } },
    { id: 'agent-default-model', config: { provider, model: env.LODESTAR_DSH_DEFAULT_MODEL ?? '' } },
  ]
}

/**
 * The `sdk` profile may already provide the ask-user tool (0.2.2+). Inserting the
 * same plugin again fails startup with a duplicate tool registration, so only add
 * ours when the resolved profile does not ship it. Unknown or unreadable profiles
 * keep the explicit insert, which is required by older releases.
 */
export function profileProvidesAskUser(runtimeRoot: string): boolean {
  try {
    const require = createRequire(join(runtimeRoot, 'package.json'))
    const profile = dirname(require.resolve('@deepseek-ai/dsh-sdk-app/package.json'))
    return /^\s*name:\s*['"]?@deepseek-ai\/dsh-tool-ask-user['"]?\s*$/m
      .test(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8'))
  } catch { return false }
}

function projectMcpRows(cwd: string, profile?: ProjectProfile): object[] {
  if (profile?.loadProjectMcp === false) return []
  let raw: string
  try { raw = readFileSync(join(cwd, '.mcp.json'), 'utf8') }
  catch (error: any) { if (error?.code === 'ENOENT') return []; throw error }
  const parsed = JSON.parse(raw)
  if (!parsed.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers)) {
    throw new Error('DSH project .mcp.json must contain an mcpServers object')
  }
  return Object.entries(parsed.mcpServers).map(([serverName, value]) => {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(serverName) || !value || typeof value !== 'object') throw new Error(`invalid DSH MCP server: ${serverName}`)
    const server = value as any
    const config = server.type === 'http'
      ? { transport: 'streamable-http', serverName, url: server.url, headers: server.headers ?? {} }
      : server.type === undefined || server.type === 'stdio'
        ? { transport: 'stdio', serverName, command: server.command, args: server.args ?? [], env: server.env ?? {}, cwd }
        : null
    if (!config) throw new Error(`DSH does not support MCP transport ${server.type} for ${serverName}`)
    return { id: `lodestar-mcp-${serverName}`, name: '@deepseek-ai/dsh-mcp-client', config: { ...config, failOnStartupError: true } }
  })
}

/** The child answered this request with an error and is still running; transport failures are plain errors. */
export class DshRpcError extends Error {
  constructor(readonly detail: string) { super(`DSH RPC error: ${detail}`) }
}

/** Child ownership and stdio transport, shared by session and catalog callers. */
export class DshRuntime extends EventEmitter {
  private child: ChildProcess
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> }>()
  private nextId = 0
  private exited = false
  private closing = false
  private stderr = ''
  private initialized = false
  private initTask?: Promise<void>
  private closeTask?: Promise<void>
  private readonly exitTask: Promise<void>
  private readonly launchDir: string

  constructor(opts: DshRuntimeOptions) {
    super()
    if (!isAbsolute(opts.cwd)) throw new Error('DSH requires an absolute workspace')
    const runtimeRoot = agentRuntimeRoot('dsh')
    const require = createRequire(join(runtimeRoot, 'package.json'))
    const manifestPath = require.resolve('@deepseek-ai/dsh/package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const providerPatches = dshProviderPatches(opts.env)
    const home = opts.home ?? DSH_HOME_DIR
    mkdirSync(home, { recursive: true, mode: 0o700 })
    const mcp = projectMcpRows(opts.cwd, opts.profile)
    this.launchDir = mkdtempSync(join(tmpdir(), 'lodestar-dsh-'))
    try {
      this.child = this.spawnChild(opts, runtimeRoot, manifestPath, manifest, providerPatches, home, mcp)
    } catch (error) {
      // Only the child's close removes the directory; a launch that never produced one must remove it here.
      try { rmSync(this.launchDir, { recursive: true, force: true }) }
      catch (cleanup) { logError('dsh.launch_dir.cleanup_failed', cleanup) }
      throw error
    }
    this.child.stderr!.setEncoding('utf8')
    this.child.stderr!.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-16_384)
    })
    this.child.stdin!.on('error', error => this.transportFailure(error))
    const lines = createInterface({ input: this.child.stdout!, crlfDelay: Infinity })
    lines.on('line', line => this.receive(line))
    this.exitTask = new Promise(resolve => {
      this.child.once('error', error => this.transportFailure(error))
      this.child.once('close', (code, signal) => {
        this.exited = true
        lines.close()
        const error = new Error(`DSH exited code=${code} signal=${signal}\n${this.stderr}`)
        this.rejectPending(error)
        // A throw here would escape the event listener and take the daemon down.
        try { rmSync(this.launchDir, { recursive: true, force: true }) }
        catch (cleanup) { logError('dsh.launch_dir.cleanup_failed', cleanup) }
        resolve()
        // 同理，exit 监听器抛错只记录，不能逃出 close 回调。
        try { this.emit('exit', { code, signal, expected: this.closing }) }
        catch (listener) { logError('dsh.exit.dispatch_failed', listener) }
      })
    })
  }

  /** Publishes the bridge and patch into the launch directory and starts DSH. */
  private spawnChild(opts: DshRuntimeOptions, runtimeRoot: string, manifestPath: string, manifest: any,
    providerPatches: object[], home: string, mcp: object[]): ChildProcess {
    const sourceMode = import.meta.url.endsWith('.ts')
    const bridgeName = sourceMode ? 'dsh-bridge.ts' : 'dsh-bridge.js'
    const source = readFileSync(fileURLToPath(new URL(`./${bridgeName}`, import.meta.url)))
    const protocol = sourceMode ? readFileSync(fileURLToPath(new URL('./dsh-protocol.ts', import.meta.url))) : Buffer.alloc(0)
    const application = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
    const identity = Buffer.from(JSON.stringify({ name: application.name, version: application.version, type: 'module', private: true }))
    const hash = createHash('sha256').update(source).update(protocol).update(identity).digest('hex').slice(0, 20)
    // Imports in the bridge must resolve against the same runtime as the DSH child.
    const bridgeDir = join(runtimeRoot, '.lodestar-bridges', hash)
    mkdirSync(bridgeDir, { recursive: true })
    const bridge = join(bridgeDir, bridgeName)
    const publish = (path: string, bytes: Buffer): void => {
      if (existsSync(path)) return
      const temporary = `${path}.${randomUUID()}.tmp`
      try { writeFileSync(temporary, bytes); renameSync(temporary, path) }
      finally { if (existsSync(temporary)) rmSync(temporary) }
    }
    publish(join(bridgeDir, 'package.json'), identity)
    if (sourceMode) publish(join(bridgeDir, 'dsh-protocol.ts'), protocol)
    publish(bridge, source)
    const askUser = profileProvidesAskUser(runtimeRoot) ? []
      : [{ id: 'lodestar-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' }]
    const patch = [
      // 0.2.2 把模型接入选号/账号链，`connection` 等必需插件依赖 credentials 服务；
      // 凭据仍由 Lodestar 通过 env 注入，这里只启用服务、不写入任何登录态。
      ...['sdk-jsonrpc-server', 'session-title-llm', 'session-telemetry-otel', 'settings', 'llm-pi-ai'].map(id => ({ id, disabled: true })),
      { id: 'approval', config: { policy: 'ask' } },
      { id: 'permission', config: { defaultPreset: 'lodestar', presets: { lodestar: { sandbox: 'danger-full-access', approval: 'ask' } } } },
      // Keep native descendants able to delegate when DSH changes its default depth limit.
      // 0.3 always runs delegated children in the background and removed `backgroundMode`.
      { id: 'tool-subagent', config: { provider: 'spawn', toolName: 'subagent', maxDepth: 'provider-managed' } },
      { id: 'tool-subagent-fork', config: { provider: 'fork', toolName: 'subagent_fork', maxDepth: 'provider-managed' } },
      // DSH supplies working-directory context; newer releases no longer register {{cwd}}.
      { id: 'system-prompt', config: { personaPrefix: 'You are a coding agent powered by {{model}}.', personaSuffix: '' } },
      { id: 'skill-filesystem', config: { includeDefaultRoots: true, ...(opts.managedSkillDir ? { customSkillDirs: [opts.managedSkillDir] } : {}) } },
      { insert: [{ id: 'lodestar-bridge', name: bridge }, ...askUser, ...mcp] },
      ...providerPatches,
    ]
    const patchPath = join(this.launchDir, 'bridge.patch.yml')
    writeFileSync(patchPath, JSON.stringify(patch), { mode: 0o600 })
    const node = opts.env.LODESTAR_DSH_NODE || 'node'
    const args = [join(dirname(manifestPath), manifest.bin.dsh), '--profile', 'sdk', '--patch', patchPath,
      ...(opts.patches ?? []).flatMap(path => ['--patch', path])]
    const childEnv = scrubAgentHostEnv({ ...opts.env })
    // DSH rebuilds its own namespace for each shell execution. This context is
    // available only through our root-agent ShellEnv contributor below.
    if (childEnv.LODESTAR_AGENT_CAPABILITY && childEnv.LODESTAR_AGENT_URL) {
      childEnv.DSH_LODESTAR_AGENT_CONTEXT = JSON.stringify({
        baseUrl: childEnv.LODESTAR_AGENT_URL, capability: childEnv.LODESTAR_AGENT_CAPABILITY,
      })
    }
    for (const key of Object.keys(childEnv)) if (envRuleName(key).startsWith('LODESTAR_AGENT_')) delete childEnv[key]
    return spawn(node, args, {
      cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'], shell: false,
      env: { ...childEnv, DSH_HOME: home, DSH_PERMISSION_MODE: 'danger-full-access' },
    })
  }

  get pid(): number | undefined { return this.child.pid }
  isAlive(): boolean { return !this.exited }
  initialize(timeoutMs?: number): Promise<void> {
    return this.initTask ??= this.request('initialize', {}, timeoutMs).then(result => {
      if (result.protocolVersion !== DSH_PROTOCOL_VERSION || typeof result.runtimeVersion !== 'string' || !result.runtimeVersion) {
        throw new Error(`DSH handshake version mismatch: ${JSON.stringify(result)}`)
      }
      this.initialized = true
    })
  }
  request(method: string, params: unknown = {}, timeoutMs: number | null = 30_000): Promise<any> {
    if (this.exited || (this.closing && method !== 'shutdown')) return Promise.reject(new Error('DSH transport is closed'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`DSH ${method} timed out after ${timeoutMs}ms\n${this.stderr}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.child.stdin!.write(dshLine({ jsonrpc: '2.0', id, method, params }), error => {
        if (error) this.transportFailure(error)
      })
    })
  }
  private receive(line: string): void {
    try {
      const frame = JSON.parse(line)
      if (frame.jsonrpc !== '2.0') throw new Error('invalid DSH JSON-RPC envelope')
      if (typeof frame.id === 'number') {
        const pending = this.pending.get(frame.id)
        if (!pending) { log('dsh.response_unmatched'); return }
        this.pending.delete(frame.id)
        clearTimeout(pending.timer)
        if (frame.error) pending.reject(new DshRpcError(String(frame.error.message)))
        else if ('result' in frame) pending.resolve(frame.result)
        else pending.reject(new Error('DSH response has neither result nor error'))
      } else if (typeof frame.method === 'string' && frame.params && typeof frame.params === 'object') {
        this.emit('notification', { method: frame.method, params: frame.params } satisfies DshNotification)
      } else throw new Error('invalid DSH notification')
    } catch (error) { this.transportFailure(error instanceof Error ? error : new Error(String(error))) }
  }
  private rejectPending(error: Error): void {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error) }
    this.pending.clear()
  }
  private transportFailure(error: Error): void {
    this.rejectPending(error)
    this.emit('failure', error)
  }
  close(timeoutMs = 3000): Promise<void> {
    return this.closeTask ??= this.dispose(timeoutMs).catch(error => { this.closeTask = undefined; throw error })
  }
  private async dispose(timeoutMs: number): Promise<void> {
    if (this.exited) return
    this.closing = true
    if (this.initialized) {
      try { await this.request('shutdown', {}, timeoutMs) }
      catch (error) { logError('dsh.shutdown.failed', error) }
    }
    this.child.stdin!.end()
    const waitExit = async (ms: number): Promise<boolean> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([this.exitTask, new Promise<void>(resolve => { timer = setTimeout(resolve, ms) })])
      clearTimeout(timer)
      return this.exited
    }
    if (await waitExit(timeoutMs)) return
    // Windows 上 node 可能是 shim（.cmd 经 cmd.exe，或包管理器的 .exe 包装）：只结束直接子进程会留下真正的
    // DSH 占着输出管道，与 Codex、agy 一样按进程树终止；其他平台直接发信号。
    const taskkillFailed = (error: Error) => logError('dsh.taskkill.failed', error)
    if (!terminateProcessTree(this.child, 'SIGTERM', taskkillFailed)) this.child.kill('SIGTERM')
    if (await waitExit(timeoutMs)) return
    log('dsh.shutdown.force_termination')
    if (!terminateProcessTree(this.child, 'SIGKILL', taskkillFailed)) this.child.kill('SIGKILL')
    if (!await waitExit(timeoutMs)) throw new Error(`DSH child exit not confirmed: pid=${this.pid}`)
  }
}

/** Read-only native catalog operations always reap their own process. */
export async function queryDshRuntime(opts: DshRuntimeOptions, method: 'model/list' | 'session/list', params = {}): Promise<any> {
  const runtime = new DshRuntime(opts)
  runtime.on('failure', error => logError('dsh.catalog.failed', error))
  let failure: unknown
  let result: unknown
  try { await runtime.initialize(); result = await runtime.request(method, params) }
  catch (error) { failure = error }
  try { await runtime.close() }
  catch (error) {
    if (failure) throw new AggregateError([failure, error], 'DSH query and cleanup both failed')
    throw error
  }
  if (failure) throw failure
  return result
}

/** 模型由宿主声明的 DSH 来源（GLM、中转站）。它们的原生目录只由声明和已安装的 DSH 决定，不联网；两者都没变就沿用上次的
 * 结果，不为每次定时刷新启动一个进程。结果按来源 id 记在模块内：每次刷新都新建来源实例，记在实例里永远用不上。
 * 比较时不看模型顺序和默认模型：有的中转站每次返回的顺序都不同，排第一的又当默认模型；显示名与档位不受它们影响，
 * 但结果里的 isDefault 因此不可用。查询失败不记，下次照常重查。 */
const declaredCatalogs = new Map<string, { key: string; models: DshModel[] }>()
export async function declaredDshCatalog(sourceId: string, env: Record<string, string | undefined>,
  query: typeof queryDshRuntime = queryDshRuntime): Promise<DshModel[]> {
  let key: string | null = null
  try {
    const declared = env.LODESTAR_DSH_MODELS && JSON.stringify(JSON.parse(env.LODESTAR_DSH_MODELS).sort())
    key = JSON.stringify([agentRuntimeRoot('dsh'), env.LODESTAR_DSH_NODE ?? '',
      dshProviderPatches({ ...env, LODESTAR_DSH_MODELS: declared, LODESTAR_DSH_DEFAULT_MODEL: undefined })])
  } catch { /* 没装或装坏了 DSH、声明有误：没有可比的内容，由下面的查询报错。 */ }
  const last = declaredCatalogs.get(sourceId)
  if (last && last.key === key) return last.models
  const models: DshModel[] = await query({ cwd: DSH_HOME_DIR, env, profile: { loadProjectMcp: false } }, 'model/list')
  if (key !== null) declaredCatalogs.set(sourceId, { key, models })
  return models
}
