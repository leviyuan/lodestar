/**
 * 单聊进程榜的补充说明。只查已经入榜、单看程序名分不清用途的进程。
 * 原始命令行仅在这里短暂使用，不能传给卡片、错误详情、日志或下一次查询。
 */
import { readFileSync, readlinkSync } from 'node:fs'
import { uptime } from 'node:os'
import { posix, win32 } from 'node:path'
import { logError } from './log'
import { powershellArgs, powershellFailure } from './powershell'
import { parseProcessElapsed, runHostCommand, type HostCommand } from './sysinfo'
import type { ProcessUsage, TopProcesses } from './top-processes'

/** 不可见的工作区只用作目录边界，避免把嵌套项目里的脚本算到外层项目。 */
export interface ProcessWorkspace { dir: string; name: string | null }

interface Launch { argv: string[]; cwd?: string; uptimeMs?: number }
type Runtime = 'python' | 'node' | 'bun' | 'godot'

function runtime(name: string): Runtime | undefined {
  const program = name.toLowerCase().replace(/\.exe$/, '')
  if (/^pythonw?(?:\d+(?:\.\d+)*)?$/.test(program)) return 'python'
  if (/^node(?:js)?$/.test(program)) return 'node'
  if (program === 'bun') return 'bun'
  if (/^godot(?:[._-]?v?\d[\w.-]*)?$/.test(program)) return 'godot'
}

/** 只从固定的选项、常见工具入口生成公共标签。绝不从参数里搜看起来像文件名的字符串。 */
function task(kind: Runtime, args: string[]): { label?: string; script?: string; directory?: string } {
  if (kind === 'godot') {
    const end = args.findIndex(arg => arg === '--' || arg === '++')
    const flags = end < 0 ? args : args.slice(0, end)
    const has = (...options: string[]) => options.some(option => flags.includes(option))
    if (has('-p', '--project-manager')) return { label: '项目管理器', directory: '' }
    const index = flags.indexOf('--path')
    const file = flags.find(arg => /(?:^|[\\/])project\.godot$/i.test(arg))
    const directory = index >= 0 ? flags[index + 1] ?? '' : file?.replace(/project\.godot$/i, '.')
    const label = has('--export-release', '--export-debug', '--export-pack', '--export-patch', '--export') ? '导出'
      : has('--import') ? '资源导入' : has('-s', '--script') ? '脚本'
      : has('-e', '--editor', '--recovery-mode') ? '编辑器'
      : has('--headless') ? '无窗口运行' : has('--remote-debug') ? '调试运行' : directory ? '运行' : undefined
    return { label, directory }
  }

  let i = 0
  if (kind === 'python') {
    while (/^-[uBOEsISqv]+$/.test(args[i] ?? '')) i++
    if (args[i] === '-m') {
      const label = ['http.server', 'pytest', 'pip', 'uvicorn', 'flask', 'jupyter', 'unittest'].find(name => name === args[i + 1])
      return { label }
    }
    if (args[i] === '-c') return { label: '内联代码' }
  } else {
    if (kind === 'bun' && args[i] === 'run') i++
    while (/^--(?:inspect(?:-brk)?(?:=.*)?|watch|enable-source-maps|no-warnings|max-old-space-size=\d+)$/.test(args[i] ?? '')) i++
    if (/^(?:-[ep]|--eval|--print)(?:=|$)/.test(args[i] ?? '')) return { label: '内联代码' }
  }
  if (args[i] === '--') i++
  const entry = args[i]
  if (!entry || entry.startsWith('-') || /[\r\n=]/.test(entry)) return {}
  const leaf = entry.split(/[\\/]/).at(-1)!
  if (kind !== 'python') {
    if (leaf === 'npm-cli.js' || leaf === 'npx-cli.js') return { label: leaf === 'npm-cli.js' ? 'npm' : 'npx' }
    const tool = ['vite', 'next', 'webpack', 'tsc', 'tsx', 'vitest', 'eslint', 'playwright'].find(name => name === leaf || leaf === name + '.js')
    if (tool) return { label: tool }
  }
  if (kind === 'python' ? /\.pyw?$/i.test(leaf) : /\.[cm]?[jt]sx?$/i.test(leaf)) return { script: entry }
  return {}
}

function workspaceLookup(workspaces: readonly ProcessWorkspace[], platform: NodeJS.Platform) {
  const path = platform === 'win32' ? win32 : posix
  // macOS 的 lsof 返回 /private/var/...，工作区可能写的是 /var/...。只统一系统别名，
  // 不为每次面板刷新遍历磁盘或对不可信的命令行路径做 realpath。
  const key = (dir: string) => platform === 'win32' ? dir.toLowerCase()
    : platform === 'darwin' ? dir.replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/, '') : dir
  const names = new Map<string, Set<string>>()
  for (const { dir, name } of workspaces) {
    if (!path.isAbsolute(dir)) continue
    const root = key(path.resolve(dir))
    const group = names.get(root) ?? new Set<string>()
    if (name) group.add(name)
    names.set(root, group)
  }
  return (target: string | undefined, cwd?: string): string | undefined => {
    if (!target || target.length > 4096 || (!path.isAbsolute(target) && !cwd)) return
    let dir = key(path.resolve(cwd ?? '', target))
    // 逐层按目录名比较，不把 foo-web 算到 foo，也不跨过不可见或有歧义的工作区。
    while (dir !== path.dirname(dir)) {
      const group = names.get(dir)
      if (group) return group.size === 1 ? [...group][0] : undefined
      dir = path.dirname(dir)
    }
  }
}

// 详情是可选的，慢查询不能占满单聊刷新应答的 2.5 秒。子进程错误可能带命令行，不回显原文。
async function query(command: HostCommand, file: string, args: string[]): Promise<string> {
  try { return await command(file, args, 750) }
  catch (e) {
    // 一项已退出时 lsof 也可能以 1 退出，其他进程的 cwd 仍然可用。
    const { code, stdout } = e as { code?: unknown; stdout?: unknown }
    if (file === '/usr/sbin/lsof' && code === 1 && typeof stdout === 'string') return stdout
    logError('sysinfo: process detail query failed', file === 'powershell.exe' ? powershellFailure(e) : e)
    return ''
  }
}

/** ps 输出已把参数用空格连接，Windows 保留双引号。只解析开头的简单参数，不尝试执行或还原 shell。 */
function words(line: string): string[] {
  return (line.match(/"[^"]*"|\S+/g) ?? []).map(word => word.replace(/^"(.*)"$/, '$1'))
}

async function macLaunches(pids: number[], command: HostCommand, needCwd: boolean): Promise<Map<number, Launch>> {
  const ids = pids.join(',')
  const [ps, files] = await Promise.all([
    query(command, '/bin/ps', ['-ww', '-p', ids, '-o', 'pid=,etime=,args=']),
    needCwd ? query(command, '/usr/sbin/lsof', ['-nP', '-a', '-p', ids, '-d', 'cwd', '-Fn0']) : '',
  ])
  const dirs = new Map<number, string>()
  let pid = 0
  for (const field of files.split('\0')) {
    const value = field.replace(/^\n/, '')
    if (value.startsWith('p')) pid = Number(value.slice(1))
    if (value.startsWith('n/')) dirs.set(pid, value.slice(1))
  }
  const result = new Map<number, Launch>()
  for (const line of ps.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+([\d:-]+)\s+(.+)$/)
    if (!match) continue
    const id = Number(match[1])
    try {
      const seconds = parseProcessElapsed(match[1] + ' ' + match[2]).get(id)!
      result.set(id, { argv: words(match[3]), cwd: dirs.get(id), uptimeMs: seconds * 1000 })
    } catch { /* 进程已退出或时间字段不完整 */ }
  }
  return result
}

function linuxLaunches(pids: number[], root: string, needCwd: boolean): Map<number, Launch> {
  const result = new Map<number, Launch>()
  for (const pid of pids) {
    const dir = root + '/' + pid
    try {
      const argv = readFileSync(dir + '/cmdline', 'utf8').split('\0')
      const launch: Launch = { argv }
      result.set(pid, launch)
      // Linux stat 第 22 列是自开机以来的启动时刻，单位同 CPU 计数。
      const stat = readFileSync(dir + '/stat', 'utf8')
      const start = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])
      if (start > 0) launch.uptimeMs = Math.max(0, uptime() * 1000 - start * 10)
      if (needCwd) launch.cwd = readlinkSync(dir + '/cwd')
    } catch { /* 进程已退出或无权读取，已读到的部分仍可用 */ }
  }
  return result
}

async function windowsLaunches(pids: number[], command: HostCommand): Promise<Map<number, Launch>> {
  // WMI 没有 cwd。路径用绝对入口匹配，参数可能有引号、制表符和换行，编码后每行只对应一个 PID。
  const where = pids.map(pid => 'ProcessId = ' + pid).join(' OR ')
  const script = `
$search = [wmisearcher]'SELECT ProcessId, CreationDate, CommandLine FROM Win32_Process WHERE ${where}'
foreach ($p in $search.Get()) {
  if (!$p.CommandLine) { continue }
  $start = [Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate)
  $ms = [long]([DateTime]::Now - $start).TotalMilliseconds
  [Console]::Out.WriteLine([string]$p.ProcessId + ' ' + $ms + ' ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p.CommandLine)))
}`
  const raw = await query(command, 'powershell.exe', powershellArgs(script))
  const result = new Map<number, Launch>()
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^(\d+) (\d+) ([\w+/=]+)$/)
    if (match) result.set(Number(match[1]), { argv: words(Buffer.from(match[3], 'base64').toString()), uptimeMs: Number(match[2]) })
  }
  return result
}

export async function readProcessDetails(
  processes: TopProcesses, workspaces: readonly ProcessWorkspace[],
  { platform = process.platform, command = runHostCommand, procRoot = '/proc' } = {},
): Promise<TopProcesses> {
  const rows = [...processes.cpu ?? [], ...processes.mem ?? []]
  const pids = [...new Set(rows.filter(row => !row.detail && runtime(row.name) && Number.isSafeInteger(row.pid) && row.pid > 0).map(row => row.pid))]
  if (!pids.length) return processes
  const needCwd = workspaces.some(ws => ws.name)
  const launches = platform === 'darwin' ? await macLaunches(pids, command, needCwd)
    : platform === 'linux' ? linuxLaunches(pids, procRoot, needCwd)
    : platform === 'win32' ? await windowsLaunches(pids, command) : new Map<number, Launch>()
  const projectOf = workspaceLookup(workspaces, platform)
  const describe = (row: ProcessUsage): ProcessUsage => {
    const launch = launches.get(row.pid)
    const kind = runtime(row.name)
    if (row.detail || !kind || !launch) return row
    const { argv, cwd, uptimeMs } = launch
    // 进程在采样与补查之间可能退出，或启动器改写了进程标题。入口无法确认就不解析参数。
    if (kind !== runtime(win32.basename(argv[0] ?? ''))) return row
    const { label, script, directory } = task(kind, argv.slice(1))
    const project = projectOf(directory ?? script ?? cwd, cwd)
    const leaf = script && win32.basename(script)
    const filename = project && leaf && /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,47}$/u.test(leaf) ? leaf : undefined
    const detail = [project, label ?? filename].filter(Boolean).join(' · ')
    return detail ? { ...row, detail } : uptimeMs != null ? { ...row, uptimeMs } : row
  }
  return { cpu: processes.cpu?.map(describe) ?? null, mem: processes.mem?.map(describe) ?? null, errors: processes.errors }
}
