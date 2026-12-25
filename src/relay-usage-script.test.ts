import { afterAll, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = mkdtempSync(join(tmpdir(), 'lodestar-relay-usage-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function script(name: string, body: string): string {
  const path = join(root, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

/** Runs the real reader in its own process so an unhandled stream error is observable
 * as that process dying instead of as noise in the shared test runner. */
function read(balanceScript: string, apiKey: string | { length: number }, env: Record<string, string | undefined> = process.env): { exitCode: number; stdout: string; stderr: string } {
  const child = Bun.spawnSync([process.execPath, '--eval', `
    import { readRelayUsage } from ${JSON.stringify(fileURLToPath(new URL('./relay-usage-script.ts', import.meta.url)))}
    process.on('uncaughtException', error => { console.error('UNCAUGHT ' + (error?.code ?? error?.message)); process.exit(70) })
    const [balance_script, key] = JSON.parse(process.argv.at(-1))
    const api_key = typeof key === 'string' ? key : 'k'.repeat(key.length)
    const result = await readRelayUsage('site', { balance_script, api_key, base_url: 'https://relay.test' }, 'openai')
    // Let a late pipe error surface before reporting success.
    await new Promise(resolve => setTimeout(resolve, 100))
    process.stdout.write(JSON.stringify(result))
  `, JSON.stringify([balanceScript, apiKey])], { stdout: 'pipe', stderr: 'pipe', env })
  return { exitCode: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() }
}

test.skipIf(process.platform === 'win32')('a balance script receives the account on stdin and its snapshot is returned', () => {
  const path = script('echo.sh', `input=$(cat)
case "$input" in *'"api_key":"secret-key"'*) ;; *) exit 9 ;; esac
echo '{"state":"ok","kind":"balance","windows":[]}'`)
  const result = read(path, 'secret-key')
  expect(result.exitCode, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ state: 'ok', kind: 'balance', windows: [] })
})

test.skipIf(process.platform === 'win32')('a script that exits without reading a large input cannot crash the caller', () => {
  // The input exceeds the pipe buffer, so the write fails once the script has gone.
  const path = script('no-read.sh', `exec 0<&-
echo '{"state":"ok","kind":"balance","windows":[]}'`)
  const result = read(path, { length: 2_000_000 })
  expect(result.stderr).not.toContain('UNCAUGHT')
  expect(result.exitCode, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout).state).toBe('ok')
})

test.skipIf(process.platform === 'win32')('script failures are reported as an unavailable balance, never as success', () => {
  const failing = read(script('fail.sh', 'cat >/dev/null; exit 3'), 'key')
  expect(failing.exitCode, failing.stderr).toBe(0)
  expect(JSON.parse(failing.stdout)).toEqual({ state: 'network', windows: [], reason: '余额脚本退出码 3' })

  const malformed = read(script('malformed.sh', "cat >/dev/null; echo 'not json'"), 'key')
  expect(JSON.parse(malformed.stdout).state).toBe('network')
})

test.skipIf(process.platform === 'win32')('failure reasons end with the last 500 characters of stderr, the API key replaced', () => {
  const key = 'sk-relay-"secret"-123'
  const escaped = JSON.stringify(key).slice(1, -1)
  const failing = read(script('stderr-fail.sh', `input=$(cat)
i=0; while [ $i -lt 40 ]; do echo "noise line $i padding padding padding" >&2; i=$((i+1)); done
echo "input was $input" >&2
echo 'auth rejected for key ${key}' >&2
exit 4`), key)
  const reason: string = JSON.parse(failing.stdout).reason
  const tail = reason.match(/^余额脚本退出码 4（stderr：…(.*)）$/)?.[1]
  expect(tail?.length).toBe(500)
  expect(tail).toEndWith('auth rejected for key [redacted]')
  expect(tail).toContain('"api_key":"[redacted]"')
  expect(reason).not.toContain(key)
  expect(reason).not.toContain(escaped)

  const invalid = read(script('stderr-invalid.sh', `cat >/dev/null
echo 'upstream answered 401 for ${key}' >&2
echo '{"state":"ok"}'`), key)
  expect(JSON.parse(invalid.stdout).reason).toBe('余额脚本返回格式无效（stderr：upstream answered 401 for [redacted]）')
})

test.skipIf(process.platform === 'win32')('the script runs without the daemon secrets and state paths, like an Agent', () => {
  const path = script('env.sh', `cat >/dev/null
[ -z "$FEISHU_APP_SECRET$LODESTAR_CONFIG$LODESTAR_DATA_DIR$LODESTAR_RESTART_CONTINUE_CHAT_ID" ] || exit 7
[ "$LODESTAR_RELAY_USAGE" = 1 ] && [ "$RELAY_TEST_KEEP" = kept ] || exit 8
echo '{"state":"ok","kind":"balance","windows":[]}'`)
  const result = read(path, 'key', { ...process.env, FEISHU_APP_SECRET: 'app-secret', LODESTAR_CONFIG: '/private/config.toml',
    LODESTAR_DATA_DIR: '/private/data', LODESTAR_RESTART_CONTINUE_CHAT_ID: 'oc_private', RELAY_TEST_KEEP: 'kept' })
  expect(result.exitCode, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ state: 'ok', kind: 'balance', windows: [] })
})

test.skipIf(process.platform === 'win32')('stopping the script also stops what it started', async () => {
  // Like a balance request that hangs: the script waits for a foreground child.
  const pidFile = join(root, 'child.pid')
  const path = script('child.sh', `cat >/dev/null
sleep 60 & echo $! > "${pidFile}"
head -c 1100000 /dev/zero | tr '\\0' x
wait`)
  const result = read(path, 'key')
  expect(JSON.parse(result.stdout).reason).toBe('余额脚本输出超过 1MB')
  const pid = Number(readFileSync(pidFile, 'utf8'))
  const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
  for (let attempt = 0; attempt < 50 && alive(); attempt++) await Bun.sleep(20)
  expect(alive()).toBe(false)
})

test.skipIf(process.platform === 'win32')('output past 1MB stops the script and reads as unavailable without buffering the rest', () => {
  const marker = join(root, 'flood-finished')
  // Ignores SIGTERM and writes 20MB; only closing our end of the pipe stops it.
  const path = script('flood.sh', `cat >/dev/null
trap '' TERM
i=0
while [ $i -lt 20000 ]; do printf '%01000d\\n' 0 || exit 3; i=$((i+1)); done
echo done > '${marker}'`)
  const started = Date.now()
  const result = read(path, 'key')
  expect(result.exitCode, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ state: 'network', windows: [], reason: '余额脚本输出超过 1MB' })
  expect(Date.now() - started).toBeLessThan(10_000)
  expect(existsSync(marker)).toBe(false)
})

test.skipIf(process.platform === 'win32')('windows become typed: reset times are Dates and unusable values are MISS', async () => {
  const { readRelayUsage } = await import('./relay-usage-script')
  const windows = [
    { kind: 'fiveHour', label: '5h', percent: 34, resetsAt: '2030-01-02T03:04:05.000Z' },
    { kind: 'weekly', label: '周', percent: 7, resetsAt: Date.UTC(2030, 0, 9) },
    { kind: 'daily', label: '日额度', percent: 'x', resetsAt: 'tomorrow' },
    // Epoch seconds are not a reset time in 1970.
    { kind: 'monthly', label: '月', percent: -1, resetsAt: 1_893_456_000, used: 3, total: 'many' },
  ]
  const typed = script('windows.sh', `cat >/dev/null
echo '${JSON.stringify({ state: 'ok', windows, retryAfterMs: 1_796_000_000_000 })}'`)
  const snapshot = await readRelayUsage('site', { balance_script: typed, api_key: 'key' }, 'openai')
  expect(snapshot.state).toBe('ok')
  expect(snapshot.windows.map(window => window.resetsAt instanceof Date ? window.resetsAt.toISOString() : window.resetsAt))
    .toEqual(['2030-01-02T03:04:05.000Z', '2030-01-09T00:00:00.000Z', null, null])
  expect(snapshot.windows.map(window => window.percent)).toEqual([34, 7, null, null])
  expect(snapshot.windows[3]).toEqual({ kind: 'monthly', label: '月', percent: null, resetsAt: null, used: 3 })
  // A delay past the 32-bit timer range is capped at one day.
  expect(snapshot.retryAfterMs).toBe(86_400_000)

  for (const [index, output] of [
    { state: 'ok', windows: [null] },
    { state: 'ok', windows: ['5h'] },
    { state: 'ok', kind: 'balance', windows: [], balance: { remaining: '12.34', currency: 'USD' } },
    { state: 'ok', windows: [], quota: { remaining: 1, limit: '10', currency: 'USD' } },
  ].entries()) {
    const invalid = script(`invalid-${index}.sh`, `cat >/dev/null
echo '${JSON.stringify(output)}'`)
    expect(await readRelayUsage('site', { balance_script: invalid, api_key: 'key' }, 'openai'))
      .toEqual({ state: 'network', windows: [], reason: '余额脚本返回格式无效' })
  }
})
