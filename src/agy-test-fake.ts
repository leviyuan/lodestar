/**
 * 测试用的假 agy：一个以当前 Bun 运行的可执行脚本，按场景文件扮演 `agy models` 与 `agy acp`（换行分隔的
 * JSON-RPC 2.0），并把 argv、收到的报文、信号写进日志，供 AgyProcess、会话列表与 Session 测试使用。
 *
 * `agy models`：场景 `models` 的 `stdout`、`stderr`、`exitCode`。
 *
 * `agy acp`：场景 `acp`（`acp.spawns[i]` 按启动次序覆盖同名字段）：
 * - 进程：`exitAtStart`（立即以该退出码结束）、`stderr`、`ignoreStdinClose`、`ignoreSigterm`；
 * - initialize：`initializeError`、`mcpCapabilities`（写进 agentCapabilities）、`noise`（先发非 JSON 行、通知和一个服务端请求）；
 * - 会话列表：`sessions`（单页）或 `pages`（按游标分页）、`repeatCursor`、`listError`、`listResult`（原样作为 result）、
 *   `hang`（不回 session/list）；
 * - 会话：`newSessionId`（默认 `sess-<启动序号>`，同一进程第 k 次 session/new 为 `sess-<启动序号>-k`）、`newDelayMs`
 *   （session/new 延迟回复）、`newError`、`resumeError`、`resumeDelayMs`（session/resume 延迟回复）、`resumeReturnsSessionId`、`badModels`
 *   （set_model 以 -32602 拒绝的 modelId）、`tier`（session/new 与 session/resume 结果里的 `_meta.antigravity.tier`）；
 * - 回合：`prompts`（按全局 prompt 次序，跨进程连续计数）每项 `events`（依次发出的 `session/update` 内容，或
 *   `{delayMs}`、`{waitForCancel: true}`、`{waitForSteer: true}`、`{request: {method, params}}`（发服务端请求并等回答）、
 *   `{stderr}`、`{exit: 退出码}`）、`stopReason`（默认 end_turn）、`usage`（默认按序号生成，null 表示不带）、`error`
 *   （以 JSON-RPC error 结束）、`onCancel`（`ignore` 不理会取消、`exit` 收到取消就退出）、`cancelEvents`（取消时先发的更新）、
 *   `steer: false`（新 prompt 到达时不结束本 prompt）、`reject`（到达即以该 JSON-RPC error 拒绝，不影响进行中的 prompt）、
 *   `steerBurst`（作为追加到达时，把上一个 prompt 的响应和这些更新放进同一次 stdout 写入）、`after`（这个 prompt 的响应
 *   已发出、它自己的 events 也发完（或被取消）之后，在任何 prompt 之外依次发出的内容：普通更新、`{delayMs}`、`{stderr}`；模拟常驻任务
 *   结束或定时触发后 agy 自行唤醒。另起一条独立的序列：不阻塞之后的 prompt，没有新 prompt 也照常发完，不理会 session/cancel；
 *   开始与发完分别记 `acp-after-start`、`acp-after-done`）；
 * - 压缩（文字为 `/compact` 的 prompt，不占 prompts 序号）：`compact` 的 `events`、`stopReason`、`error`、`waitForCancel`、`onCancel`。
 * 新 prompt 在上一个 prompt 还没结束时到达即为追加：上一个 prompt 立即以 end_turn 结束，其余事件照常发出，
 * 之后执行新 prompt 的脚本并由它结束——与实测 agy 1.5.20 一致。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const FAKE_SOURCE = String.raw`
import fs from 'node:fs'
import readline from 'node:readline'

const scenario = JSON.parse(fs.readFileSync(process.env.FAKE_AGY_SCENARIO, 'utf8'))
const logPath = process.env.FAKE_AGY_LOG
const log = entry => fs.appendFileSync(logPath, JSON.stringify(entry) + '\n')
const argv = process.argv.slice(2)
const write = value => process.stdout.write((typeof value === 'string' ? value : JSON.stringify(value)) + '\n')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const exitAfterFlush = code => process.stderr.write('', () => process.stdout.write('', () => process.exit(code)))
const readLog = () => fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
const usage = n => ({ inputTokens: 1000 * n, outputTokens: 100 * n, cachedReadTokens: 400 * n, cachedWriteTokens: 0, thoughtTokens: 40 * n, totalTokens: 1500 * n })

if (argv[0] === 'models') {
  const models = scenario.models ?? {}
  log({ type: 'models', argv, cwd: process.cwd() })
  if (models.stderr) process.stderr.write(models.stderr)
  process.stdout.write(models.stdout ?? '', () => exitAfterFlush(models.exitCode ?? 0))
} else if (argv[0] === 'acp') {
  const acp = scenario.acp ?? {}
  const spawnIndex = readLog().filter(entry => entry.type === 'acp').length
  const spec = { ...acp, ...((acp.spawns ?? [])[spawnIndex] ?? {}) }
  log({ type: 'acp', index: spawnIndex, argv, cwd: process.cwd(), pid: process.pid, env: {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null,
    LODESTAR_DATA_DIR: process.env.LODESTAR_DATA_DIR ?? null,
    FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET ?? null,
    LODESTAR_AGENT_ROLE: process.env.LODESTAR_AGENT_ROLE ?? null,
  } })
  if (spec.stderr) process.stderr.write(spec.stderr)
  if (spec.exitAtStart !== undefined) {
    setTimeout(() => exitAfterFlush(spec.exitAtStart), 10)
  } else {
    process.on('SIGTERM', () => {
      log({ type: spec.ignoreSigterm ? 'acp-sigterm-ignored' : 'acp-sigterm', index: spawnIndex })
      if (!spec.ignoreSigterm) exitAfterFlush(143)
    })
    const pages = acp.pages ?? [acp.sessions ?? []]
    const scripts = acp.prompts ?? []
    let promptCounter = readLog().filter(entry => entry.type === 'acp-prompt').length
    let sessionId = null
    let newCount = 0
    let serverId = 0
    const waiting = new Map()
    let current = null
    const work = []
    let draining = false
    let cancelRequested = false
    let cancelWaiter = null
    let steerWaiter = null
    let compacting = false

    const reply = (id, body) => write({ jsonrpc: '2.0', id, ...body })
    const update = value => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } })
    const request = (method, params) => new Promise(resolve => {
      const id = String(++serverId)
      waiting.set(id, resolve)
      write({ jsonrpc: '2.0', id, method, params: { sessionId, ...params } })
    })
    const respondPrompt = (prompt, body) => {
      if (prompt.done) return
      prompt.done = true
      reply(prompt.id, body)
      log({ type: 'acp-prompt-done', index: prompt.index, body })
    }
    const finishPrompt = prompt => {
      cancelRequested = false
      if (prompt.script.error) respondPrompt(prompt, { error: prompt.script.error })
      else respondPrompt(prompt, { result: { stopReason: prompt.script.stopReason ?? 'end_turn', ...(prompt.usage ? { usage: prompt.usage } : {}) } })
      if (current === prompt) current = null
    }
    const waitCancel = () => cancelRequested ? Promise.resolve() : new Promise(resolve => { cancelWaiter = resolve })

    // after：响应发出之后、在任何 prompt 之外的输出（agy 自行唤醒）。独立运行，drain 不等它。
    const startAfter = prompt => {
      const events = prompt.script.after
      if (!Array.isArray(events) || !events.length || prompt.afterStarted) return
      prompt.afterStarted = true
      void (async () => {
        log({ type: 'acp-after-start', index: prompt.index })
        for (const event of events) {
          if (event.delayMs) { await sleep(event.delayMs); continue }
          if (event.stderr) { process.stderr.write(event.stderr); continue }
          update(event)
        }
        log({ type: 'acp-after-done', index: prompt.index })
      })()
    }

    // 'done' | 'cancelled' | 'stopped'（退出或挂起，不再处理后续脚本）
    const runEvents = async (events, script) => {
      for (const event of events ?? []) {
        if (cancelRequested && script.onCancel !== 'ignore') return 'cancelled'
        if (event.delayMs) { await sleep(event.delayMs); continue }
        if (event.stderr) { process.stderr.write(event.stderr); continue }
        if (event.exit !== undefined) { exitAfterFlush(event.exit); return 'stopped' }
        if (event.waitForSteer) {
          if (!work.length) await new Promise(resolve => { steerWaiter = resolve })
          continue
        }
        if (event.waitForCancel) {
          await waitCancel()
          if (script.onCancel === 'ignore') { log({ type: 'acp-cancel-ignored' }); return 'stopped' }
          if (script.onCancel === 'exit') { exitAfterFlush(1); return 'stopped' }
          return 'cancelled'
        }
        if (event.request) {
          const answer = await request(event.request.method, event.request.params ?? {})
          log({ type: 'acp-answer', method: event.request.method, message: answer })
          continue
        }
        update(event)
      }
      return 'done'
    }

    const drain = async () => {
      if (draining) return
      draining = true
      while (work.length) {
        const prompt = work.shift()
        const outcome = await runEvents(prompt.script.events, prompt.script)
        if (outcome === 'stopped') { draining = false; return }
        if (outcome === 'cancelled') {
          for (const event of prompt.script.cancelEvents ?? []) update(event)
          const victims = [prompt, ...work.splice(0), ...(current && current !== prompt ? [current] : [])]
          for (const victim of victims) respondPrompt(victim, { result: { stopReason: 'cancelled', ...(victim.usage ? { usage: victim.usage } : {}) } })
          current = null
          cancelRequested = false
          startAfter(prompt)
          continue
        }
        // 脚本做完：仍是最新的 prompt 才由它结束；之后有追加的 prompt 时它早已结束，由追加的 prompt 接着做。
        if (prompt === current && !work.length) {
          finishPrompt(prompt)
          if (prompt.script.exitAfter !== undefined) { exitAfterFlush(prompt.script.exitAfter); draining = false; return }
        }
        if (prompt.done) startAfter(prompt)
      }
      draining = false
    }

    const onPrompt = message => {
      const blocks = (message.params && message.params.prompt) || []
      const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('')
      if (text === '/compact') { compact(message); return }
      const index = promptCounter++
      log({ type: 'acp-prompt', index, sessionId: message.params.sessionId, prompt: blocks })
      const script = scripts[index] ?? {}
      if (script.reject) {
        // 当场拒绝（例如内容不合法）：不影响进行中的 prompt（它在等追加时照常往下走）。
        reply(message.id, { error: script.reject })
        log({ type: 'acp-prompt-done', index, body: { error: script.reject } })
        if (steerWaiter) { const resolve = steerWaiter; steerWaiter = null; resolve() }
        return
      }
      const prompt = { id: message.id, index, script, usage: script.usage === undefined ? usage(index + 1) : script.usage, done: false }
      if (current && !current.done && current.script.steer !== false) {
        // 追加：上一个 prompt 立即结束，剩下的工作属于新 prompt。
        const body = { result: { stopReason: 'end_turn', ...(current.usage ? { usage: current.usage } : {}) } }
        if (script.steerBurst) {
          // 上一个 prompt 的响应与新 prompt 的头几条输出在同一次 stdout 写入里（快速的 agent 就会这样）。
          current.done = true
          log({ type: 'acp-prompt-done', index: current.index, body })
          process.stdout.write([JSON.stringify({ jsonrpc: '2.0', id: current.id, ...body }),
            ...script.steerBurst.map(event => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: event } })),
          ].join('\n') + '\n')
        } else respondPrompt(current, body)
      }
      current = prompt
      work.push(prompt)
      if (steerWaiter) { const resolve = steerWaiter; steerWaiter = null; resolve() }
      void drain()
    }

    const compact = async message => {
      const spec2 = spec.compact ?? {}
      log({ type: 'acp-compact', sessionId: message.params.sessionId })
      compacting = true
      try { await runCompact(message, spec2) } finally { compacting = false }
    }
    const runCompact = async (message, spec2) => {
      const outcome = await runEvents(spec2.events, spec2)
      if (outcome === 'stopped') return
      if (outcome !== 'cancelled' && spec2.waitForCancel) {
        await waitCancel()
        if (spec2.onCancel === 'ignore') { log({ type: 'acp-cancel-ignored' }); return }
        if (spec2.onCancel === 'exit') { exitAfterFlush(1); return }
      }
      if (outcome === 'cancelled' || spec2.waitForCancel) {
        cancelRequested = false
        reply(message.id, { result: { stopReason: 'cancelled', usage: usage(9) } })
        return
      }
      // 实测：压缩没有正文，之后的 usage_update 报的是压缩这次调用的用量。
      update({ sessionUpdate: 'usage_update', used: 999999, size: 1048576 })
      if (spec2.error) reply(message.id, { error: spec2.error })
      else reply(message.id, { result: { stopReason: spec2.stopReason ?? 'end_turn', usage: usage(9) } })
    }

    const rl = readline.createInterface({ input: process.stdin })
    rl.on('line', line => {
      let message
      try { message = JSON.parse(line) } catch { return }
      log({ type: 'acp-message', message })
      if (message.method === undefined && message.id !== undefined) {
        const resolve = waiting.get(message.id)
        if (resolve) { waiting.delete(message.id); resolve(message) }
        return
      }
      const params = message.params ?? {}
      switch (message.method) {
        case 'initialize':
          if (acp.noise) {
            write('agy acp: not a json line')
            write({ jsonrpc: '2.0', method: 'session/update', params: { note: 'notification' } })
            write({ jsonrpc: '2.0', id: 'srv-1', method: 'fs/read_text_file', params: { path: '/tmp/x' } })
          }
          if (spec.initializeError) return reply(message.id, { error: spec.initializeError })
          return reply(message.id, { result: { protocolVersion: 1, agentCapabilities: { loadSession: true,
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
            sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
            ...(spec.mcpCapabilities ? { mcpCapabilities: spec.mcpCapabilities } : {}) },
            authMethods: [], _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } } })
        case 'session/list': {
          if (acp.hang) return
          if (acp.listError) return reply(message.id, { error: acp.listError })
          if (acp.listResult !== undefined) return reply(message.id, { result: acp.listResult })
          const cursor = params.cursor
          const at = cursor === undefined ? 0 : Number(String(cursor).replace('cursor-', ''))
          const next = at + 1 < pages.length ? 'cursor-' + (acp.repeatCursor ? 1 : at + 1) : undefined
          return reply(message.id, { result: { sessions: pages[at] ?? [], ...(next ? { nextCursor: next } : {}) } })
        }
        case 'session/new': {
          if (spec.newError) return reply(message.id, { error: spec.newError })
          // 同一进程里第二次 session/new 换一个 ID（sess-1-2），重复建会话在测试里看得出来。
          newCount++
          const id = spec.newSessionId ?? 'sess-' + (spawnIndex + 1) + (newCount > 1 ? '-' + newCount : '')
          const respond = () => {
            sessionId = id
            reply(message.id, { result: { sessionId: id, _meta: { antigravity: { tier: spec.tier ?? { name: 'Antigravity Starter Quota', id: 'free-tier' } } } } })
            update({ sessionUpdate: 'usage_update', used: 0, size: 1048576 })
          }
          // newDelayMs：模拟慢的 session/new（项目 MCP 启动、访问谷歌后端）。
          if (spec.newDelayMs) setTimeout(respond, spec.newDelayMs)
          else respond()
          return
        }
        case 'session/resume': {
          if (spec.resumeError) return reply(message.id, { error: spec.resumeError })
          sessionId = params.sessionId
          const respond = () => reply(message.id, { result: { sessionId: spec.resumeReturnsSessionId ?? sessionId,
            _meta: { antigravity: { tier: spec.tier ?? { name: 'Antigravity Starter Quota', id: 'free-tier' } } } } })
          // resumeDelayMs：模拟慢的 session/resume（续接握手期间还能换模型）。
          if (spec.resumeDelayMs) setTimeout(respond, spec.resumeDelayMs)
          else respond()
          return
        }
        case 'session/set_model':
          if ((spec.badModels ?? []).includes(params.modelId)) {
            return reply(message.id, { error: { code: -32602, message: 'Unknown model ID: ' + params.modelId } })
          }
          return reply(message.id, { result: {} })
        case 'session/prompt':
          return onPrompt(message)
        case 'session/cancel':
          log({ type: 'acp-cancel' })
          // 空闲时的取消没有作用（实测 agy 只取消进行中的回合）。
          if (!current && !compacting) return
          cancelRequested = true
          if (cancelWaiter) { const resolve = cancelWaiter; cancelWaiter = null; resolve() }
          return
        default:
          if (message.method && message.id !== undefined) reply(message.id, { error: { code: -32601, message: 'Method not found' } })
      }
    })
    rl.on('close', () => {
      log({ type: 'acp-stdin-closed', index: spawnIndex })
      if (!spec.ignoreStdinClose) exitAfterFlush(0)
    })
    // 不肯退出的 ACP 服务：stdin 关闭后仍然留着。
    if (spec.ignoreStdinClose) setInterval(() => {}, 1000)
  }
} else {
  log({ type: 'unexpected-argv', argv })
  process.stderr.write('fake agy: unsupported arguments\n', () => process.exit(2))
}
`

export interface FakeAgyLogEntry {
  type: string
  index?: number
  argv?: string[]
  message?: any
  env?: Record<string, string | null>
  cwd?: string
  pid?: number
  prompt?: any[]
  sessionId?: string
  method?: string
  body?: any
}

/** 在 dir 下写出可执行的假 agy，返回路径。 */
export function writeFakeAgy(dir: string): string {
  const path = join(dir, 'agy')
  writeFileSync(path, `#!${process.execPath}\n${FAKE_SOURCE}`)
  chmodSync(path, 0o755)
  return path
}

/** 一个场景：独立目录（也作工作目录）、注入假 agy 的环境变量和日志读取。 */
export function fakeAgyCase(root: string, name: string, spec: object): { dir: string; env: Record<string, string>; log(): FakeAgyLogEntry[] } {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  const scenarioPath = join(dir, 'scenario.json')
  const logPath = join(dir, 'log.jsonl')
  writeFileSync(scenarioPath, JSON.stringify(spec))
  return {
    dir,
    env: { FAKE_AGY_SCENARIO: scenarioPath, FAKE_AGY_LOG: logPath },
    log: () => existsSync(logPath)
      ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [],
  }
}
