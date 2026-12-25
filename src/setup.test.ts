import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { sync } from 'cross-spawn'
import ts from 'typescript'
import { FEISHU_APP_NEEDS } from './feishu-app-setup'
import { isCodexChatGPTLoggedIn } from './setup'

const temporary: string[] = []
afterEach(async () => { for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true }) })

test('the Codex login probe passes the binary path as one argument without a shell', () => {
  const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = []
  const run = ((command: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options })
    return { status: 0, stdout: Buffer.from(''), stderr: Buffer.from('Logged in using ChatGPT\n'), pid: 1, output: [], signal: null }
  }) as unknown as typeof sync
  const bin = 'C:\\Program Files\\Lodestar Runtimes\\codex.cmd'
  expect(isCodexChatGPTLoggedIn(bin, run)).toBe(true)
  expect(calls).toHaveLength(1)
  expect(calls[0].command).toBe(bin)
  expect(calls[0].args).toEqual(['login', 'status'])
  expect(calls[0].options.shell).toBeUndefined()
  expect(calls[0].options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
})

test.skipIf(process.platform === 'win32')('a real executable under a path with spaces is probed and its exit status respected', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lodestar setup test '))
  temporary.push(root)
  const dir = join(root, 'runtime dir')
  await mkdir(dir)
  const loggedIn = join(dir, 'codex in')
  const loggedInStdout = join(dir, 'codex in stdout')
  const loggedOut = join(dir, 'codex out')
  const notLoggedIn = join(dir, 'codex none')
  // The installed Codex writes the status line to stderr; older builds wrote it to stdout.
  await writeFile(loggedIn, '#!/bin/sh\necho "Logged in using ChatGPT" >&2\n')
  await writeFile(loggedInStdout, '#!/bin/sh\necho "Logged in using ChatGPT"\n')
  await writeFile(loggedOut, '#!/bin/sh\necho "Logged in using ChatGPT" >&2\nexit 1\n')
  await writeFile(notLoggedIn, '#!/bin/sh\necho "Not logged in" >&2\n')
  for (const file of [loggedIn, loggedInStdout, loggedOut, notLoggedIn]) await chmod(file, 0o755)
  expect(isCodexChatGPTLoggedIn(loggedIn)).toBe(true)
  expect(isCodexChatGPTLoggedIn(loggedInStdout)).toBe(true)
  expect(isCodexChatGPTLoggedIn(notLoggedIn)).toBe(false)
  expect(isCodexChatGPTLoggedIn(loggedOut)).toBe(false)
  expect(isCodexChatGPTLoggedIn(join(dir, 'missing'))).toBe(false)
})

test('the setup guide tells a new app to subscribe every event the daemon registers', () => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const daemon = ts.createSourceFile('daemon.ts', readFileSync(join(root, 'daemon.ts'), 'utf8'), ts.ScriptTarget.Latest, true)
  const registered: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(daemon) === 'dispatcher.register') {
      for (const property of (node.arguments[0] as ts.ObjectLiteralExpression).properties) {
        registered.push((property.name as ts.StringLiteral).text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(daemon)
  // 群解散事件不订阅时，新装的应用收不到解散通知，解散的群会话残留到下次启动核对。
  expect(registered.sort()).toEqual([
    'card.action.trigger', 'im.chat.disbanded_v1', 'im.chat.member.user.deleted_v1', 'im.message.receive_v1',
  ])
  // 扫码配置的应用也要订阅同样的事件和回调。
  expect([...FEISHU_APP_NEEDS.events, ...FEISHU_APP_NEEDS.callbacks].sort()).toEqual(registered)
  const guide = readFileSync(join(root, 'src/setup.ts'), 'utf8')
  for (const event of registered) expect(guide).toContain('${C.bold}' + event + '${C.reset}')
})

test('a step that fails ends the wizard instead of leaving the window waiting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lodestar-setup-'))
  temporary.push(root)
  const script = join(root, 'wizard.ts')
  // 管道当终端用，并一直开着：和真实窗口一样，输入只会由向导自己关闭。
  await writeFile(script, `
Object.defineProperty(process.stdin, 'isTTY', { value: true })
const { runCli } = await import(${JSON.stringify(fileURLToPath(new URL('./cli-main.ts', import.meta.url)))})
process.exitCode = await runCli(['setup'])
`)
  // 第一步要联网更新 Claude Code；不支持的代理让它在发出请求前就失败。
  const unsupported = 'socks5://127.0.0.1:9'
  const wizard = Bun.spawn([process.execPath, script], {
    env: { ...process.env, LODESTAR_CONFIG: join(root, 'config.toml'), LODESTAR_DATA_DIR: join(root, 'data'),
      HTTPS_PROXY: unsupported, https_proxy: unsupported, NO_PROXY: '', no_proxy: '' },
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  })
  try {
    wizard.stdin.write('\n')
    wizard.stdin.flush()
    const ended = await Promise.race([wizard.exited, Bun.sleep(8_000).then(() => 'still waiting')])
    expect(ended).toBe(1)
    expect(await new Response(wizard.stderr).text()).toContain('lodestar setup: network proxy:')
  } finally { wizard.kill() }
}, 15_000)
