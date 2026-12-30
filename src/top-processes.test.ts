import { describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { runHostCommand } from './sysinfo'
import { parseMacPs, parseMacTop, parseWindowsProcesses, readLinuxProcesses, readMacProcesses, readWindowsProcessAndSwap } from './top-processes'

const MiB = 1024 ** 2

// Formats as printed by macOS 26: `ps` in a UTF-8 locale, `top` with its summary block above the table.
const ps = `    1   0.3 launchd
  550  21.4 WindowServer
 1201  64.0 Google Chrome Helper (Renderer)
 1202   0.0 <defunct>
 3310 312.5 企业微信
13523  85.4 com.apple.Virtualization.VirtualMachine
`
const top = `Processes: 500 total, 3 running, 497 sleeping, 2400 threads
2026/12/27 12:00:00
Load Avg: 2.00, 1.80, 1.60
SharedLibs: 500M resident, 100M data, 80M linkedit.
PhysMem: 14G used (1500M wired, 2400M compressor), 1400M unused.
Networks: packets: 1000000/10G in, 900000/5G out.

PID    MEM   COMMAND
1201   12G   Google Chrome He
13523* 3086M com.apple.Virtua
0      237M+ kernel_task
`

describe('macOS process lists', () => {
  test('CPU comes from ps, memory from top under the full names ps knows', async () => {
    const calls: string[][] = []
    const result = await readMacProcesses(async (file, args) => { calls.push([file, ...args]); return file === '/bin/ps' ? ps : top })
    expect(result).toEqual({
      cpu: [
        { pid: 3310, name: '企业微信', value: 312.5 },
        { pid: 13523, name: 'com.apple.Virtualization.VirtualMachine', value: 85.4 },
        { pid: 1201, name: 'Google Chrome Helper (Renderer)', value: 64 },
      ],
      mem: [
        { pid: 1201, name: 'Google Chrome Helper (Renderer)', value: 12 * 1024 * MiB },
        { pid: 13523, name: 'com.apple.Virtualization.VirtualMachine', value: 3086 * MiB },
        // ps leaves the kernel out, so its name is the one top prints.
        { pid: 0, name: 'kernel_task', value: 237 * MiB },
      ],
      errors: [],
    })
    // One after the other: started together, top would find its own work in the CPU list.
    expect(calls).toEqual([
      ['/bin/ps', '-Aco', 'pid=,pcpu=,comm='],
      ['/usr/bin/top', '-l', '1', '-o', 'mem', '-n', '3', '-stats', 'pid,mem,command'],
    ])
  })

  test('a row nobody can read is skipped, but an answer without any row is an error', () => {
    expect(parseMacPs('  7   1.0 a\n  8       b\nnonsense\n  9   2.0 c d\n')).toEqual([{ pid: 7, name: 'a', value: 1 }, { pid: 9, name: 'c d', value: 2 }])
    expect(parseMacTop('PID MEM COMMAND\n7 881K a\n8 0B b\n9 N/A c\n')).toEqual([{ pid: 7, name: 'a', value: 881 * 1024 }, { pid: 8, name: 'b', value: 0 }])
    for (const raw of ['', 'ps: illegal option\n']) {
      expect(() => parseMacPs(raw)).toThrow('ps 输出无效')
      expect(() => parseMacTop(raw)).toThrow('top 输出无效')
    }
  })

  test('either command failing leaves the other list and says why', async () => {
    const without = (broken: string) => readMacProcesses(async file => {
      if (file === broken) throw new Error(`${broken} denied`)
      return file === '/bin/ps' ? ps : top
    })
    const noPs = await without('/bin/ps')
    expect(noPs.cpu).toBeNull()
    expect(noPs.mem?.map(row => row.name)).toEqual(['Google Chrome He', 'com.apple.Virtua', 'kernel_task'])
    expect(noPs.errors).toEqual(['/bin/ps denied'])
    const noTop = await without('/usr/bin/top')
    expect(noTop.cpu).toHaveLength(3)
    expect(noTop.mem).toBeNull()
    expect(noTop.errors).toEqual(['/usr/bin/top denied'])
  })
})

// Symbolic links need extra rights on Windows, and nothing there reads /proc.
describe.skipIf(process.platform === 'win32')('Linux process lists', () => {
  /** A /proc entry: CPU ticks are columns 14 and 15 of `stat`, resident pages column 24. The other columns hold large
   * numbers, so reading a wrong one shows. `status` counts in kB; these pages are 16 KiB each. */
  function entry(root: string, pid: number, comm: string, ticks: number, pages: number, exe?: string): void {
    const dir = join(root, String(pid))
    mkdirSync(dir, { recursive: true })
    const other = Array(10).fill(777_777)
    writeFileSync(join(dir, 'stat'), [`${pid} (${comm}) S`, ...other, Math.floor(ticks / 2), Math.ceil(ticks / 2), ...other.slice(0, 8), pages, ...other].join(' '))
    writeFileSync(join(dir, 'status'), `Name:\t${comm}\nVmPeak:\t 9999999 kB\nVmRSS:\t${String(pages * 16).padStart(8)} kB\nThreads:\t1\n`)
    if (exe) symlinkSync(exe, join(dir, 'exe'))
  }

  async function withProc(run: (root: string) => Promise<void>): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), 'lodestar-proc-'))
    try { await run(root) } finally { rmSync(root, { recursive: true, force: true }) }
  }

  test('CPU is what each process used during the sample, not since it started', () => withProc(async root => {
    mkdirSync(join(root, 'self'))
    entry(root, 10, 'tmux: server (x)', 1_000, 20)
    entry(root, 20, 'MainThread', 50, 30, '/opt/node/bin/node (deleted)')
    entry(root, 30, 'gone', 5, 10)
    entry(root, 50, 'before', 900, 10)
    entry(root, 60, 'busy long ago', 900_000, 40)
    const started = performance.now()
    // The first look is taken before this call returns; the rest happens during the sample.
    const pending = readLinuxProcesses(10, root, 100)
    entry(root, 10, 'tmux: server (x)', 1_004, 20)
    entry(root, 20, 'MainThread', 60, 30)
    rmSync(join(root, '30'), { recursive: true })
    entry(root, 40, 'started now', 6, 10)
    entry(root, 50, 'same pid, new process', 2, 10)
    const { cpu, errors } = await pending
    const elapsed = performance.now() - started
    expect(errors).toEqual([])
    // Node 24 names its main thread, and with it the process, MainThread: the executable tells what it is.
    expect(cpu!.map(({ pid, name }) => [pid, name])).toEqual([
      [20, 'node'], [40, 'started now'], [10, 'tmux: server (x)'], [50, 'same pid, new process'],
    ])
    // 10, 6, 4 and 2 ticks of 10 ms; 100% is one core.
    expect(cpu!.map(row => Math.round(row.value / cpu![3]!.value))).toEqual([5, 3, 2, 1])
    expect(cpu![0]!.value).toBeGreaterThanOrEqual(100 / elapsed * 100)
    expect(cpu![0]!.value).toBeLessThan(105)
  }))

  test('memory is ranked by resident pages and given in bytes whatever the page size', () => withProc(async root => {
    entry(root, 1, 'systemd', 0, 100)
    entry(root, 2, 'kthreadd', 0, 0)
    entry(root, 3, 'postgres', 0, 5_000)
    entry(root, 4, 'MainThread', 0, 3_000)
    entry(root, 5, 'exits while read', 0, 9_000)
    const pending = readLinuxProcesses(3, root, 1)
    rmSync(join(root, '5', 'status'))
    const { cpu, mem, errors } = await pending
    expect(mem).toEqual([
      { pid: 3, name: 'postgres', value: 5_000 * 16 * 1024 },
      // Another user's executable cannot be read: the name stays as the system gives it.
      { pid: 4, name: 'MainThread', value: 3_000 * 16 * 1024 },
    ])
    // Nothing ran during the sample: an empty list, not a failure and not three idle processes.
    expect(cpu).toEqual([])
    expect(errors).toEqual([])
  }))

  test('an unreadable /proc is a failure with its reason', () => withProc(async root => {
    expect(await readLinuxProcesses(3, root, 1)).toEqual({ cpu: null, mem: null, errors: [`${root} 里没有可读的进程`] })
    const missing = await readLinuxProcesses(3, join(root, 'nowhere'), 1)
    expect(missing).toMatchObject({ cpu: null, mem: null })
    expect(missing.errors[0]).toContain('ENOENT')
  }))
})

describe('Windows process lists', () => {
  const DAEMON = 77
  const samples = [
    { at: 130, rows: [
      [0, 0, 'System Idle Process', 9_000_000_000, 8192], [4, 0, 'System', 50_000, 1 * MiB],
      [500, 4, 'MsMpEng.exe', 700_000, 300 * MiB], [900, 1, 'powershell.exe', 1_000, 80 * MiB], [901, DAEMON, 'powershell.exe', 300, 900 * MiB],
      [5000, 1, 'chrome.exe', 10_000, 400 * MiB],
    ] },
    { at: 630, rows: [
      [0, 0, 'System Idle Process', 9_000_003_000, 8192], [4, 0, 'System', 50_040, 1 * MiB],
      [500, 4, 'MsMpEng.exe', 700_000, 310 * MiB], [900, 1, 'powershell.exe', 1_020, 80 * MiB], [901, DAEMON, 'powershell.exe', 700, 900 * MiB],
      [5000, 1, 'chrome.exe', 10_400, 420 * MiB], [6000, 1, '微信.exe', 200, 500 * MiB],
    ] },
  ]
  const files = '[[8,128],[24,512]]'
  const beforePages = [0, 10000, 250, 900, 16384]
  const afterPages = [7500, 10000, 253, 906, 16384]
  const paging = JSON.stringify([beforePages, afterPages])
  const snapshot = (usage = files, rates = paging, processes = JSON.stringify(samples), count = 3) =>
    readWindowsProcessAndSwap(async () => [processes, usage, rates, ''].join('\r\n'), count, 8, DAEMON)
  const read = async (output: string, count = 3) => (await snapshot(files, paging, output, count)).processes

  test('CPU is the share of all cores during the sample, without the idle time and our own PowerShell', async () => {
    expect(await read(JSON.stringify(samples))).toEqual({
      // 400, 200 and 40 ms out of 500 ms on 8 cores.
      cpu: [{ pid: 5000, name: 'chrome.exe', value: 10 }, { pid: 6000, name: '微信.exe', value: 5 }, { pid: 4, name: 'System', value: 1 }],
      mem: [
        { pid: 6000, name: '微信.exe', value: 500 * MiB }, { pid: 5000, name: 'chrome.exe', value: 420 * MiB },
        { pid: 500, name: 'MsMpEng.exe', value: 310 * MiB },
      ],
      errors: [],
    })
    // Somebody else's PowerShell counts like any other program.
    expect((await read(JSON.stringify(samples), 10)).cpu!.map(row => row.pid)).toEqual([5000, 6000, 4, 900])
  })

  test('paging totals all page files and uses the performance counter interval and system page size', async () => {
    // Paging spans 750 ms even though the two process samples are 500 ms apart.
    expect((await snapshot()).swap).toEqual({
      usage: { usedBytes: 32 * MiB, totalBytes: 640 * MiB },
      rates: { kind: 'paging', inBytesPerSec: 65536, outBytesPerSec: 131072 }, errors: [],
    })
    expect((await snapshot('[]', '[[0,1000,7,8,4096],[500,1000,7,8,4096]]')).swap).toEqual({
      usage: { usedBytes: 0, totalBytes: 0 },
      rates: { kind: 'paging', inBytesPerSec: 0, outBytesPerSec: 0 }, errors: [],
    })
  })

  test('paging, page file usage and process queries can each fail independently', async () => {
    for (const usage of ['!Access denied', '[[,2]]', '[[8,16],[null,1]]', '[[80,16]]', '[[-1,1]]']) {
      const { processes, swap } = await snapshot(usage)
      expect(processes.errors).toEqual([])
      expect(swap.usage).toBeNull()
      expect(swap.rates!.inBytesPerSec).toBe(65536)
      expect(swap.errors).toHaveLength(1)
    }
    for (const rates of ['!No provider', '', '[]', ...[
      beforePages, [8500, 0, 253, 906, 16384], [8500, 10000, 249, 906, 16384],
      [8500, 10000, 253, null, 16384], [8500, 10000, 253, 906, 4096],
    ].map(after => JSON.stringify([beforePages, after]))]) {
      const { processes, swap } = await snapshot(files, rates)
      expect(processes.errors).toEqual([])
      expect(swap.rates).toBeNull()
      expect(swap.usage!.usedBytes).toBe(32 * MiB)
      expect(swap.errors).toHaveLength(1)
    }
    const failed = await snapshot(files, paging, '!Access denied')
    expect(failed.processes.errors).toEqual(['Access denied'])
    expect(failed.swap.errors).toEqual([])
  })

  test('an answer that cannot be used is an error, never an empty list', async () => {
    const [before, after] = samples
    const row = [1, 1, 'a.exe', 1, 1]
    for (const answer of [null, {}, [], [before], [before, null], [before, { at: 630, rows: [] }], [before, { at: '630', rows: [row] }],
      [before, { at: 630, rows: [null] }], [before, { at: 630, rows: [[1, 1, null, 1, 1]] }], [before, { at: 630, rows: [[1, 1, 'a.exe', null, 1]] }]]) {
      expect(() => parseWindowsProcesses(JSON.stringify(answer))).toThrow('进程查询结果无效')
    }
    for (const output of ['', 'Access denied', JSON.stringify([before, { ...after, at: before!.at }])]) {
      const result = await read(output)
      expect(result).toMatchObject({ cpu: null, mem: null })
      expect(result.errors).toHaveLength(1)
    }
  })

  test('the query needs no module search and a failure is explained without it', async () => {
    let script = ''
    const { processes, swap } = await readWindowsProcessAndSwap(async (file, args, timeoutMs) => {
      script = args.at(-1)!
      expect([file, timeoutMs]).toEqual(['powershell.exe', 10_000])
      throw Object.assign(new Error(`Command failed: ${file} ${args.join(' ')}`), { code: 1, stderr: 'Access is denied.\r\n' })
    })
    expect(processes).toEqual({ cpu: null, mem: null, errors: ['Access is denied.'] })
    expect(swap).toEqual({ usage: null, rates: null, errors: ['Access is denied.'] })
    expect(script).toContain('FROM Win32_Process')
    // Cmdlets (Verb-Noun) may take 20 seconds to be found, see powershell.ts.
    expect(script).not.toMatch(/\b[A-Z][a-z]+-[A-Z]\w+/)
  })
})

test('this machine shows a process that keeps one core busy, with its memory', async () => {
  const read = (count: number) => process.platform === 'darwin' ? readMacProcesses(runHostCommand, count)
    : process.platform === 'win32' ? readWindowsProcessAndSwap(runHostCommand, count).then(result => result.processes) : readLinuxProcesses(count)
  const oneCore = process.platform === 'win32' ? 100 / cpus().length : 100
  const busy = spawn(process.execPath, ['-e', 'const end = Date.now() + 25_000; while (Date.now() < end) {}'], { stdio: 'ignore' })
  try {
    let share = 0
    // It needs a moment to start; on a machine full of other tests it gets less than a whole core.
    for (const end = Date.now() + 20_000; share < oneCore * 0.1 && Date.now() < end;) {
      const { cpu, mem, errors } = await read(100_000)
      expect(errors).toEqual([])
      share = cpu!.find(row => row.pid === busy.pid)?.value ?? 0
      if (share) expect(mem!.find(row => row.pid === busy.pid)!.value).toBeGreaterThan(MiB)
    }
    expect(share).toBeGreaterThanOrEqual(oneCore * 0.1)
    expect(share).toBeLessThan(oneCore * 1.5)
    // The panel's own call: at most three each, largest first, every one with a name.
    const { cpu, mem } = await read(3)
    for (const list of [cpu!, mem!]) {
      expect(list.length).toBeGreaterThan(0)
      expect(list.length).toBeLessThanOrEqual(3)
      expect(list.map(row => row.value)).toEqual(list.map(row => row.value).sort((a, b) => b - a))
      expect(list.every(row => row.name.length > 0)).toBe(true)
    }
  } finally {
    busy.kill('SIGKILL')
  }
}, 30_000)
