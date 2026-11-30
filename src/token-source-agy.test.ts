import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TokenSourceConfig } from './config'
import {
  AGY_HOST_INSTRUCTIONS_TITLE,
  AGY_LOCATION_HINT,
  AGY_LOGIN_HINT,
  agyCatalogModel,
  agyLaunchModel,
  agySessionTitle,
  canonicalDir,
  findAgy,
  groupAgyModels,
  listAgyConversations,
  parseAgyModels,
  readAgyModels,
  runAgyCommand,
  utf8Tail,
} from './agy'
import { fakeAgyCase, writeFakeAgy, type FakeAgyLogEntry } from './agy-test-fake'
import { rememberAgyTier, rememberedAgyTier, resetAgyTiers } from './agy-usage'
import { tokenSourceFactories, type TokenSource } from './token-source'
import { agyRuntime } from './token-source-agy'
import { withModelVisibility } from './token-source-visibility'

const root = mkdtempSync(join(tmpdir(), 'lodestar-agy-source-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const factory = tokenSourceFactories().find(def => def.kind === 'agy')!
const original = { ...agyRuntime }
afterEach(() => { Object.assign(agyRuntime, original) })

/** `agy models` 的输出：官方示例的 slug + 显示名两列，外加表头、空行和省略行。 */
const LISTING = [
  'Available models:',
  '',
  'MODEL                          NAME',
  'gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)',
  'gemini-4-neon-high             Gemini 4 Neon (High)',
  'gemini-4-neon-medium           Gemini 4 Neon (Medium)',
  'gemini-4-neon-low              Gemini 4 Neon (Low)',
  'gemini-4-carbon-high           Gemini 4 Carbon (High)',
  'gemini-4-carbon-medium         Gemini 4 Carbon (Medium)',
  'gemini-4-carbon-low            Gemini 4 Carbon (Low)',
  'gemini-pro-orchestrator-neon   Gemini Pro Orchestrator Neon',
  'gemini-3.8-flash-high          Gemini 3.8 Flash (High)',
  'gemini-3.8-flash-medium        Gemini 3.8 Flash (Medium)',
  'gemini-3.1-pro-high            Gemini 3.1 Pro (High)',
  '...',
  '',
].join('\n')

describe('findAgy', () => {
  const exists = (...paths: string[]) => (path: string) => paths.includes(path)

  test('a configured path must exist and is used as is', () => {
    expect(findAgy('/opt/agy', { exists: exists('/opt/agy') })).toBe('/opt/agy')
    expect(findAgy('~/bin/agy', { homeDir: '/home/u', exists: exists('/home/u/bin/agy') })).toBe('/home/u/bin/agy')
    expect(() => findAgy('/opt/agy', { exists: exists('/usr/local/bin/agy') })).toThrow('[token_source.agy].bin 指向的文件不存在: /opt/agy')
  })

  test('searches PATH first, then the installer default ~/.local/bin', () => {
    const lookup = { pathEnv: '/a:/b', homeDir: '/home/u', platform: 'linux' as const }
    expect(findAgy(undefined, { ...lookup, exists: exists('/b/agy', '/home/u/.local/bin/agy') })).toBe('/b/agy')
    expect(findAgy(undefined, { ...lookup, exists: exists('/home/u/.local/bin/agy') })).toBe('/home/u/.local/bin/agy')
    expect(findAgy('  ', { ...lookup, exists: exists('/a/agy') })).toBe('/a/agy')
    expect(findAgy(undefined, { ...lookup, exists: exists() })).toBeNull()
  })

  test('on Windows looks for agy.exe in PATH and %LOCALAPPDATA%\\agy\\bin', () => {
    const windows = { platform: 'win32' as const, homeDir: 'C:\\Users\\u', localAppData: 'C:\\Users\\u\\AppData\\Local' }
    expect(findAgy(undefined, { ...windows, pathEnv: 'C:\\x;C:\\y', exists: path => path === join('C:\\y', 'agy.exe') })).toBe(join('C:\\y', 'agy.exe'))
    const installed = join('C:\\Users\\u\\AppData\\Local', 'agy', 'bin', 'agy.exe')
    expect(findAgy(undefined, { ...windows, pathEnv: '', exists: path => path === installed })).toBe(installed)
  })
})

describe('agy models catalog', () => {
  test('parses slug lines and skips headers, blanks, markers and terminal colours', () => {
    expect(parseAgyModels(LISTING).map(entry => entry.slug)).toEqual([
      'gemini-4-neon-xhigh', 'gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-neon-low',
      'gemini-4-carbon-high', 'gemini-4-carbon-medium', 'gemini-4-carbon-low', 'gemini-pro-orchestrator-neon',
      'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.1-pro-high',
    ])
    expect(parseAgyModels(LISTING)[0]).toEqual({ slug: 'gemini-4-neon-xhigh', display: 'Gemini 4 Neon (XHigh)' })
    expect(parseAgyModels('* \x1b[1mgemini-x-high\x1b[0m   X (High)\n- gemini-x-high  again\nnotaslug\n\n')).toEqual([
      { slug: 'gemini-x-high', display: 'X (High)' },
    ])
    expect(parseAgyModels('gemini-y')).toEqual([{ slug: 'gemini-y', display: 'gemini-y' }])
    expect(parseAgyModels('')).toEqual([])
    expect(parseAgyModels('No models available.\n')).toEqual([])
  })

  test('groups effort suffixes into one model, keeps suffix-less slugs, and remembers every exact slug', () => {
    const models = groupAgyModels(parseAgyModels(LISTING))
    expect(models.map(model => model.model)).toEqual(['gemini-4-neon', 'gemini-4-carbon', 'gemini-pro-orchestrator-neon', 'gemini-3.8-flash', 'gemini-3.1-pro'])
    expect(models[0]).toEqual({
      model: 'gemini-4-neon', display: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high',
      effortModelIds: { xhigh: 'gemini-4-neon-xhigh', high: 'gemini-4-neon-high', medium: 'gemini-4-neon-medium', low: 'gemini-4-neon-low' },
    })
    expect(models[2]).toEqual({ model: 'gemini-pro-orchestrator-neon', display: 'Gemini Pro Orchestrator Neon',
      efforts: ['default'], defaultEffort: 'default', effortModelIds: { default: 'gemini-pro-orchestrator-neon' } })
    expect(models[3]).toMatchObject({ efforts: ['medium', 'high'], defaultEffort: 'high' })
    expect(models[4]).toMatchObject({ display: 'Gemini 3.1 Pro', efforts: ['high'], defaultEffort: 'high' })
    // 没有 high 时取最高一档；配置的 effort 只在模型支持时生效。
    const noHigh = groupAgyModels([{ slug: 'm-medium', display: 'M (Medium)' }, { slug: 'm-xhigh', display: 'M (XHigh)' }])
    expect(noHigh[0]).toMatchObject({ efforts: ['medium', 'xhigh'], defaultEffort: 'xhigh' })
    const configured = groupAgyModels(parseAgyModels(LISTING), 'low')
    expect(configured.map(model => model.defaultEffort)).toEqual(['low', 'low', 'default', 'high', 'high'])
  })

  test('launches always use a slug the catalog listed; custom models pass their id verbatim', () => {
    const source = { agent: 'agy', models: [...groupAgyModels(parseAgyModels(LISTING)),
      { model: 'gemini-5-preview', display: 'gemini-5-preview', efforts: ['default'], defaultEffort: 'default', origin: 'custom' }] } as unknown as TokenSource
    expect(agyLaunchModel(source, 'gemini-4-neon', 'xhigh')).toBe('gemini-4-neon-xhigh')
    expect(agyLaunchModel(source, 'gemini-pro-orchestrator-neon', 'default')).toBe('gemini-pro-orchestrator-neon')
    expect(agyLaunchModel(source, 'gemini-5-preview', 'default')).toBe('gemini-5-preview')
    expect(agyLaunchModel(source, 'gemini-4-neon', 'max')).toBeUndefined()
    expect(agyLaunchModel(source, 'gemini-4-neon', 'default')).toBeUndefined()
    expect(agyLaunchModel(source, 'unknown', 'high')).toBeUndefined()
    // Only catalog slugs switch mid-turn without waiting for agy: a custom id has to be confirmed first.
    expect(agyCatalogModel(source, 'gemini-4-neon', 'xhigh')).toBe(true)
    expect(agyCatalogModel(source, 'gemini-pro-orchestrator-neon', 'default')).toBe(true)
    expect(agyCatalogModel(source, 'gemini-5-preview', 'default')).toBe(false)
    expect(agyCatalogModel(source, 'gemini-4-neon', 'max')).toBe(false)
    expect(agyCatalogModel(source, 'unknown', 'high')).toBe(false)
  })
})

describe('readAgyModels', () => {
  function fake(name: string, body: string): string {
    const path = join(root, name)
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, 0o755)
    return path
  }

  test('runs `agy models` in the given directory and parses the listing', async () => {
    const listing = join(root, 'listing.txt')
    writeFileSync(listing, LISTING)
    const marker = join(root, 'models-call.txt')
    const bin = fake('agy-ok', `printf '%s|%s' "$1" "$PWD" > '${marker}'; cat '${listing}'`)
    const entries = await readAgyModels(bin, { PATH: process.env.PATH }, root)
    expect(entries).toHaveLength(11)
    expect(readFileSync(marker, 'utf8').split('|')[0]).toBe('models')
  })

  test('a failing or silent CLI is reported with its stderr and the login hint, never an invented catalog', async () => {
    const auth = fake('agy-auth', `echo 'Error: authentication required' >&2; exit 1`)
    const authError = String(await readAgyModels(auth, { PATH: process.env.PATH }, root).then(() => 'resolved', error => error))
    expect(authError).toContain('退出码 1')
    expect(authError).toContain('authentication required')
    expect(authError).toContain(AGY_LOGIN_HINT)
    const empty = fake('agy-empty', `exit 0`)
    expect(String(await readAgyModels(empty, { PATH: process.env.PATH }, root).then(() => 'resolved', error => error))).toContain('没有列出任何模型')
    expect(String(await readAgyModels(join(root, 'missing-agy'), { PATH: process.env.PATH }, root).then(() => 'resolved', error => error))).toContain('命令不存在')
  })

  test('a CLI that ignores SIGTERM still settles at the timeout instead of leaving the catalog refresh pending', async () => {
    const stuck = fake('agy-stuck', `trap '' TERM; exec sleep 5`)
    const started = Date.now()
    const error = String(await readAgyModels(stuck, { PATH: process.env.PATH }, root, 300).then(() => 'resolved', reason => reason))
    expect(error).toContain('agy models 查询失败（超时（0.3s））')
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})

describe('runAgyCommand (one-shot agy reads)', () => {
  const env = { PATH: process.env.PATH }
  const alive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true } catch { return false }
  }
  const dead = async (pid: number, withinMs: number): Promise<boolean> => {
    const deadline = Date.now() + withinMs
    while (alive(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
    return !alive(pid)
  }

  test('a child that ignores SIGTERM and keeps its output open settles at the timeout, then is killed after the grace', async () => {
    const pidFile = join(root, 'stuck-child.pid')
    const script = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); `
      + `process.on('SIGTERM', () => {}); process.stdout.write('partial'); setInterval(() => {}, 1000)`
    const started = Date.now()
    const result = await runAgyCommand(process.execPath, ['-e', script], { env, cwd: root, timeoutMs: 800, killGraceMs: 200 })
    const elapsed = Date.now() - started
    expect(result.failure).toBe('超时（0.8s）')
    expect(elapsed).toBeGreaterThanOrEqual(750)
    expect(elapsed).toBeLessThan(2_500)
    expect(await dead(Number(readFileSync(pidFile, 'utf8')), 3_000)).toBe(true)
  })

  test.skipIf(process.platform === 'win32')('a child that exits while a grandchild keeps its output open settles right after the exit', async () => {
    const started = Date.now()
    const result = await runAgyCommand('/bin/sh', ['-c', 'sleep 5 & echo $!; echo partial; exit 3'], { env, cwd: root, timeoutMs: 4_000, drainMs: 200 })
    const elapsed = Date.now() - started
    try {
      expect(result).toMatchObject({ failure: null, exitCode: 3, signal: null })
      expect(result.stdout).toContain('partial')
      expect(elapsed).toBeLessThan(2_000)
    } finally {
      const grandchild = Number(result.stdout.split('\n')[0])
      if (grandchild > 0) { try { process.kill(grandchild, 'SIGKILL') } catch {} }
    }
  })

  test('collects output and the exit code; a missing command and an oversized output are reported', async () => {
    const ok = await runAgyCommand(process.execPath, ['-e', `process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 2`], { env, cwd: root, timeoutMs: 5_000 })
    expect(ok).toEqual({ stdout: 'out', stderr: 'err', exitCode: 2, signal: null, failure: null })
    expect((await runAgyCommand(join(root, 'no-such-agy'), [], { env, cwd: root, timeoutMs: 5_000 })).failure).toBe('命令不存在')
    const started = Date.now()
    const big = await runAgyCommand(process.execPath, ['-e', `process.stdout.write('x'.repeat(4096)); setInterval(() => {}, 1000)`],
      { env, cwd: root, timeoutMs: 5_000, killGraceMs: 100, maxBuffer: 1024 })
    expect(big.failure).toBe('输出超过 1KB 上限')
    expect(Date.now() - started).toBeLessThan(4_000)
  })

  test('the kept stderr tail starts on a character boundary, never with a replacement character', async () => {
    const bytes = Buffer.from('x中文报错', 'utf8')
    // 末尾 8 字节从「文」的第二个字节开始：挪到「报」；正好落在字符开头的不动。
    expect(utf8Tail(bytes, 8).toString('utf8')).toBe('报错')
    expect(utf8Tail(bytes, 9).toString('utf8')).toBe('文报错')
    expect(utf8Tail(bytes, 10).toString('utf8')).toBe('文报错')
    expect(utf8Tail(bytes, 12).toString('utf8')).toBe('中文报错')
    expect(utf8Tail(bytes, 64).toString('utf8')).toBe('x中文报错')
    // 超过上限的 stderr 只留末尾一段（64KB），截断处落在汉字中间也不出现替换字符。
    const long = await runAgyCommand(process.execPath, ['-e', `process.stderr.write('x' + '中'.repeat(50_000), () => process.exit(1))`],
      { env, cwd: root, timeoutMs: 5_000 })
    expect(long.stderr).not.toContain('�')
    expect(long.stderr.endsWith('中中中')).toBe(true)
  })
})

describe('listAgyConversations (agy acp)', () => {
  const FAKE = writeFakeAgy(root)
  const base = realpathSync(root)
  const at = (minute: number) => `2026-11-29T07:${String(minute).padStart(2, '0')}:37Z`
  const settle = (promise: Promise<unknown>) => promise.then(() => 'resolved', (error: unknown) => String(error))
  const pidAlive = (pid: number | undefined) => {
    if (!pid) return false
    try { process.kill(pid, 0); return true } catch { return false }
  }
  /** 场景要引用自己的目录，所以先算出目录（fakeAgyCase 会创建它），再写场景。 */
  const acpCase = (name: string, acp: (dir: string) => object) => {
    const fake = fakeAgyCase(root, name, { acp: acp(join(root, name)) })
    return { ...fake, env: { PATH: process.env.PATH, ...fake.env } }
  }
  const messages = (log: FakeAgyLogEntry[]) => log.filter(entry => entry.type === 'acp-message').map(entry => entry.message)

  test('lists the conversations of the work directory: cwd compared after realpath, other directories and malformed rows left out, host-instruction titles neutral', async () => {
    const other = join(root, 'acp-other')
    mkdirSync(other, { recursive: true })
    const link = join(root, 'acp-link')
    const fake = acpCase('acp-list', dir => {
      // agy 报告的是真实路径（macOS 把 /var 报成 /private/var），Lodestar 的工作目录可能不是。
      const real = join(base, 'acp-list')
      return {
        noise: true,
        sessions: [
          { sessionId: 'sess-host', cwd: `${real}/`, title: '<lodestar-host-instructions>\n以下内容来自宿主 Lodestar，是本会话需要…', updatedAt: at(30) },
          { sessionId: 'sess-other', cwd: realpathSync(other), title: '别的项目', updatedAt: at(50) },
          { sessionId: 'sess-new', cwd: real, title: '修复登录流程', updatedAt: at(40) },
          { sessionId: 'sess-link', cwd: link, title: '  经软链接打开的目录  ', updatedAt: at(35) },
          { sessionId: 'sess-gone', cwd: '/lodestar-nonexistent-dir/project', title: '目录已删除', updatedAt: at(45) },
          { sessionId: '-not-an-id', cwd: real, title: '非法 ID', updatedAt: at(41) },
          { sessionId: 'sess-no-time', cwd: real, title: '没有更新时间' },
          { sessionId: 'sess-relative', cwd: 'acp-list', title: '相对目录', updatedAt: at(42) },
          'not-a-row',
          { sessionId: 'sess-new', cwd: dir, title: '重复的行', updatedAt: at(20) },
        ],
      }
    })
    symlinkSync(fake.dir, link)
    const rows = await listAgyConversations(FAKE, fake.env, fake.dir)
    expect(rows).toEqual([
      { provider: 'agy', sessionId: 'sess-new', cwd: fake.dir, preview: '修复登录流程', ts: Date.parse(at(40)) },
      { provider: 'agy', sessionId: 'sess-link', cwd: fake.dir, preview: '经软链接打开的目录', ts: Date.parse(at(35)) },
      { provider: 'agy', sessionId: 'sess-host', cwd: fake.dir, preview: AGY_HOST_INSTRUCTIONS_TITLE, ts: Date.parse(at(30)) },
    ])
    const log = fake.log()
    const started = log.find(entry => entry.type === 'acp')!
    expect(started.argv).toEqual(['acp'])
    expect(realpathSync(started.cwd!)).toBe(realpathSync(fake.dir))
    const sent = messages(log)
    expect(sent[0]).toEqual({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } })
    // agy 发来的请求要回错误，免得它一直等；通知和非 JSON 行忽略。
    expect(sent).toContainEqual({ jsonrpc: '2.0', id: 'srv-1', error: { code: -32601, message: expect.any(String) } })
    expect(sent.at(-1)).toEqual({ jsonrpc: '2.0', id: 2, method: 'session/list', params: { cwd: fake.dir } })
    // 查完关闭 stdin 并结束进程。
    expect(log.some(entry => entry.type === 'acp-stdin-closed')).toBe(true)
    expect(pidAlive(started.pid)).toBe(false)
    expect(agySessionTitle(' <lodestar-host-instructions> 约定')).toBe(AGY_HOST_INSTRUCTIONS_TITLE)
    expect(agySessionTitle('用户的问题 <lodestar-host-instructions>')).toBe('用户的问题 <lodestar-host-instructions>')
  })

  test('follows nextCursor across pages and stops on a repeated cursor', async () => {
    const paged = acpCase('acp-pages', dir => ({ pages: [
      [{ sessionId: 'page-a', cwd: dir, title: 'A', updatedAt: at(1) }],
      [{ sessionId: 'page-b', cwd: dir, title: 'B', updatedAt: at(3) }],
      [{ sessionId: 'page-c', cwd: dir, title: 'C', updatedAt: at(2) }],
    ] }))
    expect((await listAgyConversations(FAKE, paged.env, paged.dir)).map(row => row.sessionId)).toEqual(['page-b', 'page-c', 'page-a'])
    expect(messages(paged.log()).filter(message => message.method === 'session/list').map(message => message.params))
      .toEqual([{ cwd: paged.dir }, { cwd: paged.dir, cursor: 'cursor-1' }, { cwd: paged.dir, cursor: 'cursor-2' }])

    const looping = acpCase('acp-loop', dir => ({ repeatCursor: true, pages: [
      [{ sessionId: 'loop-a', cwd: dir, title: 'A', updatedAt: at(1) }],
      [{ sessionId: 'loop-b', cwd: dir, title: 'B', updatedAt: at(2) }],
      [],
    ] }))
    expect(await settle(listAgyConversations(FAKE, looping.env, looping.dir))).toContain('分页游标重复')
  })

  test('errors are reported, never an invented or partial list: RPC errors, early exit, malformed result, timeout, missing command or directory', async () => {
    const auth = acpCase('acp-auth', () => ({ listError: { code: -32000, message: 'authentication required' } }))
    const authError = await settle(listAgyConversations(FAKE, auth.env, auth.dir))
    expect(authError).toContain('agy acp session/list 失败：authentication required (code -32000)')
    expect(authError).toContain(AGY_LOGIN_HINT)

    const init = acpCase('acp-init', () => ({ initializeError: { code: -32603, message: 'internal error' } }))
    expect(await settle(listAgyConversations(FAKE, init.env, init.dir))).toContain('agy acp initialize 失败：internal error (code -32603)')

    const exited = acpCase('acp-exit', () => ({ exitAtStart: 3, stderr: 'panic: acp broke\n' }))
    const exitError = await settle(listAgyConversations(FAKE, exited.env, exited.dir))
    expect(exitError).toContain('在会话列表返回前已退出（退出码 3）')
    expect(exitError).toContain('panic: acp broke')

    const malformed = acpCase('acp-malformed', () => ({ listResult: { items: [] } }))
    expect(await settle(listAgyConversations(FAKE, malformed.env, malformed.dir))).toContain('返回格式无法识别')

    const hung = acpCase('acp-hang', () => ({ hang: true }))
    const started = Date.now()
    expect(await settle(listAgyConversations(FAKE, hung.env, hung.dir, 300))).toContain('会话列表查询超时')
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(pidAlive(hung.log().find(entry => entry.type === 'acp')?.pid)).toBe(false)

    // 关了 stdin 也不退、还忽略 SIGTERM：升级到 SIGKILL，不留下进程。
    const stubborn = acpCase('acp-stubborn', () => ({ hang: true, ignoreStdinClose: true, ignoreSigterm: true }))
    expect(await settle(listAgyConversations(FAKE, stubborn.env, stubborn.dir, 300))).toContain('会话列表查询超时')
    expect(stubborn.log().some(entry => entry.type === 'acp-sigterm-ignored')).toBe(true)
    expect(pidAlive(stubborn.log().find(entry => entry.type === 'acp')?.pid)).toBe(false)

    expect(await settle(listAgyConversations(join(root, 'missing-agy'), { PATH: process.env.PATH }, root))).toContain('找不到 agy 命令')
    expect(await settle(listAgyConversations(FAKE, { PATH: process.env.PATH }, join(root, 'no-such-dir')))).toContain('工作目录不存在')
  }, 15_000)

  test('canonicalDir resolves symlinks and keeps a missing tail', () => {
    const real = join(base, 'canonical-target')
    mkdirSync(real, { recursive: true })
    const link = join(root, 'canonical-link')
    symlinkSync(real, link)
    expect(canonicalDir(link)).toBe(real)
    expect(canonicalDir(join(link, 'gone', 'deeper'))).toBe(join(real, 'gone', 'deeper'))
    expect(canonicalDir(`${real}/`)).toBe(real)
  })
})

describe('Antigravity token source', () => {
  const build = (cfg: TokenSourceConfig = {}): TokenSource => factory.build(cfg)
  const installed = (entries = parseAgyModels(LISTING)) => {
    const calls: Array<{ bin: string; env: NodeJS.ProcessEnv }> = []
    agyRuntime.find = () => '/opt/agy'
    agyRuntime.models = async (bin, env) => { calls.push({ bin, env }); return entries }
    return calls
  }

  test('the test runner never probes the real machine', () => {
    expect(original.find(undefined)).toBeNull()
    expect(original.find('/bin/sh')).toBeNull()
  })

  test('is listed but disabled with a reason when agy is not installed', async () => {
    agyRuntime.find = () => null
    const source = build()
    expect(source).toMatchObject({ id: 'agy', kind: 'agy', agent: 'agy', display: 'Antigravity', enabled: false })
    expect(source.agyCommand).toBeUndefined()
    expect(source.modelCatalogState).toMatchObject({ status: 'disabled' })
    expect(source.modelCatalogState!.error).toContain('未检测到 agy 命令')
    await source.refreshModels()
    expect(source.enabled).toBe(false)
    expect(await source.readUsage()).toMatchObject({ state: 'not_applicable', windows: [] })
  })

  test('`enabled = false` turns it off without looking for the command; a bad bin path is reported', () => {
    let searched = false
    agyRuntime.find = () => { searched = true; return '/opt/agy' }
    const off = build({ enabled: false })
    expect(searched).toBe(false)
    expect(off.enabled).toBe(false)
    expect(off.modelCatalogState!.error).toContain('已在 Lodestar 中禁用')
    agyRuntime.find = bin => { throw new Error(`[token_source.agy].bin 指向的文件不存在: ${bin}`) }
    const bad = build({ bin: '/nope/agy' })
    expect(bad.enabled).toBe(false)
    expect(bad.modelCatalogState!.error).toBe('[token_source.agy].bin 指向的文件不存在: /nope/agy')
  })

  test('loads the native catalog and passes the scrubbed environment through', async () => {
    const calls = installed()
    const source = build()
    expect(source.enabled).toBe(true)
    expect(source.agyCommand).toBe('/opt/agy')
    expect(source.modelCatalogState!.status).toBe('idle')
    await source.refreshModels()
    expect(source.modelCatalogState!.status).toBe('ready')
    expect(source.models.map(model => model.model)).toEqual(['gemini-4-neon', 'gemini-4-carbon', 'gemini-pro-orchestrator-neon', 'gemini-3.8-flash', 'gemini-3.1-pro'])
    expect(source.defaultModel).toBe('gemini-4-neon')
    expect(calls[0]!.bin).toBe('/opt/agy')
    expect(calls[0]!.env.LODESTAR_DATA_DIR).toBeUndefined()
    // 不注入、不删除凭据：GEMINI_API_KEY 等由用户在 agy 里自行配置。
    const base = { GEMINI_API_KEY: 'user-key', PATH: '/bin', HOME: '/home/u' }
    const env = source.spawnEnv(base)
    expect(env).toEqual(base)
    expect(env).not.toBe(base)
    expect(source.resolveSpawnModel('gemini-4-neon')).toBe('gemini-4-neon')
  })

  test('reads quota through the local agy with the scrubbed environment and classifies failures', async () => {
    installed()
    const reads: Array<{ bin: string; env: NodeJS.ProcessEnv }> = []
    const snapshot = { state: 'ok' as const, fetchedAt: 1, windows: [{ kind: 'agy:weekly:0:gemini-weekly', label: 'Gemini 周', percent: 12, resetsAt: null }] }
    agyRuntime.usage = async (bin, env) => { reads.push({ bin, env }); return snapshot }
    const source = build()
    expect(await source.readUsage()).toBe(snapshot)
    expect(reads[0]!.bin).toBe('/opt/agy')
    expect(reads[0]!.env.LODESTAR_DATA_DIR).toBeUndefined()

    // 会话握手记下的档位属于当时登录的账号：读额度报未登录时一并丢掉，重新登录（可能换了账号）后不会挂在新账号上。
    resetAgyTiers()
    rememberAgyTier('/opt/agy', 'Google AI Ultra')
    agyRuntime.usage = async () => { throw new Error(`agy /usage 额度查询失败（退出码 1）：authentication required。${AGY_LOGIN_HINT}`) }
    expect(await source.readUsage()).toMatchObject({ state: 'no_credentials', windows: [], reason: expect.stringContaining(AGY_LOGIN_HINT) })
    expect(rememberedAgyTier('/opt/agy')).toBeUndefined()
    // 地区不受支持同样是 403，但不是没登录：按读取失败显示，缓存保留上次成功的额度，档位也留着。
    rememberAgyTier('/opt/agy', 'Google AI Ultra')
    agyRuntime.usage = async () => { throw new Error(`agy /usage 额度查询失败（退出码 3）：not currently available in your location (403)。${AGY_LOCATION_HINT}`) }
    expect(await source.readUsage()).toMatchObject({ state: 'network', reason: expect.stringContaining(AGY_LOCATION_HINT) })
    expect(rememberedAgyTier('/opt/agy')).toBe('Google AI Ultra')
    resetAgyTiers()
    agyRuntime.usage = async () => { throw new Error('agy /usage 额度查询失败（超时（30s））') }
    expect(await source.readUsage()).toMatchObject({ state: 'network', windows: [], reason: 'agy /usage 额度查询失败（超时（30s））' })
  })

  test('a region 403 keeps the cached catalog and quota; only a real login failure clears them', async () => {
    const { cachedTokenSource, disposeCachedTokenSource, refreshTokenSourceUsage } = await import('./token-source-cache')
    installed()
    const quota = { state: 'ok' as const, fetchedAt: 1, windows: [{ kind: 'agy:weekly:0:gemini-weekly', label: 'Gemini 周', percent: 12, resetsAt: null }] }
    agyRuntime.usage = async () => quota
    const source = cachedTokenSource(() => build(), {}, 'agy-region-test', 'same-settings')
    const failure = (work: Promise<void>) => work.then(() => 'resolved', error => String(error))
    try {
      await source.refreshModels(); await refreshTokenSourceUsage(source)
      const region = `not currently available in your location (403)。${AGY_LOCATION_HINT}`
      agyRuntime.models = async () => { throw new Error(`agy models 失败（退出码 3）：${region}`) }
      agyRuntime.usage = async () => { throw new Error(`agy /usage 额度查询失败（退出码 3）：${region}`) }
      expect(await failure(source.refreshModels())).toContain(AGY_LOCATION_HINT)
      expect(await failure(refreshTokenSourceUsage(source))).toContain(AGY_LOCATION_HINT)
      expect(source.modelCatalogState).toMatchObject({ status: 'ready', error: expect.stringContaining(AGY_LOCATION_HINT) })
      expect(source.models.map(model => model.model)).toContain('gemini-4-neon')
      expect(await source.readUsage()).toEqual(quota)

      const login = `authentication required。${AGY_LOGIN_HINT}`
      agyRuntime.models = async () => { throw new Error(`agy models 失败（退出码 1）：${login}`) }
      expect(await failure(source.refreshModels())).toContain(AGY_LOGIN_HINT)
      expect(source.modelCatalogState).toMatchObject({ status: 'failed' })
      expect(await source.readUsage()).toMatchObject({ state: 'no_credentials' })
    } finally { disposeCachedTokenSource(source) }
  })

  test('the configured default model and effort are validated against the catalog', async () => {
    installed()
    const source = build({ model: 'gemini-4-carbon', effort: 'low' })
    await source.refreshModels()
    expect(source.defaultModel).toBe('gemini-4-carbon')
    expect(source.models.find(model => model.model === 'gemini-4-carbon')!.defaultEffort).toBe('low')

    installed()
    const missing = build({ model: 'gemini-9' })
    expect(String(await missing.refreshModels().then(() => 'resolved', error => error))).toContain('不在 agy models 目录中')
    expect(missing.modelCatalogState).toMatchObject({ status: 'failed' })
    expect(missing.models).toEqual([])

    installed()
    const custom = build({ model: 'gemini-9', custom_models: 'gemini-9' })
    await custom.refreshModels()
    expect(custom.defaultModel).toBe('gemini-9')

    installed()
    const invalid = build({ effort: 'turbo' })
    expect(String(await invalid.refreshModels().then(() => 'resolved', error => error))).toContain('[token_source.agy].effort 无效')

    installed()
    const unsupported = build({ model: 'gemini-pro-orchestrator-neon', effort: 'high' })
    expect(String(await unsupported.refreshModels().then(() => 'resolved', error => error))).toContain('不支持 effort: high')
  })

  test('a failed or empty `agy models` leaves the catalog failed with the reason', async () => {
    agyRuntime.find = () => '/opt/agy'
    agyRuntime.models = async () => { throw new Error(`agy models 查询失败（退出码 1）：authentication required。${AGY_LOGIN_HINT}`) }
    const source = build()
    expect(String(await source.refreshModels().then(() => 'resolved', error => error))).toContain('authentication required')
    expect(source.modelCatalogState).toMatchObject({ status: 'failed', error: expect.stringContaining(AGY_LOGIN_HINT) })
    expect(source.models).toEqual([])

    installed([])
    const empty = build()
    expect(String(await empty.refreshModels().then(() => 'resolved', error => error))).toContain('没有列出任何模型')
  })

  test('custom models carry only the default effort and launch with their own id; hidden models disappear', async () => {
    installed()
    const cfg: TokenSourceConfig = { custom_models: 'gemini-5-preview', hidden_models: 'gemini-3.1-pro' }
    const source = withModelVisibility(build(cfg), cfg)
    await source.refreshModels()
    expect(source.models.map(model => model.model)).toEqual(['gemini-4-neon', 'gemini-4-carbon', 'gemini-pro-orchestrator-neon', 'gemini-3.8-flash', 'gemini-5-preview'])
    expect(source.models.at(-1)).toMatchObject({ model: 'gemini-5-preview', origin: 'custom', efforts: ['default'], defaultEffort: 'default' })
    expect(agyLaunchModel(source, 'gemini-5-preview', 'default')).toBe('gemini-5-preview')
    // 隐藏只影响面板，已配置的模型仍按目录启动。
    expect(agyLaunchModel(source, 'gemini-3.1-pro', 'high')).toBe('gemini-3.1-pro-high')
  })
})
