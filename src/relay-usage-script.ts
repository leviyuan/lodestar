import { spawn } from 'node:child_process'
import { scrubAgentHostEnv } from './agent-env'
import type { RelayConfig } from './config'
import { terminateProcessTree } from './process-tree'
import type { UsageSnapshotUnified, UsageWindowUnified } from './token-source'
import { boundedRetryAfterMs } from './usage-cache'

const SCRIPT_TIMEOUT_MS = 15_000
const MAX_OUTPUT_CHARS = 1_000_000
// A reset before 2000 is epoch seconds read as milliseconds, not a real reset time.
const EARLIEST_RESET_MS = Date.UTC(2000, 0, 1)

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** ISO 8601 text or epoch milliseconds (a JSON Date); anything else is MISS. */
function resetDate(value: unknown): Date | null {
  const ms = typeof value === 'string' ? Date.parse(value) : finite(value) ? value : Number.NaN
  return Number.isFinite(ms) && ms >= EARLIEST_RESET_MS ? new Date(ms) : null
}

/** The same typed window as built-in sources: a non-object is invalid output,
 * an unusable percentage or reset time is MISS. */
function windowOf(value: unknown): UsageWindowUnified {
  if (!object(value)) throw new Error('余额脚本返回格式无效')
  return {
    kind: typeof value.kind === 'string' ? value.kind : '',
    label: typeof value.label === 'string' ? value.label : '',
    percent: finite(value.percent) && value.percent >= 0 ? value.percent : null,
    resetsAt: resetDate(value.resetsAt),
    ...(finite(value.used) ? { used: value.used } : {}),
    ...(finite(value.total) ? { total: value.total } : {}),
    ...(Array.isArray(value.models) && value.models.every(model => typeof model === 'string') ? { models: value.models } : {}),
    ...(typeof value.notStarted === 'boolean' ? { notStarted: value.notStarted } : {}),
  }
}

/** The last 500 characters of the script's stderr, appended to a failure reason. Reasons are
 * shown on panels, so the API key (and its JSON-escaped form) is replaced before cutting. */
function stderrTail(stderr: string, apiKey: string | undefined): string {
  let text = stderr
  const key = apiKey?.trim()
  if (key) for (const form of new Set([key, JSON.stringify(key).slice(1, -1)])) text = text.split(form).join('[redacted]')
  text = text.replace(/\s+/g, ' ').trim()
  return text ? `（stderr：${text.length > 500 ? `…${text.slice(-500)}` : text}）` : ''
}

function snapshotOf(parsed: unknown): UsageSnapshotUnified {
  if (!object(parsed) || typeof parsed.state !== 'string' || !Array.isArray(parsed.windows)) {
    throw new Error('余额脚本返回格式无效')
  }
  if (!['ok', 'no_credentials', 'not_applicable', 'rate_limited', 'network'].includes(parsed.state)) {
    throw new Error(`余额脚本返回未知状态: ${parsed.state}`)
  }
  // Footers and panels format these amounts directly.
  const { balance, quota } = parsed
  if (balance !== undefined && !(object(balance) && finite(balance.remaining) && typeof balance.currency === 'string')
    || quota !== undefined && !(object(quota) && (quota.remaining === null || finite(quota.remaining))
      && (quota.limit === null || finite(quota.limit)) && typeof quota.currency === 'string')) {
    throw new Error('余额脚本返回格式无效')
  }
  const { retryAfterMs, ...rest } = parsed
  const retry = boundedRetryAfterMs(retryAfterMs)
  const snapshot = { ...rest, windows: parsed.windows.map(windowOf),
    ...(retry === undefined ? {} : { retryAfterMs: retry }) } as unknown as UsageSnapshotUnified
  if (snapshot.state === 'not_applicable' && !snapshot.kind) snapshot.kind = 'balance'
  return snapshot
}

/** Execute the optional balance script without a shell. The key is sent only
 * through stdin and never appears in argv or diagnostic text. */
export async function readRelayUsage(siteId: string, cfg: RelayConfig, protocol: string): Promise<UsageSnapshotUnified> {
  const script = cfg.balance_script?.trim()
  if (!script) return { state: 'not_applicable', kind: 'balance', windows: [], reason: '未配置余额脚本' }
  const input = JSON.stringify({ site_id: siteId, base_url: cfg.base_url ?? '', protocol,
    api_key: cfg.api_key ?? '' })
  return new Promise<UsageSnapshotUnified>((resolve) => {
    let stdout = '', stderr = '', settled = false
    // Like Agent processes, the script never sees the daemon's own secrets and state paths.
    // Its own process group (Windows: taskkill /T): what the script started, such as a hanging curl, is stopped with it.
    const child = spawn(script, [], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: process.platform !== 'win32',
      env: scrubAgentHostEnv({ ...process.env, LODESTAR_RELAY_USAGE: '1' }) })
    const finish = (value: UsageSnapshotUnified) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value) } }
    const stop = (reason: string) => {
      if (!terminateProcessTree(child, 'SIGTERM')) {
        try { process.kill(-child.pid!, 'SIGTERM') } catch { child.kill('SIGTERM') }
      }
      // A grandchild that inherited the pipes can outlive the script; release our ends now.
      child.stdout.destroy(); child.stderr.destroy()
      stdout = ''
      finish({ state: 'network', windows: [], reason })
    }
    const timer = setTimeout(() => stop(`余额脚本超时${stderrTail(stderr, cfg.api_key)}`), SCRIPT_TIMEOUT_MS)
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (settled) return
      stdout += chunk
      if (stdout.length > MAX_OUTPUT_CHARS) stop('余额脚本输出超过 1MB')
    })
    child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 16_384) stderr = stderr.slice(-16_384) })
    child.once('error', error => finish({ state: 'network', windows: [], reason: error.message }))
    child.once('close', code => {
      if (settled) return
      if (code !== 0) return finish({ state: 'network', windows: [], reason: `余额脚本退出码 ${code ?? 'MISS'}${stderrTail(stderr, cfg.api_key)}` })
      try {
        finish(snapshotOf(JSON.parse(stdout)))
      } catch (error) {
        finish({ state: 'network', windows: [], reason: `${error instanceof Error ? error.message : String(error)}${stderrTail(stderr, cfg.api_key)}` })
      }
    })
    // A script that never reads its input may exit first. That write failure must stay
    // here: the exit code and output decide the result, and an unhandled stream error
    // would otherwise take the daemon down.
    child.stdin.on('error', () => {})
    child.stdin.end(input + '\n')
  })
}
