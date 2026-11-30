/**
 * `agy acp`（Antigravity CLI 的官方 Agent Client Protocol 服务）的客户端：换行分隔的 JSON-RPC 2.0，经子进程的
 * stdin/stdout 收发。主会话进程（`AgyProcess`）与历史会话列表（`listAgyConversations`）共用。
 *
 * 只管进程与报文：spawn、逐行解析、请求与响应配对、服务端请求与通知分发、stderr 末尾（只在内存里，失败时给用户看，
 * 不写日志），以及按「关闭 stdin → SIGTERM → SIGKILL」结束进程。协议语义（会话、回合、提问）由调用方处理。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import { logDiagnostic } from './log'
import { terminateProcessTree } from './process-tree'

/** 服务端请求的 ID：agy 发来的请求用字符串 ID（实测 elicitation/create 为 `"1"`），也可能是数字。 */
export type AcpId = string | number

/** JSON-RPC 错误响应。`message` 是给用户看的「原生说明 (code N)」。 */
export class AgyAcpRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | null,
    readonly nativeMessage: string,
    readonly data?: unknown,
  ) {
    super(acpErrorText({ code, message: nativeMessage }))
    this.name = 'AgyAcpRpcError'
  }
}

/** 进程在请求得到响应之前就结束了（退出、spawn 失败或被停止）。 */
export class AgyAcpClosedError extends Error {
  constructor(readonly method: string) {
    super(`agy acp 在 ${method} 返回前已结束`)
    this.name = 'AgyAcpClosedError'
  }
}

/** 请求等待超时（只用于有时限的控制请求；回合请求不设时限）。 */
export class AgyAcpTimeoutError extends Error {
  constructor(readonly method: string, readonly timeoutMs: number) {
    super(`agy acp ${method} 超时（${Math.round(timeoutMs / 1000)}s）`)
    this.name = 'AgyAcpTimeoutError'
  }
}

/** JSON-RPC error 对象 → `原生说明 (code N)`；缺字段写 MISS。 */
export function acpErrorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>
    const message = typeof record.message === 'string' ? record.message.trim() : ''
    const code = typeof record.code === 'number' ? ` (code ${record.code})` : ''
    if (message || code) return `${message || 'MISS'}${code}`
  }
  return typeof error === 'string' && error.trim() ? error.trim() : 'MISS'
}

export interface AgyAcpHandlers {
  /** 没有 id 的通知（如 `session/update`）。 */
  onNotification?(method: string, params: unknown): void
  /** 服务端请求。未提供时一律回 -32601；提供时由处理方自己 respond/respondError（可以异步）。 */
  onRequest?(id: AcpId, method: string, params: unknown): void
  /** 进程退出（stdout 可能还没排空）。 */
  onExit?(code: number | null, signal: string | null): void
  /** 进程结束且输出已排空（或 spawn 失败）。先于未决请求的拒绝调用，调用方可据此给出更准确的原因。 */
  onClose?(): void
}

export interface AgyAcpOptions {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string | undefined>
  /** `exit` 之后等 stdout 排空（`close`）的上限：后台孙进程可能一直占着管道。 */
  closeAfterExitMs?: number
  handlers?: AgyAcpHandlers
}

/** 响应的结算回调：在解析到响应那一行时同步调用（error 为 null 表示成功）。 */
export type AcpSettle = (error: Error | null, result?: unknown) => void

interface Pending {
  method: string
  settle: AcpSettle
  timer: ReturnType<typeof setTimeout> | null
}

/** 一行 JSON：U+2028/2029 虽是合法 JSON，也转义掉，保证一条报文就是一行。 */
function jsonLine(value: unknown): string {
  const lineSeparator = new RegExp(String.fromCharCode(0x2028), 'g')
  const paragraphSeparator = new RegExp(String.fromCharCode(0x2029), 'g')
  return JSON.stringify(value).replace(lineSeparator, '\\u2028').replace(paragraphSeparator, '\\u2029') + '\n'
}

/**
 * 一个 `agy acp` 子进程。构造即 spawn（同步失败直接抛出，交给调用方说明）；异步的 spawn 失败（ENOENT 等）记在
 * `spawnError`，随后按结束处理。
 */
export class AgyAcpConnection {
  readonly child: ChildProcess
  stderr = ''
  exited = false
  closed = false
  exitCode: number | null = null
  exitSignal: string | null = null
  spawnError: NodeJS.ErrnoException | null = null
  /** 进程结束且输出排空后 resolve。 */
  readonly done: Promise<void>
  private finishDone!: () => void
  private nextId = 0
  private readonly pending = new Map<number, Pending>()
  private readonly handlers: AgyAcpHandlers
  private readonly closeAfterExitMs: number
  private closeTimer: ReturnType<typeof setTimeout> | null = null

  constructor(opts: AgyAcpOptions) {
    this.handlers = opts.handlers ?? {}
    this.closeAfterExitMs = opts.closeAfterExitMs ?? 2_000
    this.done = new Promise<void>(resolve => { this.finishDone = resolve })
    this.child = spawn(opts.command, opts.args, {
      cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true,
    })
    const child = this.child
    child.stdin?.on('error', () => {}) // EPIPE after an exit; the exit itself reports the failure
    // 按流解码：跨读取块的多字节字符（中文报错、AGY_ERROR 里的说明）不会被切成替换字符；截尾也不从代理对中间切开。
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      const tail = (this.stderr + chunk).slice(-8192)
      this.stderr = /^[\uDC00-\uDFFF]/.test(tail) ? tail.slice(1) : tail
    })
    if (child.stdout) {
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => this.onLine(line))
    }
    child.on('error', (error: NodeJS.ErrnoException) => {
      this.spawnError ??= error
      // 没能启动（没有 pid）的进程不会再有 exit/close。
      if (child.pid === undefined) setImmediate(() => this.onClosed())
    })
    child.on('exit', (code, signal) => {
      this.exited = true
      this.exitCode = code
      this.exitSignal = signal
      try { this.handlers.onExit?.(code, signal) } catch { logDiagnostic('agy-acp: exit handler failed') }
      this.closeTimer = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        this.onClosed()
      }, this.closeAfterExitMs)
      this.closeTimer.unref?.()
    })
    child.on('close', (code, signal) => {
      this.exited = true
      this.exitCode ??= code
      this.exitSignal ??= signal
      this.onClosed()
    })
  }

  get pid(): number | undefined { return this.child.pid }

  /** 发请求；响应 error 时以 `AgyAcpRpcError` 拒绝，进程先结束时以 `AgyAcpClosedError` 拒绝。
   * Promise 的后续在微任务里才运行：响应之后同一批输出里的通知会先被处理。顺序要紧的请求用 `call`。 */
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.call(method, params, (error, result) => error ? reject(error) : resolve(result), timeoutMs)
    })
  }

  /**
   * 与 `request` 相同，但在解析到响应那一行时同步回调 `settle`：它与随后同一批输出里的通知、服务端请求保持线上的
   * 先后顺序（例如回合中追加时，较早 prompt 的响应必须先于属于新 prompt 的输出处理）。进程已结束时异步回调关闭错误。
   */
  call(method: string, params: unknown, settle: AcpSettle, timeoutMs?: number): void {
    if (this.closed) {
      queueMicrotask(() => {
        try { settle(new AgyAcpClosedError(method)) }
        catch { logDiagnostic('agy-acp: response handler failed') }
      })
      return
    }
    const id = ++this.nextId
    const entry: Pending = { method, settle, timer: null }
    if (timeoutMs !== undefined) {
      entry.timer = setTimeout(() => {
        if (this.pending.get(id) !== entry) return
        this.pending.delete(id)
        // 与按行结算一样隔离回调异常：计时器里抛出的错误不能逃进 daemon。
        try { entry.settle(new AgyAcpTimeoutError(method, timeoutMs)) }
        catch { logDiagnostic('agy-acp: response handler failed') }
      }, timeoutMs)
      entry.timer.unref?.()
    }
    this.pending.set(id, entry)
    // 写不进去说明进程已经（或正要）结束：留着这个请求，由随后的结束（close / spawn 失败）以准确的原因拒绝它，
    // 不抢先报一个笼统的写入失败。
    if (!this.write({ jsonrpc: '2.0', id, method, params })) logDiagnostic('agy-acp: request not written')
  }

  /** 发通知（没有响应）。写入失败返回 false。 */
  notify(method: string, params: unknown): boolean {
    return this.write({ jsonrpc: '2.0', method, params })
  }

  respond(id: AcpId, result: unknown): boolean {
    return this.write({ jsonrpc: '2.0', id, result })
  }

  respondError(id: AcpId, code: number, message: string): boolean {
    return this.write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  private write(message: unknown): boolean {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed || this.child.stdin.writableEnded) return false
    try {
      this.child.stdin.write(jsonLine(message))
      return true
    } catch {
      return false
    }
  }

  signal(signal: NodeJS.Signals): void {
    if (this.closed || this.child.pid === undefined) return
    // Windows has no SIGTERM/SIGINT: end the whole tree.
    if (terminateProcessTree(this.child, signal)) return
    try { this.child.kill(signal) } catch {}
  }

  /** `done` 在 `ms` 内是否到来。 */
  closedWithin(ms: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(true)
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(this.closed), Math.max(0, ms))
      timer.unref?.()
      void this.done.then(() => { clearTimeout(timer); resolve(true) })
    })
  }

  /**
   * 关闭 stdin 让它自行退出（agy 会先把会话写完）；`stdinMs` 内没退出就 SIGTERM，`termMs` 内还没退出就 SIGKILL，
   * 再等 `killMs`。返回进程是否确认结束。
   */
  async stop(timing: { stdinMs: number; termMs: number; killMs: number }): Promise<boolean> {
    if (this.closed || this.child.pid === undefined) return this.closed || this.child.pid === undefined
    try { this.child.stdin?.end() } catch {}
    if (await this.closedWithin(timing.stdinMs)) return true
    this.signal('SIGTERM')
    if (await this.closedWithin(timing.termMs)) return true
    this.signal('SIGKILL')
    return await this.closedWithin(timing.killMs)
  }

  private onClosed(): void {
    if (this.closed) return
    this.closed = true
    this.exited = true
    if (this.closeTimer) clearTimeout(this.closeTimer)
    this.closeTimer = null
    try { this.handlers.onClose?.() } catch { logDiagnostic('agy-acp: close handler failed') }
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      if (entry.timer) clearTimeout(entry.timer)
      try { entry.settle(new AgyAcpClosedError(entry.method)) }
      catch { logDiagnostic('agy-acp: response handler failed') }
    }
    this.finishDone()
  }

  private onLine(line: string): void {
    const text = line.trim()
    if (!text) return
    let message: Record<string, unknown>
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        logDiagnostic('agy-acp: non-object message')
        return
      }
      message = parsed as Record<string, unknown>
    } catch {
      logDiagnostic('agy-acp: non-JSON line')
      return
    }
    const id = message.id
    const hasId = id !== undefined && id !== null
    if (typeof message.method === 'string') {
      if (hasId) {
        if (typeof id !== 'string' && typeof id !== 'number') {
          logDiagnostic('agy-acp: request with invalid id')
          return
        }
        if (!this.handlers.onRequest) {
          this.respondError(id, -32601, 'Method not supported by Lodestar')
          return
        }
        try { this.handlers.onRequest(id, message.method, message.params) }
        catch {
          logDiagnostic('agy-acp: request handler failed')
          this.respondError(id, -32603, 'Lodestar failed to handle the request')
        }
        return
      }
      try { this.handlers.onNotification?.(message.method, message.params) }
      catch { logDiagnostic('agy-acp: notification handler failed') }
      return
    }
    if (typeof id !== 'number') return
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    if (entry.timer) clearTimeout(entry.timer)
    try {
      if (message.error !== undefined && message.error !== null) {
        const error = message.error as Record<string, unknown>
        entry.settle(new AgyAcpRpcError(entry.method, typeof error?.code === 'number' ? error.code : null,
          typeof error?.message === 'string' ? error.message.trim() : '', error?.data))
        return
      }
      entry.settle(null, message.result)
    } catch { logDiagnostic('agy-acp: response handler failed') }
  }
}
