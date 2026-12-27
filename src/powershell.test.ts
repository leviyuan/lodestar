import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { IMPORT_UTILITY_MODULE, powershellArgs, powershellFailure } from './powershell'

test('every PowerShell call uses the shared arguments', () => {
  const calling = readdirSync(import.meta.dir, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'powershell.ts')
    .filter(name => /['"`]-(?:NoProfile|NonInteractive|EncodedCommand)['"`]/.test(readFileSync(join(import.meta.dir, name), 'utf8')))
  expect(calling).toEqual([])
})

test('a failed call is explained in one line, never with the script', () => {
  const failed = (extra: object) => powershellFailure(Object.assign(new Error('Command failed: powershell -Command <script>\n'), extra))
  expect(failed({ code: 1, stderr: 'New-Object : Cannot create type.\r\nAt line:4 char:29\r\n' })).toBe('New-Object : Cannot create type.')
  expect(failed({ code: 1, stderr: '\r\n' })).toBe('PowerShell 异常退出')
  // execFile and execFileSync report a timeout differently.
  expect(failed({ code: null, killed: true, signal: 'SIGTERM', stderr: '' })).toBe('超时，10 秒内没有响应')
  expect(powershellFailure(Object.assign(new Error('spawnSync powershell ETIMEDOUT'), { code: 'ETIMEDOUT' }))).toBe('超时，10 秒内没有响应')
  expect(powershellFailure(new Error('spawn powershell.exe ENOENT'))).toBe('spawn powershell.exe ENOENT')
})

test.skipIf(process.platform !== 'win32')('real PowerShell answers in UTF-8 and refuses to search the installed modules', () => {
  const run = (script: string) => execFileSync('powershell.exe', powershellArgs(script), { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  expect(run(`[Console]::Out.Write('守护进程')`)).toBe('守护进程')
  // Only a search finds this one, and a search may outlast every limit we set.
  expect(() => run('Get-Process')).toThrow(/Get-Process/)
  expect(run(`${IMPORT_UTILITY_MODULE}@{ a = 1 } | ConvertTo-Json -Compress`).trim()).toBe('{"a":1}')
}, 60_000)
