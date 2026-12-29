import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readProcessDetails, type ProcessWorkspace } from './process-details'
import type { HostCommand } from './sysinfo'
import type { TopProcesses } from './top-processes'

const cpu = (name: string, pid = 12) => ({ pid, name, value: 16 })
const project = { name: '示例', dir: '/var/work/demo' }
const cwd = (pid: number, path: string) => 'p' + pid + '\0\nfcwd\0n' + path + '\0\n'

async function macRow(name: string, args: string, projects: ProcessWorkspace[] = [project]) {
  const command: HostCommand = async file => file === '/bin/ps' ? '12 01:23 ' + args : cwd(12, project.dir)
  const rows = await readProcessDetails({ cpu: [cpu(name)], mem: null, errors: [] }, projects, { platform: 'darwin', command })
  return rows.cpu![0]
}

describe('process descriptions', () => {
  test('one bounded query per source for both lists, including relative entries and the macOS /private alias', async () => {
    const calls: unknown[] = []
    const command: HostCommand = async (file, args, timeout) => {
      calls.push([file, ...args, timeout])
      if (file === '/bin/ps') return [
        ' 12 00:03 /bin/python3.14 -u scripts/转换.py --token SECRET',
        ' 13 1-04:05:06 node --enable-source-maps /var/work/demo/serve.mjs --password SECRET',
        ' 14 00:12 /Applications/Godot.app/Contents/MacOS/Godot --path /var/work/demo --editor',
      ].join('\n')
      // A missing PID may make lsof exit nonzero with useful output for the others.
      throw Object.assign(new Error('process gone'), { code: 1, stdout: cwd(12, '/private/var/work/demo') })
    }
    const processes: TopProcesses = {
      cpu: [cpu('Python'), cpu('node', 13), cpu('WindowServer', 25)],
      mem: [{ ...cpu('Python'), value: 42 }, cpu('Godot', 14), { ...cpu('node', 99), detail: 'cc-sync' }],
      errors: [],
    }
    const result = await readProcessDetails(processes, [project], { command, platform: 'darwin' })
    expect(calls).toEqual([
      ['/bin/ps', '-ww', '-p', '12,13,14', '-o', 'pid=,etime=,args=', 750],
      ['/usr/sbin/lsof', '-nP', '-a', '-p', '12,13,14', '-d', 'cwd', '-Fn0', 750],
    ])
    expect(result.cpu?.map(row => row.detail)).toEqual(['示例 · 转换.py', '示例 · serve.mjs', undefined])
    expect(result.mem?.map(row => row.detail)).toEqual(['示例 · 转换.py', '示例 · 编辑器', 'cc-sync'])
    expect(result.mem![0].value).toBe(42)
    expect(JSON.stringify(result)).not.toMatch(/SECRET|token|password|\/var|scripts\/|--/)
    expect(processes.cpu![0].detail).toBeUndefined()
  })

  test('recognizes only public tools and modes outside visible projects, never flag values, code or user arguments', async () => {
    for (const [name, line, detail] of [
      ['python3', 'python -m http.server 8080 --directory /private', 'http.server'],
      ['Python', 'python -c "print(SECRET.py)"', '内联代码'],
      ['node', '/usr/bin/node /hidden/node_modules/vite/bin/vite.js --host', 'vite'],
      ['node', 'node -e SECRET.js', '内联代码'],
      ['Godot', 'godot --headless --export-release SECRET /private/game', '导出'],
      ['Godot', 'godot --headless -- --editor', '无窗口运行'],
      ['godot4', 'godot4 -p', '项目管理器'],
    ]) {
      expect(await macRow(name, line, [])).toEqual({ ...cpu(name), detail })
    }
    for (const line of ['python -m SECRET', 'python --key SECRET.py', 'python /private/SECRET.py']) {
      expect(await macRow('Python', line, [])).toEqual({ ...cpu('Python'), uptimeMs: 83_000 })
    }
    expect((await macRow('node', 'node --require SECRET.js main.js')).detail).toBe('示例')
    expect((await macRow('bun', 'bun run main.ts --auth SECRET')).detail).toBe('示例 · main.ts')
  })

  test('workspace boundaries include nested hidden roots, similar names, traversal and ambiguous aliases', async () => {
    const hidden = { name: null, dir: project.dir + '/restricted' }
    for (const path of ['restricted/private.py', '../demo-web/private.py', '/var/work/demo2/private.py', '/private.py']) {
      const row = await macRow('python', 'python ' + path, [project, hidden])
      expect(row).toEqual({ ...cpu('python'), uptimeMs: 83_000 })
    }
    const alias = { name: '另一个项目', dir: project.dir }
    expect((await macRow('node', 'node private.js', [project, alias])).detail).toBeUndefined()
    expect((await macRow('Godot', 'godot /var/work/demo/project.godot -e')).detail).toBe('示例 · 编辑器')
    expect((await macRow('godot', 'godot --path ../demo-web --headless')).detail).toBe('无窗口运行')
    expect((await macRow('python', 'python x`y.py')).detail).toBe('示例')
  })

  test('unrelated processes, failed reads, exited processes and a changed executable preserve the original lists', async () => {
    let calls = 0
    const command = async () => { calls++; throw new Error('denied SECRET') }
    const other = { cpu: null, mem: [cpu('Firefox')], errors: ['CPU MISS'] }
    expect(await readProcessDetails(other, [], { platform: 'darwin', command })).toEqual(other)
    expect(calls).toBe(0)
    const input = { ...other, mem: [cpu('python')] }
    expect(await readProcessDetails(input, [], { platform: 'darwin', command })).toEqual(input)
    expect(calls).toBe(1)
    expect(await macRow('node', 'python SECRET.py')).toEqual(cpu('node'))
    expect(await macRow('node', '')).toEqual(cpu('node'))
  })

  test.skipIf(process.platform === 'win32')('Linux reads NUL-delimited argv and process cwd, with no shell reparsing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lodestar-proc-'))
    try {
      const dir = join(root, '12')
      mkdirSync(dir)
      symlinkSync('/work/my app', join(dir, 'cwd'))
      writeFileSync(join(dir, 'stat'), '12 (MainThread) S ' + Array(18).fill(0).join(' ') + ' 1 0 0')
      writeFileSync(join(dir, 'cmdline'), ['/usr/bin/node', 'lib files/build.cjs', '--token', 'SECRET', ''].join('\0'))
      const processes = { cpu: [cpu('node'), cpu('python', 17)], mem: null, errors: [] }
      const read = (projects: ProcessWorkspace[]) => readProcessDetails(processes, projects, { platform: 'linux', procRoot: root })
      const result = await read([{ dir: '/work/my app', name: 'web' }])
      expect(result.cpu).toEqual([{ ...cpu('node'), detail: 'web · build.cjs' }, cpu('python', 17)])
      expect((await read([])).cpu![0].uptimeMs).toBeGreaterThan(0)
    } finally { rmSync(root, { force: true, recursive: true }) }
  })

  test('Windows queries only the selected PIDs and requires an absolute entry for project attribution', async () => {
    let query = ''
    const command: HostCommand = async (_, args) => {
      query = args.at(-1)!
      return [
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Work Apps\\demo\\app.js" --token SECRET',
        'python.exe hidden.py',
        'Godot_v4.5-stable_win64.exe --editor --path "C:\\Work Apps\\demo"',
      ].map((line, i) => (12 + i) + ' 60000 ' + Buffer.from(line).toString('base64')).join('\r\n')
    }
    const processes = { cpu: [cpu('node.exe'), cpu('python.exe', 13), cpu('Godot_v4.5-stable_win64.exe', 14)], mem: [], errors: [] }
    const result = await readProcessDetails(processes, [{ name: 'web', dir: 'c:\\work apps\\demo' }], { platform: 'win32', command })
    expect(query).toContain('FROM Win32_Process WHERE ProcessId = 12 OR ProcessId = 13 OR ProcessId = 14')
    expect(query).not.toMatch(/\b[A-Z][a-z]+-[A-Z]\w+/)
    expect(result.cpu?.map(row => row.detail)).toEqual(['web · app.js', undefined, 'web · 编辑器'])
    expect(result.cpu![1].uptimeMs).toBe(60_000)
    expect(JSON.stringify(result)).not.toMatch(/Work Apps|SECRET|hidden\.py/)
  })
})
