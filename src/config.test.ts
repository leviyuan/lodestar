import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

interface FreshConfigResult {
  exitCode: number
  stdout: string
  stderr: string
}

function loadFreshConfig(extraToml = '', feishuExtra: string[] = []): FreshConfigResult {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-config-fresh-'))
  const configFile = join(root, 'config.toml')
  const minimumConfig = [
    '[feishu]',
    'app_id = "cli_test"',
    'app_secret = "secret"',
    ...feishuExtra,
  ].join('\n')
  writeFileSync(configFile, `${minimumConfig}${extraToml ? `\n\n${extraToml.trim()}\n` : '\n'}`)

  try {
    const configModule = pathToFileURL(join(import.meta.dir, 'config.ts')).href
    const script = [
      `import { config } from ${JSON.stringify(configModule)}`,
      'process.stdout.write(JSON.stringify(config))',
    ].join('\n')
    const result = Bun.spawnSync({
      cmd: [process.execPath, '--eval', script],
      env: { ...process.env, LODESTAR_CONFIG: configFile },
    })

    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('Claude subscription switch', () => {
  test.each([true, false])('parses enabled = %s', enabled => {
    const result = loadFreshConfig(`[token_source.claude-sub]\nenabled = ${enabled}`)
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).token_sources['claude-sub'].enabled).toBe(enabled)
  })

  test('rejects an invalid enabled value', () => {
    const result = loadFreshConfig('[token_source.claude-sub]\nenabled = "off"')
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('[token_source.claude-sub].enabled 必须为 true 或 false')
  })
})


describe('[feishu].domain', () => {
  test('omitted domain keeps the feishu default', () => {
    const result = loadFreshConfig()
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).feishu.domain).toBeUndefined()
  })

  test('accepts named regions and normalizes custom https origins', () => {
    expect(JSON.parse(loadFreshConfig('', ['domain = "feishu"']).stdout).feishu.domain).toBe('feishu')
    expect(JSON.parse(loadFreshConfig('', ['domain = "lark"']).stdout).feishu.domain).toBe('lark')
    expect(JSON.parse(loadFreshConfig('', ['domain = "https://open.example.com/"']).stdout).feishu.domain)
      .toBe('https://open.example.com')
  })

  test.each(['""', '"http://open.example.com"', '"https://open.example.com/api"', '"lark2"'])(
    'rejects an invalid domain value: %s', value => {
      const result = loadFreshConfig('', [`domain = ${value}`])
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('[feishu].domain')
    })
})

describe('runtime live_elapsed', () => {
  test('defaults to bucket when omitted', () => {
    const result = loadFreshConfig()
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout).runtime.live_elapsed).toBe('bucket')
  })

  test('accepts bucket and second values case-insensitively', () => {
    const bucket = loadFreshConfig(`
      [runtime]
      live_elapsed = "Bucket"
    `)
    expect(bucket.exitCode).toBe(0)
    expect(JSON.parse(bucket.stdout).runtime.live_elapsed).toBe('bucket')

    const second = loadFreshConfig(`
      [runtime]
      live_elapsed = "SECOND"
    `)
    expect(second.exitCode).toBe(0)
    expect(JSON.parse(second.stdout).runtime.live_elapsed).toBe('second')
  })

  test('rejects unknown live_elapsed values', () => {
    const result = loadFreshConfig(`
      [runtime]
      live_elapsed = "realtime"
    `)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('[runtime].live_elapsed')
    expect(result.stderr).toContain('realtime')
  })
})

describe('runtime agent_auto_update', () => {
  test('existing configurations disable Agent auto-update by default', () => {
    const result = loadFreshConfig()
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).runtime.agent_auto_update).toEqual({ codex: false, claude: false, dsh: false })
  })

  test.each(['codex', 'claude', 'dsh'] as const)('enabling %s leaves the other Agents disabled', agent => {
    const result = loadFreshConfig(`[runtime.agent_auto_update]\n${agent} = true`)
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout).runtime.agent_auto_update).toEqual({ codex: false, claude: false, dsh: false, [agent]: true })
  })

  test('accepts a mix of independent switches', () => {
    const result = loadFreshConfig('[runtime.agent_auto_update]\ncodex = true\nclaude = false\ndsh = true')
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).runtime.agent_auto_update).toEqual({ codex: true, claude: false, dsh: true })
  })

  test('migrates the legacy boolean without changing the configured update choice', () => {
    for (const value of ['true', 'false']) {
      const result = loadFreshConfig(`[runtime]\nagent_auto_update = ${value}`)
      expect(result.exitCode).toBe(0)
      expect(JSON.parse(result.stdout).runtime.agent_auto_update).toEqual({ codex: value === 'true', claude: value === 'true', dsh: value === 'true' })
      expect(result.stderr).toContain('旧 agent_auto_update 总开关已按原值映射为三个开关')
    }
  })

  test('rejects an invalid update preference instead of silently changing it', () => {
    const result = loadFreshConfig('[runtime]\nagent_auto_update = "yes"')
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('[runtime].agent_auto_update must be true or false')
  })

  test('rejects invalid per-Agent values and unknown Agent names', () => {
    const invalid = loadFreshConfig('[runtime.agent_auto_update]\nclaude = "yes"')
    expect(invalid.exitCode).not.toBe(0)
    expect(invalid.stderr).toContain('[runtime.agent_auto_update].claude must be true or false')
    const unknown = loadFreshConfig('[runtime.agent_auto_update]\nclaud = true')
    expect(unknown.exitCode).not.toBe(0)
    expect(unknown.stderr).toContain('unknown [runtime.agent_auto_update] Agent "claud"')
  })

  test('rejects combining the legacy scalar with independent switches', () => {
    const result = loadFreshConfig('[runtime]\nagent_auto_update = true\n[runtime.agent_auto_update]\ncodex = false')
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('cannot be combined')
  })
})

describe('TOML scalar parsing', () => {
  test('keeps # inside quoted credentials while stripping a real comment', () => {
    const result = loadFreshConfig(`
      [feishu]
      app_secret = "sec#ret" # operator note
    `)
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).feishu.app_secret).toBe('sec#ret')
  })

  test('a quoted table name with ] is a table of its own; its keys never land in the table above', () => {
    const result = loadFreshConfig(`
      [codex.env]
      CODEX_FLAG = "1"
      [projects."repo[wt]"] # worktree
      cwd = "/abs/repo[wt]"
    `)
    expect(result.exitCode, result.stderr).toBe(0)
    const parsed = JSON.parse(result.stdout)
    expect(parsed.codex.env).toEqual({ CODEX_FLAG: '1' })
    expect(Object.values(parsed.projects)).toEqual([{ cwd: '/abs/repo[wt]' }])
  })

  test('accepts only loopback notify binds', () => {
    for (const [bind, expected] of [['127.0.0.1', '127.0.0.1'], ['::1', '::1'], ['[::1]', '::1'], ['localhost', 'localhost']] as const) {
      const result = loadFreshConfig(`[notify]\nbind = "${bind}"`)
      expect(result.exitCode, `${bind}: ${result.stderr}`).toBe(0)
      expect(JSON.parse(result.stdout).notify.bind).toBe(expected)
    }
    // A `*.localhost` name is loopback only for RFC 6761 resolvers; the Agent API URL would not be trusted.
    for (const bind of ['0.0.0.0', '::', '192.168.1.10', 'example.com', 'notify.localhost']) {
      const result = loadFreshConfig(`[notify]\nbind = "${bind}"`)
      expect(result.exitCode, bind).not.toBe(0)
      expect(result.stderr).toContain('must be a loopback address')
    }
  })

  test('rejects a notify port with trailing junk', () => {
    const result = loadFreshConfig(`
      [notify]
      port = "9876junk"
    `)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('[notify].port must be an integer')
  })
})
