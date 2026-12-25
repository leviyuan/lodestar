import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { declaredDshCatalog, DshRuntime, profileProvidesAskUser } from './dsh-runtime'
import * as logModule from './log'
import * as processTree from './process-tree'

const roots: string[] = []
function runtimeRoot(patch?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-dsh-profile-'))
  roots.push(root)
  writeFileSync(join(root, 'package.json'), '{"name":"runtime","private":true}')
  if (patch !== undefined) {
    const profile = join(root, 'node_modules', '@deepseek-ai', 'dsh-sdk-app')
    mkdirSync(profile, { recursive: true })
    writeFileSync(join(profile, 'package.json'), '{"name":"@deepseek-ai/dsh-sdk-app","version":"test"}')
    writeFileSync(join(profile, 'cordis.patch.yml'), patch)
  }
  return root
}

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('DSH ask-user profile detection', () => {
  test('recognises a profile that already registers the ask-user tool', () => {
    const patch = [
      '    - id: tool-present',
      "      name: '@deepseek-ai/dsh-tool-present'",
      '    - id: tool-ask-user',
      '      name: "@deepseek-ai/dsh-tool-ask-user"',
      '',
    ].join('\n')
    expect(profileProvidesAskUser(runtimeRoot(patch))).toBe(true)
  })

  test('older profiles still need the explicit insert', () => {
    expect(profileProvidesAskUser(runtimeRoot("- id: tool-present\n  name: '@deepseek-ai/dsh-tool-present'\n"))).toBe(false)
    expect(profileProvidesAskUser(runtimeRoot(''))).toBe(false)
    // A commented-out or differently spelled entry is not a provided plugin.
    expect(profileProvidesAskUser(runtimeRoot("# name: '@deepseek-ai/dsh-tool-ask-user'\n"))).toBe(false)
    expect(profileProvidesAskUser(runtimeRoot("  name: '@deepseek-ai/dsh-tool-ask-user-v2'\n"))).toBe(false)
  })

  test('missing profile packages keep the explicit insert instead of failing', () => {
    expect(profileProvidesAskUser(runtimeRoot())).toBe(false)
    expect(profileProvidesAskUser(join(tmpdir(), 'lodestar-missing-runtime-root'))).toBe(false)
  })
})

describe('DSH launch directory', () => {
  test('a launch that fails after the directory was created removes it and keeps the original error', () => {
    const root = runtimeRoot()
    const dsh = join(root, 'node_modules', '@deepseek-ai', 'dsh')
    mkdirSync(dsh, { recursive: true })
    writeFileSync(join(dsh, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"test","bin":{"dsh":"bin.js"}}')
    // The bridge directory cannot be created below a regular file.
    writeFileSync(join(root, '.lodestar-bridges'), '')
    const temp = join(root, 'tmp')
    mkdirSync(temp)
    const saved = { runtime: process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT, tmp: process.env.TMPDIR }
    process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT = root
    process.env.TMPDIR = temp
    try {
      expect(() => new DshRuntime({ cwd: root, env: {}, home: join(root, 'home') })).toThrow(/ENOTDIR|EEXIST/)
      expect(readdirSync(temp)).toEqual([])
    } finally {
      for (const [key, value] of [['LODESTAR_TEST_AGENT_RUNTIME_ROOT', saved.runtime], ['TMPDIR', saved.tmp]] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test('an asynchronous spawn failure (node missing) still closes: the directory is removed and close() signals nothing', async () => {
    const root = runtimeRoot()
    const dsh = join(root, 'node_modules', '@deepseek-ai', 'dsh')
    mkdirSync(dsh, { recursive: true })
    writeFileSync(join(dsh, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"test","bin":{"dsh":"bin.js"}}')
    const temp = join(root, 'tmp')
    mkdirSync(temp)
    const saved = { runtime: process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT, tmp: process.env.TMPDIR }
    process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT = root
    process.env.TMPDIR = temp
    try {
      // Node and Bun report ENOENT as `error` followed by `close`; the pid stays undefined.
      const runtime = new DshRuntime({ cwd: root, env: { LODESTAR_DSH_NODE: join(root, 'missing-node') }, home: join(root, 'home') })
      runtime.on('failure', () => {})
      const kill = spyOn((runtime as any).child, 'kill')
      expect((await runtime.initialize().then(() => null, error => error))?.message).toContain('ENOENT')
      await runtime.close(5000)
      expect(runtime.isAlive()).toBe(false)
      expect(runtime.pid).toBeUndefined()
      expect(kill).not.toHaveBeenCalled()
      expect(readdirSync(temp)).toEqual([])
    } finally {
      for (const [key, value] of [['LODESTAR_TEST_AGENT_RUNTIME_ROOT', saved.runtime], ['TMPDIR', saved.tmp]] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test.skipIf(process.platform === 'win32')('a launch directory that cannot be removed on child close is logged, not thrown from the listener', async () => {
    const root = runtimeRoot()
    const dsh = join(root, 'node_modules', '@deepseek-ai', 'dsh')
    mkdirSync(dsh, { recursive: true })
    writeFileSync(join(dsh, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"test","bin":{"dsh":"bin.js"}}')
    const temp = join(root, 'tmp')
    mkdirSync(temp)
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    const spawn = spyOn(DshRuntime.prototype as any, 'spawnChild').mockImplementation(() => child)
    const logged = spyOn(logModule, 'logError').mockImplementation(() => {})
    const saved = { runtime: process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT, tmp: process.env.TMPDIR }
    process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT = root
    process.env.TMPDIR = temp
    let launchDir = ''
    try {
      const runtime = new DshRuntime({ cwd: root, env: {}, home: join(root, 'home') })
      launchDir = (runtime as any).launchDir
      writeFileSync(join(launchDir, 'bridge.patch.yml'), '{}')
      chmodSync(launchDir, 0o500)
      expect(() => child.emit('close', 1, null)).not.toThrow()
      expect(logged).toHaveBeenCalledWith('dsh.launch_dir.cleanup_failed', expect.anything())
    } finally {
      if (launchDir) chmodSync(launchDir, 0o700)
      spawn.mockRestore()
      logged.mockRestore()
      for (const [key, value] of [['LODESTAR_TEST_AGENT_RUNTIME_ROOT', saved.runtime], ['TMPDIR', saved.tmp]] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})

describe('DSH shutdown', () => {
  test('a forced stop ends the process tree where the platform needs it (a node shim on Windows), otherwise signals the child', async () => {
    const root = runtimeRoot()
    const dsh = join(root, 'node_modules', '@deepseek-ai', 'dsh')
    mkdirSync(dsh, { recursive: true })
    writeFileSync(join(dsh, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"test","bin":{"dsh":"bin.js"}}')
    const saved = process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT
    process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT = root
    try {
      for (const treeKill of [true, false]) {
        // The child ignores stdin EOF and exits only when it is terminated.
        const child: any = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null,
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
        child.kill = mock((signal: string) => { queueMicrotask(() => child.emit('close', null, signal)); return true })
        const spawn = spyOn(DshRuntime.prototype as any, 'spawnChild').mockImplementation(() => child)
        const tree = spyOn(processTree, 'terminateProcessTree').mockImplementation((target: any, signal) => {
          if (!treeKill) return false
          queueMicrotask(() => target.emit('close', null, signal))
          return true
        })
        try {
          const runtime = new DshRuntime({ cwd: root, env: {}, home: join(root, 'home') })
          await runtime.close(20)
          expect(runtime.isAlive()).toBe(false)
          expect(tree).toHaveBeenCalledWith(child, 'SIGTERM', expect.any(Function))
          expect(child.kill).toHaveBeenCalledTimes(treeKill ? 0 : 1)
        } finally { spawn.mockRestore(); tree.mockRestore() }
      }
    } finally {
      if (saved === undefined) delete process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT
      else process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT = saved
    }
  })
})

describe('DSH catalogs declared by the host', () => {
  const relay = (patch: Record<string, string> = {}) => ({
    LODESTAR_DSH_PROVIDER: 'openai-relay', LODESTAR_DSH_OPENAI_API_KEY: 'key-1', LODESTAR_DSH_BASE_URL: 'https://gateway.test/v1',
    LODESTAR_DSH_DEFAULT_MODEL: 'model-a', LODESTAR_DSH_MODELS: '["model-a"]', ...patch,
  })
  const saved = process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT
  const useRuntime = (root: string | undefined) => {
    if (root === undefined) delete process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT
    else process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT = root
  }
  afterEach(() => useRuntime(saved))
  // Results stay in the module for the life of the process, so every test names sources of its own.
  const sourceId = () => `relay:${crypto.randomUUID()}:dsh`

  test('DSH starts again only when what it was given, or the installed DSH, changed', async () => {
    useRuntime(runtimeRoot())
    const query = mock(async (opts: any) => JSON.parse(opts.env.LODESTAR_DSH_MODELS).map((model: string) => ({ model })))
    const source = sourceId()
    const catalog = (env: Record<string, string>) => declaredDshCatalog(source, env, query as any)
    expect(await catalog(relay())).toEqual([{ model: 'model-a' }] as any)
    // Nothing the answer depends on: the same declaration again, and a new API key.
    expect(await catalog(relay())).toEqual([{ model: 'model-a' }] as any)
    expect(await catalog(relay({ LODESTAR_DSH_OPENAI_API_KEY: 'key-2' }))).toEqual([{ model: 'model-a' }] as any)
    expect(query).toHaveBeenCalledTimes(1)
    const both = { LODESTAR_DSH_MODELS: '["model-a","model-b"]' }
    expect(await catalog(relay(both))).toEqual([{ model: 'model-a' }, { model: 'model-b' }] as any)
    // Some sites list their models in another order every time, and the first one is the default.
    await catalog(relay({ LODESTAR_DSH_MODELS: '["model-b","model-a"]', LODESTAR_DSH_DEFAULT_MODEL: 'model-b' }))
    expect(query).toHaveBeenCalledTimes(2)
    let starts = 2
    const changes: Record<string, string>[] = [{ LODESTAR_DSH_BASE_URL: 'https://other.test/v1' }, { LODESTAR_DSH_NODE: '/opt/node' }]
    for (const change of changes) {
      await catalog(relay({ ...both, ...change }))
      await catalog(relay({ ...both, ...change }))
      expect(query).toHaveBeenCalledTimes(++starts)
    }
    // An update installs into a directory of its own.
    useRuntime(runtimeRoot())
    await catalog(relay({ ...both, LODESTAR_DSH_NODE: '/opt/node' }))
    expect(query).toHaveBeenCalledTimes(starts + 1)
    // Another source keeps a result of its own.
    await declaredDshCatalog(sourceId(), relay({ ...both, LODESTAR_DSH_NODE: '/opt/node' }), query as any)
    await catalog(relay({ ...both, LODESTAR_DSH_NODE: '/opt/node' }))
    expect(query).toHaveBeenCalledTimes(starts + 2)
  })

  test('a failed start is not remembered, and neither is a missing DSH', async () => {
    useRuntime(runtimeRoot())
    const failures: Error[] = [new Error('DSH runtime failed')]
    const query = mock(async () => {
      const failure = failures.shift()
      if (failure) throw failure
      return [{ model: 'model-a' }]
    })
    const source = sourceId()
    const outcome = () => declaredDshCatalog(source, relay(), query as any).then(models => models.length, error => error.message)
    expect(await outcome()).toBe('DSH runtime failed')
    expect(await outcome()).toBe(1)
    expect(query).toHaveBeenCalledTimes(2)
    // Without an installed DSH there is no version to compare, so the query itself reports it, every time.
    useRuntime(undefined)
    failures.push(new Error('dsh runtime 未安装'), new Error('dsh runtime 未安装'))
    expect(await outcome()).toBe('dsh runtime 未安装')
    expect(await outcome()).toBe('dsh runtime 未安装')
    expect(query).toHaveBeenCalledTimes(4)
  })
})
