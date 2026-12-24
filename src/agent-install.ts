import { execFile } from 'node:child_process'
import { realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'cross-spawn'

const REGISTRY = 'https://registry.npmjs.org'

/** Cleanup must not race an installer whose process tree may still own EXEs. */
export class AgentInstallTerminationError extends Error {}

/** Names the npm PID inside its staging directory while it runs, so a later sweep
 * can tell whether a preserved directory's installer is still alive. Removed on success. */
export const AGENT_INSTALLER_RECORD = '.lodestar-installer.json'

export function terminateWindowsInstaller(pid: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.reject(new Error(`Invalid npm installer PID: ${pid}`))
  return new Promise((resolve, reject) => {
    // npm.cmd is a shell wrapper. Target only this installer's exact tree;
    // killing the wrapper alone leaves npm/postinstall holding native files.
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`taskkill npm installer PID ${pid} failed: ${error.message}\n${stdout}${stderr}`))
      else resolve()
    })
  })
}

/** npm 12 names each package whose install scripts it skipped, on a successful install too:
 * `npm warn install-scripts   koffi@3.1.1 (install: …)`. */
const SKIPPED_SCRIPTS = /^npm warn install-scripts\s+(\S+@\d\S*) \(/gm

/** `allow-scripts` in the environment is meant for global installs; npm 12 rejects every
 * project install that sees it. This install states its approvals in its own manifest. */
function installerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^npm_config_allow[-_]scripts$/i.test(name)))
}

/** Resolves to the packages whose install scripts npm skipped. */
export async function installAgentPackages(directory: string, signal?: AbortSignal, options: {
  platform?: NodeJS.Platform
  spawn?: typeof spawn
  terminateWindows?: (pid: number) => Promise<void>
  timeoutMs?: number
  terminationTimeoutMs?: number
} = {}): Promise<string[]> {
  signal?.throwIfAborted()
  // npm 10 can treat an aliased --prefix (for example /var vs /private/var)
  // as a linked project and silently drop root overrides. Use one physical
  // directory for both the project root and cwd before dependency resolution.
  directory = realpathSync(directory)
  const platform = options.platform ?? process.platform
  const timeoutMs = options.timeoutMs ?? 300_000
  const terminationTimeoutMs = options.terminationTimeoutMs ?? 10_000
  return await new Promise((resolve, reject) => {
    const child = (options.spawn ?? spawn)('npm', ['install', '--prefix', directory, '--include=optional', '--no-fund', '--no-audit', `--registry=${REGISTRY}`],
      { cwd: directory, env: installerEnv(process.env), stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true })
    let output = ''
    let failure: Error | undefined
    let termination: Promise<void> | undefined
    let settled = false
    let closed = false
    let terminationTimer: ReturnType<typeof setTimeout> | undefined
    const record = join(directory, AGENT_INSTALLER_RECORD)
    const capture = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16_384) }
    child.stdout!.on('data', capture)
    child.stderr!.on('data', capture)
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (terminationTimer) clearTimeout(terminationTimer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve([...new Set(Array.from(output.matchAll(SKIPPED_SCRIPTS), match => match[1]!))])
    }
    const unconfirmed = (detail: string) => new AgentInstallTerminationError(
      `${failure?.message ?? 'Agent runtime install failed'}; npm installer PID ${child.pid ?? 'MISS'} termination unconfirmed: ${detail}; partial directory retained: ${directory}\n${output}`,
    )
    const cancel = (reason: string) => {
      if (settled || closed || termination) return
      failure ??= new Error(reason)
      terminationTimer = setTimeout(() => finish(unconfirmed(`stdio did not close within ${terminationTimeoutMs}ms`)), terminationTimeoutMs)
      termination = Promise.resolve().then(async () => {
        if (closed) throw new Error('installer closed before process-tree termination started')
        if (!child.pid) throw new Error('installer PID unavailable')
        if (platform === 'win32') await (options.terminateWindows ?? terminateWindowsInstaller)(child.pid)
        else if (!child.kill('SIGTERM')) throw new Error('npm installer rejected SIGTERM')
      })
      void termination.catch(error => finish(unconfirmed(error instanceof Error ? error.message : String(error))))
    }
    const onAbort = () => cancel('Agent runtime install aborted')
    const timer = setTimeout(() => cancel(`Agent runtime install timed out after ${timeoutMs}ms`), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', error => {
      failure ??= error
      if (!child.pid) finish(new Error(`${error.message}\n${output}`))
    })
    child.once('close', async (code, exitSignal) => {
      closed = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      try { await termination }
      catch (error) {
        finish(unconfirmed(error instanceof Error ? error.message : String(error)))
        return
      }
      if (failure || code !== 0) {
        finish(new Error(`${failure?.message ?? `npm install exited code=${code} signal=${exitSignal}`}\n${output}`))
        return
      }
      try { rmSync(record, { force: true }) }
      catch (error) { finish(new Error(`installer record cleanup failed: ${error instanceof Error ? error.message : String(error)}`)); return }
      finish()
    })
    if (child.pid) {
      try { writeFileSync(record, JSON.stringify({ pid: child.pid }) + '\n', { mode: 0o600 }) }
      catch (error) { cancel(`installer record could not be written: ${error instanceof Error ? error.message : String(error)}`) }
    }
    if (signal?.aborted) onAbort()
  })
}
