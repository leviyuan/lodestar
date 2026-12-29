/**
 * Lightweight host snapshot for the `hi` console panel —— CPU 负载、
 * 内存、占用最多的几个进程、工作目录所在磁盘、以及当前用户下的 cc-* / codex-* 服务。
 *
 * 服务前缀约定:AI 助手拉起的常驻进程通常走
 *   systemd-run --user --unit=cc-<project>-<purpose> -- <cmd>
 *   systemd-run --user --unit=codex-<project>-<purpose> -- <cmd>
 * `hi` 面板只列这两个前缀,是要让 daemon 这台机器上的"AI 拉起来的活儿"
 * 一眼可见,跟系统自带 / 第三方服务区分开。
 *
 * 所有数据源都是本机文件 / 系统调用,没有网络往返:
 *   os.loadavg()          —— Linux / macOS 的 1m / 5m / 15m
 *   os.cpus()             —— Windows 没有平均负载，取半秒内全部核心的占用
 *   /proc/meminfo          —— Linux Total / Available
 *   vm_stat + os.totalmem —— macOS 应用、wired、压缩内存
 *   os.totalmem / freemem —— Windows 总量与可用内存（与任务管理器一致）
 *   top-processes.ts       —— 占 CPU、内存最多的几个进程
 *   statfs(path)           —— 工作目录所在磁盘的容量
 *   /proc/uptime           —— monotonic seconds since boot (uptime 推算)
 *   systemctl --user show  —— cc-* / codex-* 服务的状态与启动时间
 *   launchctl list + ps    —— macOS 当前用户服务状态与进程运行时长
 *   launchctl list <label> + stat —— macOS 已停任务的上次活跃（launchd 不给时间戳，
 *                             只能取它配置的 stdout/stderr 日志最后写入时间）
 *   Schedule.Service (COM) —— Windows 任务计划程序里 cc-* / codex-* 任务的状态、上次运行时间和结果
 *
 * 失败可见: 任何一段读不到就把对应字段标 null,卡片层按 null 渲染
 * `MISS`,绝不假数据 (no_fallbacks)。
 */

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { access, stat, statfs } from 'node:fs/promises'
import { cpus, freemem, loadavg, totalmem } from 'node:os'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'
import { logError } from './log'
import { POWERSHELL_TIMEOUT_MS, powershellArgs, powershellFailure } from './powershell'
import { CPU_SAMPLE_MS, readLinuxProcesses, readMacProcesses, readWindowsProcesses, type TopProcesses } from './top-processes'

const execFileAsync = promisify(execFile)

/** 工作目录与 launchd 日志可能在失联的网络卷上：同步调用会卡住整个 daemon，所以这些路径
 * 只用异步读取，超时与这里 launchctl / ps 等命令的读取超时一致，超时按 MISS。测试替换以模拟失联的卷。 */
export const sysinfoFs = {
  timeoutMs: 2000,
  access: (path: string): Promise<void> => access(path),
  stat: (path: string): Promise<{ isFile(): boolean; mtimeMs: number }> => stat(path),
  statfs: (path: string): Promise<{ bsize: number; blocks: number; bavail: number }> => statfs(path),
}

/** 同一路径上一次读取还没返回时复用它：卡住的调用一直占着一个线程，再次读取不再叠加。 */
const pendingFsReads = new Map<string, Promise<unknown>>()

class FsReadTimeout extends Error {
  constructor(timeoutMs: number) {
    super(`文件系统读取超时（${timeoutMs / 1000}s）`)
    this.name = 'FsReadTimeout'
  }
}

function readFsWithTimeout<T>(key: string, read: () => Promise<T>): Promise<T> {
  let pending = pendingFsReads.get(key) as Promise<T> | undefined
  if (!pending) {
    const started = read().finally(() => pendingFsReads.delete(key))
    pendingFsReads.set(key, started)
    pending = started
  }
  const timeoutMs = sysinfoFs.timeoutMs
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([pending, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new FsReadTimeout(timeoutMs)), timeoutMs)
  })]).finally(() => clearTimeout(timer))
}

export type CpuInfo =
  /** Linux / macOS：系统给的 1m / 5m / 15m 平均负载。 */
  | { cores: number; load1: number; load5: number; load15: number }
  /** Windows 没有平均负载：采样期间全部核心的占用，0–100。 */
  | { cores: number; percent: number }

export interface MemInfo {
  /** Bytes — Linux MemTotal / macOS、Windows os.totalmem() */
  totalBytes: number
  /** Bytes — Linux MemAvailable;macOS 总量减应用、wired 和压缩内存;Windows os.freemem()。 */
  availBytes: number
  usedBytes: number
  /** 0–100 */
  percent: number
}

export interface DiskInfo {
  totalBytes: number
  availBytes: number
  usedBytes: number
  /** 0–100;按 used / total */
  percent: number
}

export interface ServiceInfo {
  /** systemd 不带 .service 后缀;launchd 使用完整 label;Windows 是任务名，不带文件夹。 */
  name: string
  /** systemd ActiveState: active | inactive | failed | activating | deactivating */
  active: string
  /** SubState: running | exited | dead | start | stop-sigterm | ... */
  sub: string
  /** 自最近一次进入 active 状态起的秒数。从未活跃过则为 null。
   * 对 active 服务等于 "已运行 X 秒";对 inactive/failed 等于
   * "上次跑起来到现在过了 X 秒"。launchd 停止后无此数据。 */
  lastActiveAgoSec: number | null
  /** 当前 ActiveState 的持续秒数 (StateChangeTimestamp → 现在)。
   * 对 active 服务等于 lastActiveAgoSec;对 inactive 服务等于
   * "已停了多久";对 activating/deactivating 等于"切换中多久"。 */
  stateAgoSec: number | null
  /** false 仅表示系统明确报告从未启动;null/缺失表示未知。 */
  hasStarted?: boolean | null
  /** 上一次的退出状态。launchctl 用负数表示终止信号;Windows 是无符号 32 位的退出码或系统错误。 */
  lastExitStatus?: number
  /** 已读取状态但无法读取运行时长时保留服务及具体错误（原文；卡片行内只写 MISS，原因折叠展示一次）。 */
  error?: string
}

export interface SysInfo {
  cpu: CpuInfo | null
  mem: MemInfo | null
  processes: TopProcesses
  disks: DiskInfo[]
  services: ServiceInfo[]
  /** 查询失败时返回具体错误;只有成功且无匹配服务才为空数组 + null。 */
  servicesError: string | null
}

/** 用户态 systemd / launchd 服务的统一前缀。 */
export const SERVICE_PREFIXES = ['cc-', 'codex-'] as const
export const SERVICE_LABEL = 'cc-* / codex-*'

function readCpu(): CpuInfo | null {
  try {
    const [load1, load5, load15] = loadavg()
    const cores = cpus().length
    if (!cores || ![load1, load5, load15].every(n => Number.isFinite(n) && n >= 0)) {
      throw new Error('CPU 核数或负载无效')
    }
    return { cores, load1, load5, load15 }
  } catch (e) {
    logError('sysinfo: read CPU failed', e)
    return null
  }
}

function readMem(): MemInfo | null {
  try {
    const raw = readFileSync('/proc/meminfo', 'utf8')
    const find = (k: string): number => {
      const m = raw.match(new RegExp(`^${k}:\\s+(\\d+)\\s*kB`, 'm'))
      if (!m) throw new Error(`/proc/meminfo 缺少 ${k}`)
      return Number(m[1]) * 1024
    }
    const totalBytes = find('MemTotal')
    const availBytes = find('MemAvailable')
    if (totalBytes <= 0 || availBytes > totalBytes) throw new Error('/proc/meminfo 内存数据无效')
    const usedBytes = totalBytes - availBytes
    return {
      totalBytes, availBytes, usedBytes,
      percent: Math.round((usedBytes / totalBytes) * 100),
    }
  } catch (e) {
    logError('sysinfo: read memory failed', e)
    return null
  }
}

/** macOS 的已用内存 = 应用（anonymous - purgeable）+ wired + compressor。
 * 压缩部分取 occupied 而非 stored（压缩前页数），页大小取真实输出，兼容
 * Intel 的 4 KiB 和 Apple Silicon 的 16 KiB。不把可回收文件缓存算成已用。 */
export function parseMacMemory(raw: string, totalBytes: number): MemInfo {
  const pageMatch = raw.match(/^Mach Virtual Memory Statistics: \(page size of (\d+) bytes\)/m)
  if (!pageMatch) throw new Error('vm_stat 缺少 page size')
  const pageSize = Number(pageMatch[1])
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0 || !Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
    throw new Error('macOS 内存总量或 page size 无效')
  }
  const pages = (key: string): number => {
    const match = raw.match(new RegExp(`^${key}:\\s+(\\d+)\\.\\s*$`, 'm'))
    if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error(`vm_stat 缺少或无效 ${key}`)
    return Number(match[1])
  }
  const appPages = pages('Anonymous pages') - pages('Pages purgeable')
  const usedBytes = (appPages + pages('Pages wired down') + pages('Pages occupied by compressor')) * pageSize
  if (appPages < 0 || !Number.isSafeInteger(usedBytes) || usedBytes > totalBytes) {
    throw new Error('vm_stat 内存数据超出物理内存范围')
  }
  return { totalBytes, availBytes: totalBytes - usedBytes, usedBytes, percent: Math.round(usedBytes / totalBytes * 100) }
}

export type HostCommand = (file: string, args: string[], timeoutMs?: number) => Promise<string>

export const runHostCommand: HostCommand = async (file, args, timeoutMs = 2000) => {
  const { stdout } = await execFileAsync(file, args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    // 固定英文格式。不能用 C：`ps` 会把中文程序名写成 `M-d` 这样的转义。
    env: { ...process.env, LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8' },
    windowsHide: true,
  })
  return stdout
}

export async function readMacMemory(command: HostCommand = runHostCommand): Promise<MemInfo | null> {
  try {
    return parseMacMemory(await command('/usr/bin/vm_stat', []), totalmem())
  } catch (e) {
    logError('sysinfo: read macOS memory failed', e)
    return null
  }
}

interface LaunchdService extends ServiceInfo { pid: number | null }

interface ServiceList {
  services: ServiceInfo[]
  error: string | null
  /** 只用本次采样里原本就会出现在服务列表中的名字。 */
  byPid?: Map<number, string>
}

/** launchctl list 的三列协议: PID / 上次退出状态（负值为信号）/ Label。
 * 只看当前用户 bootstrap domain，不枚举系统服务，不读取 plist 中的环境变量。 */
export function parseLaunchctlList(raw: string): LaunchdService[] {
  const lines = raw.trim().split(/\r?\n/)
  if (!/^PID\s+Status\s+Label$/.test(lines.shift()?.trim() ?? '')) throw new Error('launchctl list 表头无效')
  const services: LaunchdService[] = []
  for (const line of lines) {
    if (!line.trim()) continue
    const match = line.trim().match(/^(\d+|-)\s+(-?\d+)\s+(\S+)$/)
    if (!match) throw new Error(`launchctl list 行无效: ${line.trim()}`)
    const [, pidText, statusText, name] = match
    if (!SERVICE_PREFIXES.some(prefix => name!.startsWith(prefix))) continue
    const pid = pidText === '-' ? null : Number(pidText)
    const lastExitStatus = Number(statusText)
    if ((pid !== null && (!Number.isSafeInteger(pid) || pid <= 0)) || !Number.isSafeInteger(lastExitStatus)) {
      throw new Error(`launchctl list PID 或退出状态无效: ${name}`)
    }
    services.push({
      name: name!, pid, lastExitStatus,
      active: pid !== null ? 'active' : lastExitStatus === 0 ? 'inactive' : 'failed',
      sub: pid !== null ? 'running' : lastExitStatus < 0 ? 'signal' : 'exited',
      hasStarted: pid !== null || lastExitStatus !== 0 ? true : null,
      lastActiveAgoSec: null, stateAgoSec: null,
    })
  }
  return services.sort((a, b) => a.name.localeCompare(b.name))
}

/** BSD ps etime: [[dd-]hh:]mm:ss;不解析受语言和时区影响的启动日期。 */
export function parseProcessElapsed(raw: string): Map<number, number> {
  const times = new Map<number, number>()
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    const match = line.trim().match(/^(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/)
    if (!match) throw new Error(`ps etime 行无效: ${line.trim()}`)
    const pid = Number(match[1])
    const days = match[2] === undefined ? 0 : Number(match[2])
    const hours = match[3] === undefined ? 0 : Number(match[3])
    const minutes = Number(match[4])
    const seconds = Number(match[5])
    const elapsed = ((days * 24 + hours) * 60 + minutes) * 60 + seconds
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(elapsed) || minutes >= 60 || seconds >= 60 || (match[2] !== undefined && (match[3] === undefined || hours >= 24))) {
      throw new Error(`ps etime 数值无效: ${line.trim()}`)
    }
    times.set(pid, elapsed)
  }
  return times
}

/** `launchctl list <label>` 并发上限：已停任务一般只有几个，避免几十个进程一起起。 */
const LAUNCHD_DETAIL_CONCURRENCY = 8

/** 日志最后写入时间；读不到为 null。 */
type MtimeReader = (path: string) => Promise<number | null> | number | null

export async function readMacServices(
  command: HostCommand = runHostCommand,
  mtimeMs: MtimeReader = statMtimeMs,
): Promise<ServiceList> {
  let jobs: LaunchdService[]
  try {
    jobs = parseLaunchctlList(await command('/bin/launchctl', ['list']))
  } catch (e) {
    logError('sysinfo: launchctl list failed', e)
    return { services: [], error: `launchctl 查询失败: ${e instanceof Error ? e.message : String(e)}` }
  }
  const running = jobs.filter(job => job.pid !== null)
  if (running.length > 0) {
    try {
      const times = parseProcessElapsed(await command('/bin/ps', ['-p', running.map(job => job.pid).join(','), '-o', 'pid=,etime=']))
      for (const job of running) {
        const elapsed = times.get(job.pid!)
        if (elapsed === undefined) {
          job.error = 'ps 未返回该进程'
          logError('sysinfo: service status failed', job.error)
        } else {
          job.lastActiveAgoSec = elapsed
          job.stateAgoSec = elapsed
        }
      }
    } catch (e) {
      logError('sysinfo: read service uptime failed', e)
      // 同一次失败的原文记在每个运行中服务上；卡片只展示一次。
      const reason = e instanceof Error ? e.message : String(e)
      for (const job of running) job.error = reason
    }
  }
  // 已停任务：launchd 只记录当前状态和累计运行次数，不给历史启动时间，所以用
  // `launchctl list <label>` 拿到它自己配置的日志路径，取最后写入时间作为
  // “上次活跃”的证据。读不到（没配日志或文件已清理）就保持 MISS，不猜、也不据此
  // 说从未启动。
  const idle = jobs.filter(job => job.pid === null)
  for (let i = 0; i < idle.length; i += LAUNCHD_DETAIL_CONCURRENCY) {
    await Promise.all(idle.slice(i, i + LAUNCHD_DETAIL_CONCURRENCY).map(async job => {
      const detail = await readLaunchdDetail(command, job.name)
      if (!detail) return
      const lastActiveMs = await launchdLastActiveMs(detail, mtimeMs)
      if (lastActiveMs === null) return
      job.lastActiveAgoSec = Math.max(0, (Date.now() - lastActiveMs) / 1000)
      job.hasStarted = true
    }))
  }
  return {
    services: jobs.map(({ pid: _pid, ...service }) => service), error: null,
    byPid: new Map(running.map(job => [job.pid!, job.name])),
  }
}

/** launchd 为任务配置的 stdout/stderr 日志路径。launchd 自己不提供时间戳，
 * 这两个文件是唯一能反映“最近跑过”的本地证据。 */
export interface LaunchdJobDetail {
  stdoutPath: string | null
  stderrPath: string | null
}

/** 解析 `launchctl list <label>` 的作业定义（旧式 plist）里的日志路径。
 * 没配日志时这两个键不存在，按没有证据处理。 */
export function parseLaunchdJobDetail(raw: string): LaunchdJobDetail {
  const path = (key: string): string | null => {
    const match = raw.match(new RegExp(`^\\s*"?${key}"?\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*;`, 'm'))
    const value = match?.[1]?.replace(/\\(.)/g, '$1').trim()
    return value ? value : null
  }
  return { stdoutPath: path('StandardOutPath'), stderrPath: path('StandardErrorPath') }
}

/** 取日志文件里最新的写入时间；两个路径都读不到返回 null。 */
export async function launchdLastActiveMs(detail: LaunchdJobDetail, mtimeMs: MtimeReader): Promise<number | null> {
  const paths = [detail.stdoutPath, detail.stderrPath].filter((path): path is string => !!path)
  let latest: number | null = null
  for (const mtime of await Promise.all(paths.map(path => mtimeMs(path)))) {
    if (mtime === null || !Number.isFinite(mtime) || mtime <= 0) continue
    latest = latest === null ? mtime : Math.max(latest, mtime)
  }
  return latest
}

/** 日志文件可能还没创建、已被清理、不可读或在失联的卷上读取超时：都只是没有证据，不算查询失败。 */
async function statMtimeMs(path: string): Promise<number | null> {
  try {
    const info = await readFsWithTimeout(`stat:${path}`, () => sysinfoFs.stat(path))
    return info.isFile() ? info.mtimeMs : null
  } catch {
    return null
  }
}

/** `launchctl list <label>` 读某个已加载任务的作业定义；任务已卸载或查询失败
 * 时只是没有日志证据，保持 MISS。 */
async function readLaunchdDetail(command: HostCommand, label: string): Promise<LaunchdJobDetail | null> {
  try {
    return parseLaunchdJobDetail(await command('/bin/launchctl', ['list', label]))
  } catch (e) {
    logError('sysinfo: read launchd job detail failed', e)
    return null
  }
}

/** 全部核心累计的忙、闲毫秒数。Windows 的 irq 已经算在 sys 里，不能再加一次。 */
function cpuTimes(): { cores: number; busy: number; idle: number } {
  const all = cpus()
  return all.reduce((sum, { times }) => ({
    cores: all.length, busy: sum.busy + times.user + times.sys, idle: sum.idle + times.idle,
  }), { cores: all.length, busy: 0, idle: 0 })
}

/** Windows 的 `os.loadavg()` 恒为 0，不能当成空闲显示；改取采样前后两次累计时间之差。 */
export async function readWindowsCpu(times = cpuTimes, sampleMs = CPU_SAMPLE_MS): Promise<CpuInfo | null> {
  try {
    const before = times()
    await new Promise(resolve => setTimeout(resolve, sampleMs))
    const after = times()
    const busy = after.busy - before.busy
    const idle = after.idle - before.idle
    if (!after.cores || !(busy >= 0) || !(idle >= 0) || !(busy + idle > 0)) throw new Error('CPU 核数或累计时间无效')
    return { cores: after.cores, percent: Math.round(busy / (busy + idle) * 100) }
  } catch (e) {
    logError('sysinfo: read Windows CPU failed', e)
    return null
  }
}

/** Windows 的可用内存即任务管理器里的「可用」，含随时可以收回的缓存。 */
export function readWindowsMemory(totalBytes = totalmem(), availBytes = freemem()): MemInfo | null {
  if (!(totalBytes > 0) || !(availBytes >= 0) || availBytes > totalBytes) {
    logError('sysinfo: read Windows memory failed', new Error('内存总量或可用量无效'))
    return null
  }
  const usedBytes = totalBytes - availBytes
  return { totalBytes, availBytes, usedBytes, percent: Math.round(usedBytes / totalBytes * 100) }
}

/** 查任务计划程序里 cc-* / codex-* 的任务，含子文件夹；微软自己的文件夹不看。
 * 走 COM 接口：状态、结果和时间是数值，与系统语言无关（`schtasks` 的列名、状态和日期跟着语言变）。
 * 当前用户无权查看的文件夹里不会有他自己的任务，跳过；其他错误只把原因写到 stderr。
 * 任务名就是文件名，不会含引号和反斜杠，可以直接拼成 JSON。 */
const WINDOWS_TASKS_QUERY = `
try {
  $service = [Activator]::CreateInstance([Type]::GetTypeFromProgID('Schedule.Service'))
  $service.Connect()
  $folders = @($service.GetFolder('\\'))
  $tasks = @()
  for ($i = 0; $i -lt $folders.Count; $i++) {
    try {
      foreach ($child in $folders[$i].GetFolders(0)) { if ($child.Path -ne '\\Microsoft') { $folders += $child } }
      foreach ($task in $folders[$i].GetTasks(1)) {
        if ($task.Name -cmatch '^(${SERVICE_PREFIXES.join('|')})') {
          $startedAt = ([DateTimeOffset]$task.LastRunTime).ToUnixTimeMilliseconds()
          $tasks += '{"name":"' + $task.Name + '","state":' + [int]$task.State + ',"result":' + [int]$task.LastTaskResult + ',"startedAt":' + $startedAt + '}'
        }
      }
    } catch [UnauthorizedAccessException] {}
  }
  [Console]::Out.Write('[' + ($tasks -join ',') + ']')
} catch {
  [Console]::Error.Write($_.Exception.Message)
  exit 1
}
`

/** 任务计划程序的 TASK_STATE。 */
const TASK_DISABLED = 1
const TASK_QUEUED = 2
const TASK_RUNNING = 4
/** 上次结果里 0x41300–0x413FF 是任务计划程序自己的状态码（正在运行、被手动结束等），不是程序的退出码。 */
const TASK_NEVER_RUN = 0x41303
const isSchedulerStatus = (result: number): boolean => result >= 0x41300 && result <= 0x413ff

/** 解析 `WINDOWS_TASKS_QUERY` 的 JSON。任务计划程序只记最近一次启动的时间，不记何时结束：
 * 运行中的任务以它为「已运行」，其余只作「上次活跃」。用户停用的任务不算挂掉。 */
export function parseWindowsTasks(raw: string, now = Date.now()): ServiceInfo[] {
  const rows: unknown = JSON.parse(raw)
  if (!Array.isArray(rows)) throw new Error('任务计划查询结果无效')
  const services: ServiceInfo[] = []
  for (const row of rows) {
    const { name, state, result, startedAt } = (row ?? {}) as Record<string, unknown>
    if (typeof name !== 'string' || typeof state !== 'number' || typeof result !== 'number' || typeof startedAt !== 'number'
      || ![state, result, startedAt].every(Number.isSafeInteger)) throw new Error('任务计划查询结果无效')
    const hasStarted = result !== TASK_NEVER_RUN
    const startedAgoSec = hasStarted ? Math.max(0, (now - startedAt) / 1000) : null
    const failed = result !== 0 && !isSchedulerStatus(result) && state !== TASK_DISABLED
    services.push({
      name, hasStarted, lastActiveAgoSec: startedAgoSec,
      stateAgoSec: state === TASK_RUNNING ? startedAgoSec : null,
      active: state === TASK_RUNNING ? 'active' : state === TASK_QUEUED ? 'activating' : failed ? 'failed' : 'inactive',
      sub: state === TASK_RUNNING ? 'running' : state === TASK_QUEUED ? 'queued' : state === TASK_DISABLED ? 'disabled' : 'ready',
      ...(isSchedulerStatus(result) ? {} : { lastExitStatus: result >>> 0 }),
    })
  }
  return services.sort((a, b) => a.name.localeCompare(b.name))
}

export async function readWindowsServices(command: HostCommand = runHostCommand): Promise<{ services: ServiceInfo[]; error: string | null }> {
  try {
    const raw = await command('powershell.exe', powershellArgs(WINDOWS_TASKS_QUERY), POWERSHELL_TIMEOUT_MS)
    return { services: parseWindowsTasks(raw), error: null }
  } catch (e) {
    const message = powershellFailure(e)
    logError('sysinfo: Windows scheduled task query failed', { message, code: (e as { code?: unknown }).code })
    return { services: [], error: `任务计划查询失败: ${message}` }
  }
}

/** statfs 拿到的 blocks/bavail 都按 f_frsize 计算 bytes —— 注意
 * `usedBytes` 用 total - avail (不是 total - free),跟 `df` 的 Use% 列
 * 一致 (排除 root 保留块)。读取超时同样按 MISS。 */
export async function readDiskFor(path: string): Promise<DiskInfo | null> {
  try {
    const s = await readFsWithTimeout(`statfs:${path}`, () => sysinfoFs.statfs(path))
    const totalBytes = s.blocks * s.bsize
    const availBytes = s.bavail * s.bsize
    const usedBytes = Math.max(0, totalBytes - availBytes)
    if (!totalBytes) return null
    return {
      totalBytes, availBytes, usedBytes,
      percent: Math.round((usedBytes / totalBytes) * 100),
    }
  } catch (e) {
    logError('sysinfo: read filesystem statistics failed', e)
    return null
  }
}

/** 只看工作目录所在的磁盘：项目工作目录在哪个文件系统，面板就显示哪一个。
 * 目录还不存在（新建的项目根目录）时沿上级找到最近的已有目录，仍能报出它所在的磁盘；
 * 读取超时（失联的卷）按 MISS，不改报上级目录所在的另一块磁盘。 */
export async function readWorkDirDisk(workDir: string): Promise<DiskInfo[]> {
  let path: string
  try {
    path = resolve(workDir)
  } catch (e) {
    logError('sysinfo: resolve working directory failed', e)
    return []
  }
  for (;;) {
    try {
      await readFsWithTimeout(`access:${path}`, () => sysinfoFs.access(path))
      break
    } catch (e) {
      if (e instanceof FsReadTimeout) {
        logError('sysinfo: read filesystem statistics failed', e)
        return []
      }
      const parent = dirname(path)
      if (parent === path) return []
      path = parent
    }
  }
  const disk = await readDiskFor(path)
  return disk ? [disk] : []
}

/** /proc/uptime 第一个数是 monotonic 自启动以来的秒数。 */
function readMonotonicSec(): number | null {
  try {
    const raw = readFileSync('/proc/uptime', 'utf8').trim().split(/\s+/)
    return parseFloat(raw[0] ?? '0')
  } catch {
    return null
  }
}

/** 用 `node:child_process.execFile` 跑 `systemctl --user` —— 跨 Bun /
 * Node 通用,超时(默认 2s)由 execFile 内置 timeout 处理,非零退出码
 * execFile 会 reject,被外层 catch 统一兜成 null,跟旧版 Bun.spawn 行为
 * 一致(调用方拿 null 走 error 分支)。仅由 readSysInfo 的 Linux 分支调用。 */
async function runSystemctl(args: string[], timeoutMs = 2000): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('systemctl', ['--user', ...args], {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    })
    return stdout
  } catch (e) {
    logError('sysinfo: systemctl failed', e)
    return null
  }
}

function isManagedServiceUnit(unit: string): boolean {
  return SERVICE_PREFIXES.some(prefix => unit.startsWith(prefix)) && unit.endsWith('.service')
}

/** 列 `${SERVICE_LABEL}` 服务并解析:第 1 步用 list-units 拿名字,
 * 第 2 步用单次 show -p 拿状态 + ActiveEnterTimestampMonotonic。两步
 * 都是本地调用,加起来 < 100ms。 */
async function readServices(): Promise<ServiceList> {
  // list-units 输出每行: "<unit> <load> <active> <sub> <description>"。
  // --all 把 inactive 也列出来 (用户停过的服务也值得在面板看到)。
  // 加 --plain --no-legend 关掉表格修饰和 footer,方便机器解析。
  const listOut = await runSystemctl([
    'list-units', '--type=service', '--all', '--no-legend', '--plain',
    ...SERVICE_PREFIXES.map(prefix => `${prefix}*`),
  ])
  if (listOut === null) {
    return { services: [], error: 'systemctl 不可用' }
  }
  const lines = listOut.split('\n').map(l => l.trim()).filter(l => l.length > 0)
  if (lines.length === 0) return { services: [], error: null }

  const names: string[] = []
  for (const line of lines) {
    // 第一列是 unit 全名,可能带前缀●;.service 后缀去掉。
    const cols = line.replace(/^●\s*/, '').split(/\s+/)
    const unit = cols[0]
    if (!unit) continue
    if (!isManagedServiceUnit(unit)) continue
    names.push(unit)
  }
  if (names.length === 0) return { services: [], error: null }

  // 一次性 show 多个 unit:每个 unit 输出一段属性,段之间空行分隔。
  // ActiveEnter = 最近一次进入 active 的时刻 (即使现在已 inactive 也保留);
  // StateChange = 当前 ActiveState 进入时刻。两者对 active 服务相同,
  // 对 inactive 服务分别是"上次活跃"与"停了多久"。
  const showOut = await runSystemctl([
    'show', ...names,
    '-p', 'Id',
    '-p', 'MainPID',
    '-p', 'ActiveState',
    '-p', 'SubState',
    '-p', 'ActiveEnterTimestampMonotonic',
    '-p', 'StateChangeTimestampMonotonic',
  ])
  if (showOut === null) return { services: [], error: 'systemctl show 失败' }

  const monotonicNowSec = readMonotonicSec()
  const blocks = showOut.split(/\n\s*\n/)
  const services: ServiceInfo[] = []
  const byPid = new Map<number, string>()
  const ageFrom = (microStr: string | undefined): number | null => {
    const micro = parseInt(microStr ?? '0', 10)
    if (micro <= 0 || monotonicNowSec === null) return null
    return Math.max(0, monotonicNowSec - micro / 1_000_000)
  }
  for (const block of blocks) {
    const props: Record<string, string> = {}
    for (const line of block.split('\n')) {
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      props[line.slice(0, eq)] = line.slice(eq + 1)
    }
    const id = props.Id ?? ''
    if (!isManagedServiceUnit(id)) continue
    const name = id.replace(/\.service$/, '')
    const pid = Number(props.MainPID)
    if (props.ActiveState === 'active' && Number.isSafeInteger(pid) && pid > 0) byPid.set(pid, name)
    services.push({
      name,
      active: props.ActiveState ?? 'unknown',
      sub: props.SubState ?? '',
      lastActiveAgoSec: ageFrom(props.ActiveEnterTimestampMonotonic),
      stateAgoSec: ageFrom(props.StateChangeTimestampMonotonic),
      hasStarted: props.ActiveEnterTimestampMonotonic === '0' ? false : null,
    })
  }
  services.sort((a, b) => a.name.localeCompare(b.name))
  return { services, error: null, byPid }
}

/** 工作目录缺省取 daemon 的当前目录；调用方（单聊面板）传入项目工作目录的根，按它所在磁盘显示容量。 */
export async function readSysInfo(workDir: string = process.cwd()): Promise<SysInfo> {
  if (process.platform === 'win32') {
    // 先采完 CPU 再启动 PowerShell：它启动时会占满一个核，不能算进这台机器的占用里。
    const cpu = await readWindowsCpu()
    const [disks, processes, { services, error }] = await Promise.all([
      readWorkDirDisk(workDir), readWindowsProcesses(runHostCommand), readWindowsServices(),
    ])
    return { cpu, mem: readWindowsMemory(), processes, disks, services, servicesError: error }
  }
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    return {
      cpu: null, mem: null, processes: { cpu: null, mem: null, errors: [] }, disks: [], services: [],
      servicesError: `${process.platform}: sysinfo 暂未支持`,
    }
  }
  const cpu = readCpu()
  const [disks, mem, processes, { services, error, byPid }] = await Promise.all([
    readWorkDirDisk(workDir),
    process.platform === 'darwin' ? readMacMemory() : readMem(),
    process.platform === 'darwin' ? readMacProcesses(runHostCommand) : readLinuxProcesses(),
    process.platform === 'darwin' ? readMacServices() : readServices(),
  ])
  // 服务名已经对读者可见。主进程命中时可直接标注，不再读取它的启动参数。
  for (const row of [...processes.cpu ?? [], ...processes.mem ?? []]) {
    const service = byPid?.get(row.pid)
    if (service && service !== row.name) row.detail = service
  }
  return { cpu, mem, processes, disks, services, servicesError: error }
}
