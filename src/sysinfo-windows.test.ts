import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { cpus, totalmem } from 'node:os'
import { parseWindowsTasks, readSysInfo, readWindowsCpu, readWindowsMemory, readWindowsServices } from './sysinfo'
import { consoleHostContent, consoleHostElement, consoleServicesContent, failedServiceCount } from './cards/console'

const now = Date.UTC(2026, 11, 27, 12)
const ago = (minutes: number) => now - minutes * 60_000
const processes = { cpu: [], mem: [], errors: [] }
/** What Windows Server 2022 and 2025 answered for one task in each state; only the times are ours. */
const tasks = [
  { name: 'codex-running', state: 4, result: 267009, startedAt: ago(5) },
  { name: 'cc-crashed', state: 3, result: -1073741819, startedAt: ago(60) },
  { name: 'cc-disabled', state: 1, result: 3, startedAt: ago(120) },
  { name: 'cc-ended', state: 3, result: 267014, startedAt: ago(30) },
  { name: 'cc-failed', state: 3, result: 3, startedAt: ago(10) },
  { name: 'cc-never', state: 3, result: 267011, startedAt: 943920000000 },
  { name: 'cc-no-program', state: 3, result: -2147024894, startedAt: ago(20) },
  { name: 'cc-ok', state: 3, result: 0, startedAt: ago(40) },
  { name: 'cc-queued', state: 2, result: 0, startedAt: ago(50) },
  { name: 'cc-日报', state: 3, result: 0, startedAt: ago(2) },
]

describe('Windows host snapshot', () => {
  test('scheduled tasks show running time, last start and exit code; scheduler status codes are not exit codes', () => {
    const services = parseWindowsTasks(JSON.stringify(tasks), now)
    expect(consoleServicesContent(services).split('\n')).toEqual([
      '❌ `cc-crashed` · 上次活跃 1.0h前 · 退出码 0xC0000005',
      '⚪ `cc-disabled` · 上次活跃 2.0h前 · 退出码 3',
      '⚪ `cc-ended` · 上次活跃 30m前',
      '❌ `cc-failed` · 上次活跃 10m前 · 退出码 3',
      '⚪ `cc-never` · 从未启动',
      '❌ `cc-no-program` · 上次活跃 20m前 · 退出码 0x80070002',
      '⚪ `cc-ok` · 上次活跃 40m前 · 退出码 0',
      '🚀 `cc-queued` · activating · 退出码 0',
      '⚪ `cc-日报` · 上次活跃 2m前 · 退出码 0',
      '🟢 `codex-running` · 已运行 5m',
    ])
    // A task the user switched off does not count as broken, whatever its last run returned.
    expect(failedServiceCount({ cpu: null, mem: null, swap: null, processes, disks: [], services, servicesError: null })).toBe(3)
    expect(parseWindowsTasks('[]')).toEqual([])
    // The scheduler keeps whole seconds; a task started this very second is not in the future.
    expect(parseWindowsTasks(JSON.stringify([{ ...tasks[0], startedAt: now + 400 }]), now)[0]!.stateAgoSec).toBe(0)
  })

  test('an answer that cannot be read is an error, never an empty or healthy list', async () => {
    for (const output of ['', 'Access denied', 'null', '{}', '[null]', '[{}]', '[{"name":"cc-x","state":"3","result":0,"startedAt":1}]',
      '[{"name":"cc-x","state":3,"result":0,"startedAt":null}]']) {
      const result = await readWindowsServices(async () => output)
      expect(result.services).toEqual([])
      expect(result.error).toStartWith('任务计划查询失败: ')
    }
  })

  test('a failed query names its reason without the query script, on the card and in the log', async () => {
    const logged: string[] = []
    const write = process.stderr.write
    process.stderr.write = chunk => { logged.push(String(chunk)); return true }
    try {
      const failure = async (error: object) => (await readWindowsServices(async (file, args) => {
        throw Object.assign(new Error(`Command failed: ${file} ${args.join(' ')}\n`), error)
      })).error
      expect(await failure({ stderr: 'Access is denied.\r\n', code: 1 })).toBe('任务计划查询失败: Access is denied.')
      expect(await failure({ stderr: '', killed: true, code: null, signal: 'SIGTERM' })).toBe('任务计划查询失败: 超时，10 秒内没有响应')
      expect(await failure({ stderr: '', code: 3 })).toBe('任务计划查询失败: PowerShell 异常退出')
      expect(await failure({ message: 'spawn powershell.exe ENOENT', code: 'ENOENT' })).toBe('任务计划查询失败: spawn powershell.exe ENOENT')
    } finally { process.stderr.write = write }
    // The script itself mentions "Unauthorized" and "Connect"; neither may pick the category.
    expect(logged.map(line => line.replace(/^.*? sysinfo: /, '').trim())).toEqual([
      'Windows scheduled task query failed code=1 reason=unknown',
      'Windows scheduled task query failed reason=timeout',
      'Windows scheduled task query failed code=3 reason=unknown',
      'Windows scheduled task query failed reason=ENOENT',
    ])
  })

  test('CPU usage comes from two samples of all cores; an unusable pair is MISS', async () => {
    const usage = (...samples: Array<{ cores: number; busy: number; idle: number }>) => readWindowsCpu(() => samples.shift()!, 1)
    const before = { cores: 16, busy: 10_000, idle: 90_000 }
    expect(await usage(before, { cores: 16, busy: 12_000, idle: 96_000 })).toEqual({ cores: 16, percent: 25 })
    expect(await usage(before, { cores: 16, busy: 10_000, idle: 98_000 })).toEqual({ cores: 16, percent: 0 })
    expect(await usage(before, { cores: 16, busy: 18_000, idle: 90_000 })).toEqual({ cores: 16, percent: 100 })
    // No progress, counters that went backwards and no cores all mean nothing was measured.
    expect(await usage(before, before)).toBeNull()
    expect(await usage(before, { cores: 16, busy: 9_000, idle: 98_000 })).toBeNull()
    expect(await usage({ cores: 0, busy: 0, idle: 0 }, { cores: 0, busy: 0, idle: 0 })).toBeNull()
    expect(await usage(before, { cores: 16, busy: Number.NaN, idle: 98_000 })).toBeNull()
  })

  test('memory in use is the total minus what Windows calls available', () => {
    const gib = 1024 ** 3
    expect(readWindowsMemory(16 * gib, 4 * gib)).toEqual({ totalBytes: 16 * gib, availBytes: 4 * gib, usedBytes: 12 * gib, percent: 75 })
    for (const [total, available] of [[0, 0], [gib, 2 * gib], [gib, -1], [Number.NaN, 1], [gib, Number.NaN]]) {
      expect(readWindowsMemory(total, available)).toBeNull()
    }
  })

  test('the host section shows CPU usage where Windows has no load average', () => {
    const mem = readWindowsMemory(16 * 1024 ** 3, 4 * 1024 ** 3)
    const busy = { cpu: [{ pid: 5000, name: 'chrome.exe', value: 6.25 }], mem: [{ pid: 4312, name: 'vmmemWSL', value: 4 * 1024 ** 3 }], errors: [] }
    const host = (cpu: { cores: number; percent: number }) => consoleHostContent({ cpu, mem, swap: null, processes: busy, services: [], servicesError: null,
      disks: [{ totalBytes: 500 * 1024 ** 3, availBytes: 100 * 1024 ** 3, usedBytes: 400 * 1024 ** 3, percent: 80 }] })
    expect(host({ cores: 16, percent: 12 })).toBe(
      '**CPU**　12% (16核)\n　· `chrome.exe` 6.3%\n**内存**　75% (12G/16G)\n　· `vmmemWSL` 4.0G\n'
      + '**虚拟内存**　MISS\n**换页**　MISS\n**硬盘**　占用 80% · 剩余 100G\n**服务** cc-* / codex-*　_无_')
    expect(host({ cores: 0, percent: 12 })).toContain('**CPU**　MISS')
    expect(host({ cores: 16, percent: Number.NaN })).toContain('**CPU**　MISS')
    // The reason of a failed query folds away under the section like on the other systems.
    const failed = consoleHostElement({ cpu: { cores: 16, percent: 12 }, mem, swap: null, processes, disks: [], services: [], servicesError: '任务计划查询失败: <denied>' }) as any
    expect(failed.elements[1].elements[0].content).toBe('服务列表：任务计划查询失败: &#60;denied&#62;')
  })
})

test('Windows dispatch reads its own sources and samples the CPU before PowerShell loads it', () => {
  const result = Bun.spawnSync([process.execPath, '-e', `
    import assert from 'node:assert/strict'
    import { mock } from 'bun:test'
    import * as fs from 'node:fs'
    import * as cp from 'node:child_process'
    import * as os from 'node:os'
    const originalRead = fs.readFileSync
    mock.module('node:fs', () => ({ ...fs, readFileSync(path, ...args) {
      if (String(path).startsWith('/proc/')) throw new Error('Linux file read on Windows')
      return originalRead(path, ...args)
    } }))
    const steps = []
    const core = (user, sys, idle) => ({ model: '', speed: 0, times: { user, nice: 0, sys, idle, irq: 500 } })
    const samples = [[core(100, 100, 800), core(100, 100, 800)], [core(200, 200, 1000), core(100, 100, 1200)], [core(0, 0, 0), core(0, 0, 0)]]
    mock.module('node:os', () => ({ ...os, totalmem: () => 16 * 1024 ** 3, freemem: () => 4 * 1024 ** 3,
      loadavg: () => { throw new Error('Windows has no load average') }, cpus: () => { steps.push('cpu'); return samples.shift() } }))
    const execFile = () => { throw new Error('Expected promisified execFile') }
    execFile[Symbol.for('nodejs.util.promisify.custom')] = async (file, args, options) => {
      steps.push(file)
      assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command'])
      assert.equal(args.length, 4)
      assert.equal(options.windowsHide, true)
      assert.equal(options.timeout, 10_000)
      if (args[3].includes('Win32_Process')) {
        assert.match(args[3], /FROM Win32_PageFileUsage/)
        assert.match(args[3], /FROM Win32_PerfRawData_PerfOS_Memory/)
        const processes = [0, 500].map(at => ({ at, rows: [[8, 1, 'a.exe', at / 5, 4096]] }))
        const pages = [[0, 1000, 2, 3, 4096], [500, 1000, 3, 7, 4096]]
        return { stdout: [processes, [[32, 128]], pages].map(row => JSON.stringify(row)).join('\\r\\n'), stderr: '' }
      }
      assert.match(args[3], /Schedule\\.Service/)
      assert.match(args[3], /\\^\\(cc-\\|codex-\\)/)
      return { stdout: '[{"name":"cc-daily","state":3,"result":0,"startedAt":' + (Date.now() - 60_000) + '}]\\r\\n', stderr: '' }
    }
    mock.module('node:child_process', () => ({ ...cp, execFile }))
    Object.defineProperty(process, 'platform', { value: 'win32' })
    const { readSysInfo } = await import('./src/sysinfo')
    const info = await readSysInfo()
    // Busy 200 of 800 ms over both cores; irq time is already part of sys.
    assert.deepEqual(info.cpu, { cores: 2, percent: 25 })
    assert.equal(info.mem.percent, 75)
    assert.deepEqual(info.swap, {
      usage: { usedBytes: 32 * 1024 ** 2, totalBytes: 128 * 1024 ** 2 },
      rates: { kind: 'paging', inBytesPerSec: 8192, outBytesPerSec: 32768 },
      errors: [],
    })
    assert.equal(info.disks.length, 1)
    assert.equal(info.servicesError, null)
    assert.equal(info.services[0].name, 'cc-daily')
    // 100 of 500 ms on two cores; the third look at the cores only counts them.
    assert.deepEqual(info.processes, { cpu: [{ pid: 8, name: 'a.exe', value: 10 }], mem: [{ pid: 8, name: 'a.exe', value: 4096 }], errors: [] })
    assert.deepEqual(steps, ['cpu', 'cpu', 'cpu', 'powershell.exe', 'powershell.exe'])
  `], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: 'test' }, stdout: 'pipe', stderr: 'pipe', timeout: 10_000 })
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
})

test.skipIf(process.platform !== 'win32')('this Windows machine answers every part of the host section', async () => {
  const info = await readSysInfo()
  // Development happens on other systems: CI's log is where to see what the panel says on a real one.
  // Printed first, because `toMatchObject` puts the matcher into the object it checks (Bun 1.3.11).
  console.log(consoleHostContent(info))
  expect(info.servicesError).toBeNull()
  expect(info.cpu).toMatchObject({ cores: cpus().length, percent: expect.any(Number) })
  expect(info.mem!.totalBytes).toBe(totalmem())
  expect(info.mem!.percent).toBeGreaterThan(0)
  expect(info.swap!.errors).toEqual([])
  expect(info.swap!.usage!.usedBytes).toBeLessThanOrEqual(info.swap!.usage!.totalBytes)
  expect(info.swap!.rates!.kind).toBe('paging')
  expect(info.disks[0]!.totalBytes).toBeGreaterThan(0)
  expect(info.processes.errors).toEqual([])
  expect(info.processes.mem).toHaveLength(3)
}, 30_000)

// Creates a real scheduled task, so only on a throwaway CI machine.
test.skipIf(process.platform !== 'win32' || !process.env.CI)('real scheduled tasks are found by prefix, in folders too, with their state', async () => {
  const schtasks = (...args: string[]) => execFileSync('schtasks.exe', args, { stdio: 'pipe', windowsHide: true })
  const prefix = `lodestar-test-${process.pid}`
  const names = [`cc-${prefix}`, `Lodestar Test\\codex-${prefix}`, `other-${prefix}`]
  try {
    for (const name of names) schtasks('/Create', '/F', '/TN', name, '/TR', 'cmd.exe /c exit 7', '/SC', 'ONCE', '/ST', '00:00')
    const read = async () => {
      const { services, error } = await readWindowsServices()
      expect(error).toBeNull()
      return services.filter(service => service.name.endsWith(prefix))
    }
    expect((await read()).map(service => [service.name, service.active, service.hasStarted])).toEqual([
      [`cc-${prefix}`, 'inactive', false], [`codex-${prefix}`, 'inactive', false],
    ])
    schtasks('/Run', '/TN', names[0]!)
    let finished: Awaited<ReturnType<typeof read>> = []
    for (let i = 0; i < 20 && finished[0]?.active !== 'failed'; i++) {
      await Bun.sleep(250)
      finished = await read()
    }
    expect(finished[0]).toMatchObject({ active: 'failed', hasStarted: true, lastExitStatus: 7 })
    // Local wall-clock time in the scheduler, epoch time here: the age must not carry the time zone.
    expect(finished[0]!.lastActiveAgoSec).toBeLessThan(60)
  } finally {
    for (const name of names) try { schtasks('/Delete', '/F', '/TN', name) } catch {}
  }
}, 60_000)
