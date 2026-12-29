/**
 * 单聊面板主机区里占 CPU、内存最多的几个进程。
 *
 * 口径跟着各系统自带的工具走，用户拿去对照能对上：
 *   macOS   —— CPU 取 `ps` 的 %CPU（最近几秒，100% 为一个核）；内存取 `top` 的 MEM，即「活动监视器」的
 *              「内存」一列。`ps` 的 rss 不含已压缩的部分，占内存大的进程会少报一半，排名也不对。
 *   Linux   —— /proc 采样半秒的 CPU（100% 为一个核）和常驻内存，同 `top`。`ps` 的 %CPU 是进程启动以来的
 *              平均值，看不出现在是谁在占用。
 *   Windows —— Win32_Process 采样半秒的 CPU（占全部核心的百分比，同任务管理器）和工作集。
 *              .NET 的 Process 读不到系统进程的 CPU 时间，除非以管理员身份运行。
 *
 * 排名时只取程序名。入榜后的用途识别见 process-details.ts，不把路径和命令行带到卡片。
 */

import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { cpus } from 'node:os'
import { basename } from 'node:path'
import { logError } from './log'
import { POWERSHELL_TIMEOUT_MS, powershellArgs, powershellFailure } from './powershell'
import type { HostCommand } from './sysinfo'

/** CPU 采样时长：系统的计数 10 到 16 毫秒才走一格，太短读数会跳。 */
export const CPU_SAMPLE_MS = 500
/** CPU、内存各列几个。 */
const TOP_COUNT = 3

export interface ProcessUsage {
  pid: number
  name: string
  /** CPU 为百分比，内存为字节。 */
  value: number
  /** 已核对可见范围的简短说明。两张榜里同一进程共用，不能放原始命令行或路径。 */
  detail?: string
  /** 没有更具体的说明时，用运行时长区分同名进程。 */
  uptimeMs?: number
}

export interface TopProcesses {
  /** 从多到少；读不到为 null，采样时没有进程在用则为空。 */
  cpu: ProcessUsage[] | null
  mem: ProcessUsage[] | null
  /** 读取失败的原因（原文；卡片行内只写 MISS，原因折叠展示）。 */
  errors: string[]
}

/** 某一刻的一个进程。 */
interface Snapshot { pid: number; name: string; cpuMs: number; mem: number }

function ranked(rows: ProcessUsage[], count: number): ProcessUsage[] {
  return rows.filter(row => row.value > 0).sort((a, b) => b.value - a.value).slice(0, count)
}

/** 两次快照之间各进程的 CPU 占用。中途新起的进程、进程号被别的进程接着用的，都从零算起。 */
function cpuPercent(before: Snapshot[], after: Snapshot[], totalMs: number): ProcessUsage[] {
  const earlier = new Map(before.map(row => [row.pid, row.cpuMs]))
  return after.map(({ pid, name, cpuMs }) => {
    const used = cpuMs - (earlier.get(pid) ?? 0)
    return { pid, name, value: (used < 0 ? cpuMs : used) / totalMs * 100 }
  })
}

/** 每行 `<pid> <%cpu> <程序名>`，程序名可以含空格和括号。 */
export function parseMacPs(raw: string): ProcessUsage[] {
  const rows = raw.split('\n').flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+(?:\.\d+)?)\s+(\S.*)$/)
    return match ? [{ pid: Number(match[1]), name: match[3]!.trim(), value: Number(match[2]) }] : []
  })
  if (!rows.length) throw new Error('ps 输出无效')
  return rows
}

const UNIT_BYTES: Record<string, number> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }

/** 系统概况之后每行 `<pid> <内存> <程序名>`，如 `550    437M  WindowServer`。进程号后面可能跟着表示架构的
 * `+`、`-`、`*`（见 man top），内存后面的 `+`、`-` 是和上次采样比。 */
export function parseMacTop(raw: string): ProcessUsage[] {
  const rows = raw.split('\n').flatMap(line => {
    const match = line.match(/^(\d+)[*+-]?\s+(\d+)([BKMGT])[+-]?\s+(\S.*)$/)
    return match ? [{ pid: Number(match[1]), name: match[4]!.trim(), value: Number(match[2]) * UNIT_BYTES[match[3]!]! }] : []
  })
  if (!rows.length) throw new Error('top 输出无效')
  return rows
}

/** `ps` 不列内核（kernel_task）；`top` 有它，但要隔一秒采两次才有 CPU，不值得每次多等。
 * 先跑 `ps`，`top` 自己的占用就不会算进去。 */
export async function readMacProcesses(command: HostCommand, count = TOP_COUNT): Promise<TopProcesses> {
  const result: TopProcesses = { cpu: null, mem: null, errors: [] }
  const names = new Map<number, string>()
  try {
    const rows = parseMacPs(await command('/bin/ps', ['-Aco', 'pid=,pcpu=,comm=']))
    for (const { pid, name } of rows) names.set(pid, name)
    result.cpu = ranked(rows, count)
  } catch (e) {
    logError('sysinfo: read macOS process CPU failed', e)
    result.errors.push(e instanceof Error ? e.message : String(e))
  }
  try {
    const rows = parseMacTop(await command('/usr/bin/top', ['-l', '1', '-o', 'mem', '-n', String(count), '-stats', 'pid,mem,command']))
    // `top` 把程序名截到 16 个字符，完整的以 `ps` 为准。
    result.mem = ranked(rows.map(row => ({ ...row, name: names.get(row.pid) ?? row.name })), count)
  } catch (e) {
    logError('sysinfo: read macOS process memory failed', e)
    result.errors.push(e instanceof Error ? e.message : String(e))
  }
  return result
}

/** /proc 里的 CPU 时间固定以 1/100 秒计，与内核的时钟频率无关。 */
const LINUX_TICK_MS = 10

/** 全部进程的累计 CPU 时间和常驻内存（以页计）。/proc 由内核在内存里现算，不会像网络卷那样卡住。 */
function linuxSnapshot(root: string): Snapshot[] {
  const rows = readdirSync(root).filter(entry => /^\d+$/.test(entry)).flatMap(pid => {
    let stat: string
    // 列目录之后已经退出的进程读不到，跳过。
    try { stat = readFileSync(`${root}/${pid}/stat`, 'utf8') } catch { return [] }
    // 程序名写在括号里，自己也可能含空格和括号，所以其余各列从最后一个右括号往后数。
    const end = stat.lastIndexOf(')')
    const fields = stat.slice(end + 2).split(' ')
    return [{
      pid: Number(pid), name: stat.slice(stat.indexOf('(') + 1, end),
      cpuMs: (Number(fields[11]) + Number(fields[12])) * LINUX_TICK_MS, mem: Number(fields[21]),
    }]
  })
  if (!rows.length) throw new Error(`${root} 里没有可读的进程`)
  return rows
}

/** Node 24 起把主线程命名为 MainThread，进程名跟着变，改用可执行文件的名字；别的用户的进程看不到，照原样写。 */
function linuxName(root: string, { pid, name }: ProcessUsage): string {
  if (name !== 'MainThread') return name
  try { return basename(readlinkSync(`${root}/${pid}/exe`)).replace(/ \(deleted\)$/, '') } catch { return name }
}

/** 一页多大随机器而变，入榜的几个进程改从 `status` 取字节数；刚好退出的不列。 */
function linuxMemory(root: string, pid: number): number {
  try {
    return Number(readFileSync(`${root}/${pid}/status`, 'utf8').match(/^VmRSS:\s+(\d+) kB$/m)?.[1] ?? 0) * 1024
  } catch { return 0 }
}

export async function readLinuxProcesses(count = TOP_COUNT, root = '/proc', sampleMs = CPU_SAMPLE_MS): Promise<TopProcesses> {
  try {
    const startedAt = performance.now()
    const before = linuxSnapshot(root)
    await new Promise(resolve => setTimeout(resolve, sampleMs))
    const elapsedMs = performance.now() - startedAt
    const after = linuxSnapshot(root)
    const named = (row: ProcessUsage): ProcessUsage => ({ ...row, name: linuxName(root, row) })
    const byPages = ranked(after.map(({ pid, name, mem }) => ({ pid, name, value: mem })), count)
    return {
      cpu: ranked(cpuPercent(before, after, elapsedMs), count).map(named),
      mem: ranked(byPages.map(row => ({ ...named(row), value: linuxMemory(root, row.pid) })), count),
      errors: [],
    }
  } catch (e) {
    logError('sysinfo: read Linux processes failed', e)
    return { cpu: null, mem: null, errors: [e instanceof Error ? e.message : String(e)] }
  }
}

/** 隔半秒查两次全部进程。程序名就是文件名，不会含引号和反斜杠，可以直接拼成 JSON。 */
const WINDOWS_PROCESSES_QUERY = `
try {
  $searcher = [wmisearcher]'SELECT ProcessId, ParentProcessId, Name, KernelModeTime, UserModeTime, WorkingSetSize FROM Win32_Process'
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $samples = foreach ($wait in 0, ${CPU_SAMPLE_MS}) {
    [Threading.Thread]::Sleep($wait)
    $found = @($searcher.Get())
    $at = $clock.ElapsedMilliseconds
    $rows = foreach ($p in $found) {
      $cpuMs = [long](($p.KernelModeTime + $p.UserModeTime) / 10000)
      '[' + $p.ProcessId + ',' + $p.ParentProcessId + ',"' + $p.Name + '",' + $cpuMs + ',' + [long]$p.WorkingSetSize + ']'
    }
    '{"at":' + $at + ',"rows":[' + ($rows -join ',') + ']}'
  }
  [Console]::Out.Write('[' + ($samples -join ',') + ']')
} catch {
  [Console]::Error.Write($_.Exception.Message)
  exit 1
}
`

interface WindowsSample { at: number; rows: Array<Snapshot & { parent: number }> }

export function parseWindowsProcesses(raw: string): [WindowsSample, WindowsSample] {
  const invalid = new Error('进程查询结果无效')
  const samples: unknown = JSON.parse(raw)
  if (!Array.isArray(samples) || samples.length !== 2) throw invalid
  return samples.map(sample => {
    const { at, rows } = (sample ?? {}) as Record<string, unknown>
    if (typeof at !== 'number' || !Array.isArray(rows) || !rows.length) throw invalid
    return { at, rows: rows.map(row => {
      const [pid, parent, name, cpuMs, mem] = Array.isArray(row) ? row : []
      if (typeof name !== 'string' || ![pid, parent, cpuMs, mem].every(Number.isFinite)) throw invalid
      return { pid, parent, name, cpuMs, mem }
    }) }
  }) as [WindowsSample, WindowsSample]
}

export async function readWindowsProcesses(
  command: HostCommand, count = TOP_COUNT, cores = cpus().length, daemonPid = process.pid,
): Promise<TopProcesses> {
  try {
    const [before, after] = parseWindowsProcesses(
      await command('powershell.exe', powershellArgs(WINDOWS_PROCESSES_QUERY), POWERSHELL_TIMEOUT_MS))
    const totalMs = (after.at - before.at) * cores
    if (!(totalMs > 0)) throw new Error('进程采样时间或核数无效')
    // 0 号是空闲时间，不是进程；daemon 自己为读主机信息启动的 PowerShell 也不算。
    const rows = after.rows.filter(row => row.pid !== 0 && !(row.parent === daemonPid && /^powershell\.exe$/i.test(row.name)))
    return {
      cpu: ranked(cpuPercent(before.rows, rows, totalMs), count),
      mem: ranked(rows.map(({ pid, name, mem }) => ({ pid, name, value: mem })), count),
      errors: [],
    }
  } catch (e) {
    const message = powershellFailure(e)
    logError('sysinfo: Windows process query failed', { message, code: (e as { code?: unknown }).code })
    return { cpu: null, mem: null, errors: [message] }
  }
}
