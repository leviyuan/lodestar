/**
 * 测试用的假 agy：一个以当前 Bun 运行的可执行脚本，读取 stdin 的 NDJSON，按场景文件回放
 * `init` / `step_update` / `result`，并把 argv、输入、信号写进日志，供 AgyProcess 与 Session 测试使用。
 * 场景字段见脚本：`spawns`（按启动次序）、`turns`（按输入次序）、`initAtStart`、`exitAtStart`、
 * `stderr`、`startupResult`、`ignoreSigterm`、`omitConversationId`、`stdinCloseExitDelayMs`；回合字段 `events`、`result`、
 * `waitForSigint`、`exitAfterInterruptMs`、`exitAfter`、`stderr`。
 *
 * `agy acp`（换行分隔 JSON-RPC）：场景 `acp` 的 `sessions`（单页）或 `pages`（按游标分页）、`repeatCursor`、
 * `initializeError`、`listError`、`listResult`（原样作为 result）、`hang`（不回 session/list）、`noise`（先发非 JSON 行、
 * 通知和一个服务端请求）、`exitAtStart`、`stderr`、`ignoreStdinClose`、`ignoreSigterm`。
 * `agy -p /compact --conversation <id> --output-format json`：场景 `compact`（或按调用次序的 `compacts`）的
 * `status`（默认 SUCCESS）、`error`、`usage`、`numTurns`、`conversationId`、`exitCode`、`stdout`（原样输出）、
 * `stderr`、`delayMs`、`hang`、`ignoreSigint`、`ignoreSigterm`。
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
const usage = n => ({ input_tokens: 1000 * n, output_tokens: 100 * n, thinking_tokens: 40 * n, cache_read_tokens: 400 * n, total_tokens: 1100 * n })

const readLog = () => fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
const flag = name => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : undefined }

if (argv[0] === 'models') {
  const models = scenario.models ?? {}
  log({ type: 'models', argv, cwd: process.cwd() })
  if (models.stderr) process.stderr.write(models.stderr)
  process.stdout.write(models.stdout ?? '', () => exitAfterFlush(models.exitCode ?? 0))
} else if (argv[0] === 'acp') {
  const acp = scenario.acp ?? {}
  log({ type: 'acp', argv, cwd: process.cwd(), pid: process.pid })
  if (acp.stderr) process.stderr.write(acp.stderr)
  if (acp.exitAtStart !== undefined) {
    setTimeout(() => exitAfterFlush(acp.exitAtStart), 10)
  } else {
    if (acp.ignoreSigterm) process.on('SIGTERM', () => log({ type: 'acp-sigterm-ignored' }))
    const pages = acp.pages ?? [acp.sessions ?? []]
    const rl = readline.createInterface({ input: process.stdin })
    rl.on('line', line => {
      let message
      try { message = JSON.parse(line) } catch { return }
      log({ type: 'acp-message', message })
      const reply = body => write({ jsonrpc: '2.0', id: message.id, ...body })
      if (message.method === 'initialize') {
        if (acp.noise) {
          write('agy acp: not a json line')
          write({ jsonrpc: '2.0', method: 'session/update', params: { note: 'notification' } })
          write({ jsonrpc: '2.0', id: 'srv-1', method: 'fs/read_text_file', params: { path: '/tmp/x' } })
        }
        if (acp.initializeError) return reply({ error: acp.initializeError })
        return reply({ result: { protocolVersion: 1, agentCapabilities: { loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} } },
          authMethods: [], _meta: { antigravity: { systemPrompt: { append: true } } } } })
      }
      if (message.method === 'session/list') {
        if (acp.hang) return
        if (acp.listError) return reply({ error: acp.listError })
        if (acp.listResult !== undefined) return reply({ result: acp.listResult })
        const cursor = message.params && message.params.cursor
        const at = cursor === undefined ? 0 : Number(String(cursor).replace('cursor-', ''))
        const next = at + 1 < pages.length ? 'cursor-' + (acp.repeatCursor ? 1 : at + 1) : undefined
        return reply({ result: { sessions: pages[at] ?? [], ...(next ? { nextCursor: next } : {}) } })
      }
      if (message.method && message.id !== undefined) reply({ error: { code: -32601, message: 'Method not found' } })
    })
    rl.on('close', () => {
      log({ type: 'acp-stdin-closed' })
      if (!acp.ignoreStdinClose) exitAfterFlush(0)
    })
    // 不肯退出的 ACP 服务：stdin 关闭后仍然留着。
    if (acp.ignoreStdinClose) setInterval(() => {}, 1000)
  }
} else if (argv[0] === '-p') {
  const index = readLog().filter(entry => entry.type === 'compact').length
  const specs = scenario.compacts ?? [scenario.compact ?? {}]
  const spec = specs[Math.min(index, specs.length - 1)] ?? {}
  const conversation = flag('--conversation')
  log({ type: 'compact', index, argv, cwd: process.cwd(), pid: process.pid, env: {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null, LODESTAR_DATA_DIR: process.env.LODESTAR_DATA_DIR ?? null } })
  process.on('SIGINT', () => { log({ type: 'compact-sigint', index }); if (!spec.ignoreSigint) exitAfterFlush(130) })
  process.on('SIGTERM', () => { log({ type: 'compact-sigterm', index }); if (!spec.ignoreSigterm) exitAfterFlush(143) })
  const run = async () => {
    if (spec.hang) { setInterval(() => {}, 1000); return }
    if (spec.delayMs) await sleep(spec.delayMs)
    if (spec.stderr) process.stderr.write(spec.stderr)
    if (spec.stdout !== undefined) {
      process.stdout.write(spec.stdout, () => exitAfterFlush(spec.exitCode ?? 0))
      return
    }
    const status = spec.status ?? 'SUCCESS'
    // 实测 1.5.20：成功的 /compact 没有正文，stderr 提示 run ended with no output。
    if (status === 'SUCCESS') process.stderr.write('warning: run ended with no output and no recorded error\n')
    write({ conversation_id: spec.conversationId ?? conversation, status, response: '', duration_seconds: 2.5,
      num_turns: spec.numTurns ?? 3, usage: spec.usage ?? usage(3), ...(spec.error !== undefined ? { error: spec.error } : {}) })
    exitAfterFlush(spec.exitCode ?? (status === 'SUCCESS' ? 0 : 1))
  }
  run()
} else {
  const index = readLog().filter(entry => entry.type === 'spawn').length
  const spawns = scenario.spawns ?? [scenario]
  const spec = spawns[Math.min(index, spawns.length - 1)]
  const conversation = flag('--conversation') ?? spec.conversationId ?? 'conv-' + (index + 1)
  log({ type: 'spawn', index, argv, cwd: process.cwd(), env: {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null,
    LODESTAR_DATA_DIR: process.env.LODESTAR_DATA_DIR ?? null,
    FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET ?? null,
    LODESTAR_AGENT_ROLE: process.env.LODESTAR_AGENT_ROLE ?? null,
  } })
  if (spec.ignoreSigterm) process.on('SIGTERM', () => log({ type: 'sigterm-ignored', index }))
  if (spec.stderr) process.stderr.write(spec.stderr)
  if (spec.startupResult) write({ event: 'result', result: spec.startupResult })
  if (spec.exitAtStart !== undefined) {
    setTimeout(() => exitAfterFlush(spec.exitAtStart), 10)
  } else {
    let initSent = false
    const init = () => {
      if (initSent) return
      initSent = true
      write({ event: 'init', conversation_id: spec.omitConversationId ? undefined : spec.initConversationId ?? conversation, init: {
        cwd: process.cwd(), tools: ['run_command', 'view_file'], model: flag('--model'),
        permission_mode: argv.includes('--dangerously-skip-permissions') ? 'always-proceed' : 'request-review' } })
    }
    if (spec.initAtStart !== false) init()
    const turns = spec.turns ?? []
    let turnIndex = 0
    let pendingSigint = null
    process.on('SIGINT', () => {
      log({ type: 'sigint', index })
      const resume = pendingSigint
      pendingSigint = null
      if (resume) resume()
      else if (spec.sigintWhenIdle === 'exit') exitAfterFlush(130)
    })
    const queue = []
    let busy = false
    const runTurn = async line => {
      busy = true
      log({ type: 'stdin', index, message: JSON.parse(line) })
      init()
      const turn = turns[turnIndex++] ?? {}
      const n = turnIndex
      for (const event of turn.events ?? []) {
        if (event.delayMs) await sleep(event.delayMs)
        else write(event)
      }
      if (turn.stderr) process.stderr.write(turn.stderr)
      if (turn.waitForSigint) {
        await new Promise(resolve => { pendingSigint = resolve })
        if (turn.waitForSigint === 'exit') return exitAfterFlush(130)
        if (turn.waitForSigint === 'ignore') return
        write({ event: 'result', result: { conversation_id: spec.omitConversationId ? undefined : conversation, status: 'INTERRUPTED', response: '',
          duration_seconds: 1, num_turns: n, usage: usage(n) } })
        if (turn.exitAfterInterruptMs !== undefined) setTimeout(() => exitAfterFlush(130), turn.exitAfterInterruptMs)
      } else if (turn.result !== null) {
        write({ event: 'result', result: { conversation_id: spec.omitConversationId ? undefined : conversation, status: 'SUCCESS', response: 'ok',
          duration_seconds: n, num_turns: n, usage: usage(n), ...(turn.result ?? {}) } })
      }
      if (turn.exitAfter !== undefined) return exitAfterFlush(turn.exitAfter)
      busy = false
      if (queue.length) runTurn(queue.shift())
    }
    const rl = readline.createInterface({ input: process.stdin })
    rl.on('line', line => { if (busy) queue.push(line); else runTurn(line) })
    rl.on('close', () => {
      log({ type: 'stdin-closed', index })
      const wait = () => busy ? setTimeout(wait, 10) : exitAfterFlush(0)
      if (spec.stdinCloseExitDelayMs) setTimeout(wait, spec.stdinCloseExitDelayMs)
      else wait()
    })
  }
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
