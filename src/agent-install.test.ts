import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, expect, test } from 'bun:test'
import { AGENT_INSTALLER_RECORD, AgentInstallTerminationError, installAgentPackages, terminateWindowsInstaller } from './agent-install'

/** Windows CI (src/AGENTS.md): settle first, then assert. Bun on Windows can spin inside
 * expect(promise).rejects while the promise waits on a timer or a retry. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  const outcome = await promise.then(() => undefined, (error: unknown) => error)
  if (!(outcome instanceof Error)) throw new Error('expected the promise to reject')
  return outcome
}

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function installer() {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-agent-installer-')); roots.push(root)
  const directory = join(root, 'staging'); mkdirSync(directory)
  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    stdout: new PassThrough(), stderr: new PassThrough(),
    kill: (_signal?: string) => { throw new Error('Windows cancellation must not kill only the npm wrapper') },
  })
  let spawns = 0
  const calls: { args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = []
  const spawn = ((command: string, args: string[], options: any) => {
    spawns++
    calls.push({ args, cwd: options.cwd, env: options.env })
    expect(command).toBe('npm')
    expect(args).toContain('--prefix')
    expect(options.shell).toBe(false)
    return child
  }) as unknown as NonNullable<Parameters<typeof installAgentPackages>[2]>['spawn']
  return { root, directory, child, spawn, calls, spawns: () => spawns }
}

test('an already-aborted update never starts npm', async () => {
  const h = installer()
  const controller = new AbortController()
  controller.abort(new Error('already stopped'))
  expect((await rejection(installAgentPackages(h.directory, controller.signal, { spawn: h.spawn }))).message).toContain('already stopped')
  expect(h.spawns()).toBe(0)
})

test('Windows abort waits for both its exact installer tree and stdio to finish', async () => {
  const h = installer()
  const controller = new AbortController()
  let releaseTree!: () => void
  const tree = new Promise<void>(resolve => { releaseTree = resolve })
  const pids: number[] = []
  let settled = false
  const installing = installAgentPackages(h.directory, controller.signal, {
    platform: 'win32', spawn: h.spawn,
    terminateWindows: async pid => { pids.push(pid); await tree },
  })
  const failed = installing.catch(error => { settled = true; return error })
  controller.abort()
  await Promise.resolve()
  expect(pids).toEqual([12345])
  h.child.emit('close', 1, null)
  await Promise.resolve()
  expect(settled).toBe(false)
  releaseTree()
  const error = await failed
  expect(error.message).toContain('install aborted')
  expect(error).not.toBeInstanceOf(AgentInstallTerminationError)
})

test('Windows installation timeout also terminates the installer tree', async () => {
  const h = installer()
  const pids: number[] = []
  expect((await rejection(installAgentPackages(h.directory, undefined, {
    platform: 'win32', spawn: h.spawn, timeoutMs: 1,
    terminateWindows: async pid => { pids.push(pid); h.child.emit('close', 1, null) },
  }))).message).toContain('timed out after 1ms')
  expect(pids).toEqual([12345])
})

test('a failed Windows tree termination explicitly forbids cleanup of occupied EXEs', async () => {
  const h = installer()
  const controller = new AbortController()
  const installing = installAgentPackages(h.directory, controller.signal, {
    platform: 'win32', spawn: h.spawn,
    terminateWindows: async () => { throw new Error('Access is denied') },
  })
  const failed = installing.catch(error => error)
  controller.abort()
  const error = await failed
  expect(error).toBeInstanceOf(AgentInstallTerminationError)
  expect(error.message).toContain('PID 12345 termination unconfirmed')
  expect(error.message).toContain('Access is denied')
  expect(error.message).toContain(`partial directory retained: ${realpathSync(h.directory)}`)
})

test('successful taskkill without stdio closure cannot report cleanup-safe termination', async () => {
  const h = installer()
  const controller = new AbortController()
  const installing = installAgentPackages(h.directory, controller.signal, {
    platform: 'win32', spawn: h.spawn, terminationTimeoutMs: 1,
    terminateWindows: async () => {},
  })
  const failed = installing.catch(error => error)
  controller.abort()
  const error = await failed
  expect(error).toBeInstanceOf(AgentInstallTerminationError)
  expect(error.message).toContain('stdio did not close')
})

test('late abort after npm closes cannot target an exited or reused PID', async () => {
  const h = installer()
  const controller = new AbortController()
  let kills = 0
  const installing = installAgentPackages(h.directory, controller.signal, {
    platform: 'win32', spawn: h.spawn,
    terminateWindows: async () => { kills++ },
  })
  h.child.emit('close', 0, null)
  controller.abort()
  await installing
  expect(kills).toBe(0)
})

test('npm failures retain installation diagnostics', async () => {
  const h = installer()
  const installing = installAgentPackages(h.directory, undefined, { spawn: h.spawn })
  h.child.stderr.write('native.exe: EPERM')
  h.child.emit('close', 1, null)
  expect((await rejection(installing)).message).toContain('native.exe: EPERM')
})

test('Windows termination rejects non-specific process targets before invoking taskkill', async () => {
  for (const pid of [0, -1, NaN, Infinity, 1.5]) {
    await expect(terminateWindowsInstaller(pid)).rejects.toThrow('Invalid npm installer PID')
  }
})

test('npm receives the same physical root for prefix and cwd when installation uses a directory alias', async () => {
  const h = installer()
  const alias = join(h.root, 'alias')
  symlinkSync(realpathSync(h.directory), alias, process.platform === 'win32' ? 'junction' : 'dir')
  const installing = installAgentPackages(alias, undefined, { spawn: h.spawn })
  h.child.emit('close', 0, null)
  await installing
  const call = h.calls[0]!
  expect(call.cwd).toBe(realpathSync(h.directory))
  expect(call.args[call.args.indexOf('--prefix') + 1]).toBe(call.cwd)
  expect(call.cwd).not.toBe(alias)
})

test('a successful install names the packages whose install scripts npm 12 skipped', async () => {
  const h = installer()
  const installing = installAgentPackages(h.directory, undefined, { spawn: h.spawn })
  h.child.stdout.write('added 664 packages in 47s\n')
  h.child.stderr.write([
    'npm warn deprecated node-domexception@1.0.0: Use your platform\'s native DOMException instead',
    'npm warn install-scripts 2 packages had install scripts blocked because they are not covered by allowScripts:',
    'npm warn install-scripts   @scope/new-helper@0.3.0-rc.2 (postinstall: node scripts/setup.mjs)',
    'npm warn install-scripts   native@1.2.0-beta.15 (install: node scripts/prebuild.js || node-gyp rebuild; postinstall: node x.js)',
    'npm warn install-scripts',
    'npm warn install-scripts Run `npm install-scripts ls` to review, or `npm install-scripts approve <pkg>` to allow.',
    '',
  ].join('\n'))
  h.child.emit('close', 0, null)
  expect(await installing).toEqual(['@scope/new-helper@0.3.0-rc.2', 'native@1.2.0-beta.15'])

  const quiet = installer()
  const older = installAgentPackages(quiet.directory, undefined, { spawn: quiet.spawn })
  quiet.child.stdout.write('added 107 packages in 9s\n')
  quiet.child.emit('close', 0, null)
  expect(await older).toEqual([])
})

test('an allow-scripts setting meant for global installs does not reach the project install', async () => {
  const names = ['npm_config_allow_scripts', 'NPM_CONFIG_ALLOW_SCRIPTS', 'npm_config_allow-scripts', 'npm_config_strict_allow_scripts']
  const saved = names.map(name => [name, process.env[name]] as const)
  try {
    for (const name of names) process.env[name] = 'true'
    const h = installer()
    const installing = installAgentPackages(h.directory, undefined, { spawn: h.spawn })
    h.child.emit('close', 0, null)
    await installing
    const env = h.calls[0]!.env
    expect(Object.keys(env).filter(name => /allow[-_]scripts$/i.test(name))).toEqual(['npm_config_strict_allow_scripts'])
    expect(env.PATH ?? env.Path).toBe(process.env.PATH ?? process.env.Path)
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('a missing installation directory fails before npm starts', async () => {
  const h = installer()
  expect((await rejection(installAgentPackages(join(h.root, 'missing'), undefined, { spawn: h.spawn }))).message).toContain('ENOENT')
  expect(h.spawns()).toBe(0)
})

test('the running installer PID is recorded in its staging directory and removed only after success', async () => {
  const h = installer()
  const record = join(h.directory, AGENT_INSTALLER_RECORD)
  const succeeded = installAgentPackages(h.directory, undefined, { spawn: h.spawn })
  expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ pid: 12345 })
  h.child.emit('close', 0, null)
  await succeeded
  expect(existsSync(record)).toBe(false)
  const failed = installAgentPackages(h.directory, undefined, { spawn: h.spawn })
  h.child.emit('close', 1, null)
  expect((await rejection(failed)).message).toContain('npm install exited code=1')
  // The updater removes or preserves the whole directory; the record stays with it.
  expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ pid: 12345 })
})
