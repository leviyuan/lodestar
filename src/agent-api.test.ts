import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createServer, request, type Server } from 'node:http'
import { connect } from 'node:net'
import { agentVisibleText, handleAgentRequest } from './agent-api'
import { buildAgentIdentityCatalog } from './agent-identities'
import { listTokenSources, registerTokenSource, resetTokenSourceRegistry, type TokenSource } from './token-source'
import { loadConfig } from './config'
import * as configModule from './config'
import * as relayConfig from './relay-config'

let server: Server | null = null
afterEach(() => { server?.close(); server = null })

async function serve(onStart?: (request: any) => void, projectMode = false, runOverrides: any = {}) {
  const session = { sessionName: 'project', chatId: 'chat', workDir: '/repo', codexAccountId: () => 'default' } as any
  let current: any = null
  const service = {
    rootPrincipal: () => ({ kind: 'session', session, depth: -1 }),
    principalForCapability: () => null,
    cancellationEpochFor: () => 0,
    async startRun(principal: any, request: any) {
      onStart?.(request)
      current = {
        ...(principal.kind === 'project' ? { owner: principal.context.owner } : {}),
        runId: 'agent_1', sessionName: 'project', chatId: 'chat', workDir: request.workDir ?? '/repo', description: request.description, prompt: request.prompt,
        depth: 0, status: 'running', createdAt: new Date().toISOString(),
        ...runOverrides,
        workers: runOverrides.workers ?? [{
          identityId: 'agent:a', status: 'running', sessionId: request.sessionId, output: request.prompt, steps: [],
        }],
      }
      return current
    },
    getRun: () => current,
    async followUp(_principal: any, runId: string, request: any) {
      return { ...current, runId: 'agent_2', parentRunId: runId, parentKind: 'follow_up', description: request.description, prompt: request.prompt }
    },
    async answer() { return { ...current, status: 'running' } },
    async cancelRun() { current.status = 'cancelled'; return true },
  }
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`)
    void handleAgentRequest(req, res, url, {
      service: service as any,
      authorizeSession: token => token === 'secret' ? session : null,
      ...(projectMode ? { authorizeProject: (token: string, project: string) => {
        if (token !== 'project-secret') return null
        if (project !== 'project') throw new Error('unknown project')
        return { kind: 'project' as const, depth: -1 as const,
          context: { owner: { kind: 'project' as const, name: project, chatId: 'chat', workDir: '/repo' } } }
      } } : {}),
    })
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no address')
  return `http://127.0.0.1:${address.port}`
}

test('agent-visible diagnostics never carry emails, IM ids or absolute host paths', () => {
  const result = agentVisibleText('401 for alice@corp.example at /Users/example/My Project/secret/chat\nid oc_1234567890abcdef1234')
  expect(result).toContain('<email>')
  expect(result).toContain('<path>')
  expect(result).toContain('<id>')
  expect(result).not.toContain('alice@')
  expect(result).not.toContain('/Users/')
  expect(result).not.toContain('My Project')
  expect(result).not.toContain('oc_1234567890abcdef1234')
  const otherPaths = agentVisibleText('~/work/项目\n/Volumes/Disk/Repo\n/Applications/App.app\nC:\\Users\\example\\My Project')
  expect(otherPaths).not.toContain('~/work')
  expect(otherPaths).not.toContain('/Volumes')
  expect(otherPaths).not.toContain('/Applications')
  expect(otherPaths).not.toContain('C:\\Users')
  expect(otherPaths.match(/<path>/g)?.length).toBeGreaterThanOrEqual(4)
})

test('agent-visible path redaction recognizes any absolute path form but leaves URLs and relative text alone', () => {
  const hidden: Array<[string, string]> = [
    ['spawn failed: ENOENT /home/alice/secret-project/.venv/bin/python', 'spawn failed: ENOENT <path>'],
    ['cannot open /data/projects/alpha-team/run.log', 'cannot open <path>'],
    ['workspace /workspace/alpha team missing', 'workspace <path>'],
    ['nix store /nix/store/abc-alpha', 'nix store <path>'],
    ['run dir /run/user/1000/lodestar', 'run dir <path>'],
    ['Windows C:/Users/alice/alpha-team/out.txt', 'Windows <path>'],
    ['UNC \\\\fileserver\\share\\alpha-team', 'UNC <path>'],
    ['UNC //fileserver/share/alpha-team', 'UNC <path>'],
    ['file:///home/alice/alpha-team/a.txt', '<path>'],
    ["open '/srv/alpha-team/a.txt' failed", "open '<path>' failed"],
    ['cwd:/opt/alpha-team', 'cwd:<path>'],
    ['--dir=/home/alice/alpha-team', '--dir=<path>'],
    ['thread omt_0123456789abcdef0123', 'thread <id>'],
    // Proxy/upstream URL accounts, including an unescaped `@` in the password.
    ['proxy http://alice:secret@127.0.0.1:7890 refused', 'proxy http://<credentials>@127.0.0.1:7890 refused'],
    ['HTTP 401 for https://user:p@ss@gateway.example/v1/models', 'HTTP 401 for https://<credentials>@gateway.example/v1/models'],
  ]
  for (const [input, expected] of hidden) expect(agentVisibleText(input)).toBe(expected)
  const kept = [
    'fetch failed: https://api.example.com/v1/models?x=1 (ECONNREFUSED)',
    'model openai/gpt-5 via relay a/b at 1/2 of 2026/11/27',
    "<font color='red'>失败</font>",
    'cd / and N/A',
    'see ./src/app.ts and ../docs/usage.md',
    // A slash right after a letter of any script is not a path start.
    'OpenRouter 模型请填写完整的 作者/模型 ID',
    'Claude 首次同步缺少与认证结果一致的原生账号/组织身份；不能确认同步桶',
    'https://例子.中国/路径/项目 不是本机路径',
    // Well-known root names inside relative paths or URL paths are not host paths.
    'see src/data/models.json and ./tmp/out, https://api.example.com/data/v1 and http://localhost:8080/home/x',
  ]
  for (const input of kept) expect(agentVisibleText(input)).toBe(input)
})

test('agent-visible path redaction still catches paths glued to Chinese text', () => {
  const cases: Array<[string, string]> = [
    ['无法读取/Users/leviyuan/project/feishu/state.json', '无法读取<path>'],
    ['目录/tmp/lodestar-attachments-abc不存在', '目录<path>'],
    ['配置见~/.config/lodestar/config.toml', '配置见<path>'],
    ['在D:/work/私人项目/a.ts出错', '在<path>'],
  ]
  for (const [input, expected] of cases) expect(agentVisibleText(input)).toBe(expected)
})

test('agent-visible path redaction ends only where the rest cannot be part of the path', () => {
  const cases: Array<[string, string]> = [
    // An API path fragment at a boundary cannot be told apart from a host path:
    // it is redacted too, but only up to the closing bracket or "path: reason".
    ['中转站模型目录读取失败（/v1/models HTTP 401）：请检查 Key', '中转站模型目录读取失败（<path>）：请检查 Key'],
    ['relay 测试失败: HTTP 404 for /v1/models: model not found', 'relay 测试失败: HTTP 404 for <path>: model not found'],
    ['读取失败「/Users/alice/alpha team/a.txt」，请重试', '读取失败「<path>」，请重试'],
    ['open /home/alice/alpha team/a.txt: permission denied', 'open <path>: permission denied'],
    ['C:\\Users\\张三\\项目\\a.ts: access denied', '<path>: access denied'],
    ['spawn /usr/local/bin/codex (exit 1)', 'spawn <path>(exit 1)'],
    ["copy '/Users/x/a.txt' to '/tmp/b.txt' failed: EACCES", "copy '<path>' to '<path>' failed: EACCES"],
    // Brackets, colons and quotes inside the path never leave a piece of it behind.
    ['读取 /Users/x/Documents/【工作】合同/a.pdf 失败', '读取 <path>'],
    ['读取 /Users/x/Notes : 2024/plan.md: permission denied', '读取 <path>: permission denied'],
    ['目录 /Users/alice/项目（测试）/src 不存在', '目录 <path>'],
    ['目录 /Users/alice/项目：二期/src 不存在', '目录 <path>'],
    ['run C:\\Program Files (x86)\\Vendor\\tool.exe failed', 'run <path>'],
    ['open /Users/x/proj (copy)/a.ts failed', 'open <path>'],
    ["read /Users/x/Alice's Project/a.txt failed", 'read <path>'],
    ['unchanged C:\\Users\\alice\\My Project\\x', 'unchanged <path>'],
    ['home ~/alpha team/x and more', 'home <path>'],
  ]
  for (const [input, expected] of cases) expect(agentVisibleText(input)).toBe(expected)
})

test('run requests carry an optional card display and responses echo the silent mode', async () => {
  const started: any[] = []
  const base = await serve(request => started.push(request), false, { display: 'silent' })
  const headers = { authorization: 'Bearer secret', 'content-type': 'application/json' }
  const post = (body: object) => fetch(`${base}/agents/runs`, { method: 'POST', headers, body: JSON.stringify({
    description: '任务说明', identity_ids: ['agent:a'], prompt: 'do it', ...body,
  }) })
  expect((await post({})).status).toBe(202)
  expect(started[0].display).toBeUndefined()
  expect((await post({ display: 'card' })).status).toBe(202)
  expect(started[1].display).toBe('card')
  const rejected = await post({ display: 'group' })
  expect(rejected.status).toBe(409)
  expect((await rejected.json() as any).error).toContain('agent display must be "card" or "silent"')
  expect(started).toHaveLength(2)
  const value = await (await fetch(`${base}/agents/runs/agent_1`, { headers })).json() as any
  expect(value.display).toBe('silent')
})

test('run snapshots redact diagnostics and omit card message ids', async () => {
  const base = await serve(undefined, false, {
    error: 'failed at /Users/example/My Project (oc_1234567890abcdef1234)',
    presentationErrors: ['card om_1234567890abcdef1234 at /Volumes/Disk/Repo'],
    cardMessageId: 'om_1234567890abcdef1234',
    workers: [{
      identityId: 'agent:a', status: 'failed', sessionId: 'sid', output: 'out', steps: [
        { at: '2026-01-01T00:00:00Z', phase: 'info', tool: 'Read', detail: '/Users/example/My Project/file' },
      ], error: 'worker at /Users/example/My Project',
    }],
  })
  const headers = { authorization: 'Bearer secret', 'content-type': 'application/json' }
  expect((await fetch(`${base}/agents/runs`, { method: 'POST', headers, body: JSON.stringify({
    description: '任务说明', identity_ids: ['agent:a'], prompt: 'do it',
  }) })).status).toBe(202)
  const value = await (await fetch(`${base}/agents/runs/agent_1`, { headers })).json() as any
  expect(value.card_message_id).toBeUndefined()
  expect(value.error).toContain('<path>')
  expect(value.presentation_errors[0]).toContain('<path>')
  expect(value.workers[0].error).toContain('<path>')
  expect(value.workers[0].steps[0].detail).toContain('<path>')
  expect(JSON.stringify(value)).not.toContain('/Users/')
  expect(JSON.stringify(value)).not.toContain('om_1234567890abcdef1234')
})

test('identity catalog reasons are sanitized before reaching an Agent', async () => {
  const previous = [...listTokenSources()]
  resetTokenSourceRegistry()
  registerTokenSource({
    id: 'bad-source', kind: 'bad-source', agent: 'codex', display: 'Bad source', enabled: true,
    models: [], defaultModel: 'm',
    modelCatalogState: { status: 'failed', updatedAt: 1,
      error: 'HTTP 401 for alice@corp.example at /Users/example/secret (oc_1234567890abcdef1234)' },
    refreshModels: async () => {}, spawnEnv: env => env, resolveSpawnModel: model => model,
    readUsage: async () => ({ state: 'not_applicable', windows: [] }),
  })
  try {
    const base = await serve()
    const response = await fetch(`${base}/agents/identities`, { headers: { authorization: 'Bearer secret' } })
    expect(response.status).toBe(200)
    const value = await response.json() as any
    const reason = value.source_failures[0].reason as string
    expect(reason).toContain('<email>')
    expect(reason).toContain('<path>')
    expect(reason).toContain('<id>')
    expect(reason).not.toContain('alice@')
    expect(reason).not.toContain('/Users/')
  } finally {
    resetTokenSourceRegistry()
    for (const source of previous) registerTokenSource(source)
  }
})

describe('delegated Agent HTTP API', () => {
  test('session-bound Agents can test a relay without saving or restarting the daemon', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('http://127.0.0.1:')) return originalFetch(input, init)
      expect(String(input)).toBe('https://gateway.test/v1/models')
      return Response.json({ data: [{ id: 'model-a', name: 'Model A' }] })
    }) as unknown as typeof fetch
    try {
      const base = await serve()
      const response = await fetch(`${base}/agents/relays/test`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
        body: JSON.stringify({ site_id: 'demo', protocol: 'openai', base_url: 'https://gateway.test/v1', api_key: 'relay-key' }),
      })
      const value = await response.json() as any
      expect(response.status).toBe(200)
      expect(value).toMatchObject({ ok: true, site_id: 'demo', protocol: 'openai', base_url: 'https://gateway.test',
        models: [{ id: 'model-a', display: 'Model A' }] })
    } finally { globalThis.fetch = originalFetch }
  })

  test('a pasted relay api_key with surrounding whitespace is trimmed before the endpoint test', async () => {
    const originalFetch = globalThis.fetch
    const authorizations: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('http://127.0.0.1:')) return originalFetch(input, init)
      authorizations.push(new Headers(init?.headers).get('authorization') ?? 'MISS')
      return Response.json({ data: [{ id: 'model-a', name: 'Model A' }] })
    }) as unknown as typeof fetch
    try {
      const base = await serve()
      const response = await fetch(`${base}/agents/relays/test`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
        body: JSON.stringify({ site_id: 'demo', protocol: 'openai', base_url: 'https://gateway.test/v1', api_key: '  relay-key\r\n' }),
      })
      expect(response.status).toBe(200)
      expect(authorizations).toEqual(['Bearer relay-key'])
    } finally { globalThis.fetch = originalFetch }
  })

  test('relay reload results redact source catalog errors like other Agent-visible diagnostics', async () => {
    const reload = spyOn(relayConfig, 'reloadRelays').mockResolvedValue([
      { id: 'relay:demo:codex', siteId: 'demo', agent: 'codex', display: 'demo', enabled: true, status: 'failed', models: [],
        error: 'DSH exited\nruntime /Users/alice/.local/share/lodestar/agent-runtimes/dsh\nproxy http://u:pw@127.0.0.1:7890\nmail alice@corp.example' },
      { id: 'relay:demo:dsh', siteId: 'demo', agent: 'dsh', display: 'demo', enabled: true, status: 'ready', models: ['m'] },
    ])
    try {
      const base = await serve()
      const response = await fetch(`${base}/agents/relays/reload`, {
        method: 'POST', headers: { authorization: 'Bearer secret', 'content-type': 'application/json' }, body: '{"site_id":"demo"}',
      })
      expect(response.status).toBe(200)
      const value = await response.json() as any
      expect(value.sources[0].error).toBe('DSH exited\nruntime <path>\nproxy http://<credentials>@127.0.0.1:7890\nmail <email>')
      expect(value.sources[1]).toEqual({ id: 'relay:demo:dsh', siteId: 'demo', agent: 'dsh', display: 'demo', enabled: true, status: 'ready', models: ['m'] })
      expect(reload).toHaveBeenCalledWith('demo')
    } finally { reload.mockRestore() }
  })

  test('an uppercase relay site_id is refused before any upstream request: Codex provider ids are lowercase', async () => {
    const originalFetch = globalThis.fetch
    let upstream = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('http://127.0.0.1:')) return originalFetch(input, init)
      upstream++
      return Response.json({ data: [] })
    }) as unknown as typeof fetch
    try {
      const base = await serve()
      for (const path of ['/agents/relays/test', '/agents/relays/configure']) {
        const response = await fetch(`${base}${path}`, {
          method: 'POST',
          headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
          body: JSON.stringify({ site_id: 'OpenAIProxy', protocol: 'openai', base_url: 'https://gateway.test/v1', api_key: 'relay-key' }),
        })
        expect(response.status).toBe(409)
        expect(((await response.json()) as { error: string }).error).toContain('lowercase')
      }
      expect(upstream).toBe(0)
    } finally { globalThis.fetch = originalFetch }
  })

  test('a relay site_id sharing another site\'s Codex provider id is refused before any upstream request', async () => {
    const originalFetch = globalThis.fetch
    let upstream = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('http://127.0.0.1:')) return originalFetch(input, init)
      upstream++
      return Response.json({ data: [] })
    }) as unknown as typeof fetch
    const current = loadConfig()
    const load = spyOn(configModule, 'loadConfig').mockReturnValue({ ...current,
      relays: { 'foo-bar': { api_key: 'old', base_url: 'https://old.test', protocol: 'openai' } } })
    try {
      const base = await serve()
      for (const path of ['/agents/relays/test', '/agents/relays/configure']) {
        const response = await fetch(`${base}${path}`, {
          method: 'POST',
          headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
          body: JSON.stringify({ site_id: 'foo.bar', protocol: 'openai', base_url: 'https://gateway.test/v1', api_key: 'relay-key' }),
        })
        expect(response.status).toBe(409)
        expect(((await response.json()) as { error: string }).error).toContain('「foo-bar」')
      }
      expect(upstream).toBe(0)
    } finally { load.mockRestore(); globalThis.fetch = originalFetch }
  })

  test('project-bound Agents cannot mutate the global relay registry', async () => {
    const base = await serve(undefined, true)
    const response = await fetch(`${base}/agents/relays/test?project=project`, {
      method: 'POST',
      headers: { authorization: 'Bearer project-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: 'demo', protocol: 'openai', base_url: 'https://gateway.test/v1', api_key: 'relay-key' }),
    })
    expect(response.status).toBe(403)
  })

  test.each(['session', 'project'] as const)('%s preserves inputs beyond the former character and HTTP body limits', async kind => {
    const projectMode = kind === 'project'
    const base = await serve(undefined, projectMode)
    const query = projectMode ? '?project=project' : ''
    const headers = { authorization: `Bearer ${projectMode ? 'project-secret' : 'secret'}`, 'content-type': 'application/json' }
    const prompt = `  开始\n${'输入🎉'.repeat(450_000)}\n结束  `
    expect(prompt.length).toBeGreaterThan(800_000)
    for (const [path, fields] of [
      ['/agents/runs', { identity_ids: ['agent:a'] }],
      ['/agents/runs', { session_id: 'native-sid' }],
      ['/agents/runs/agent_1/follow-up', {}],
    ] as const) {
      const body = JSON.stringify({ description: '完整传入大任务', prompt, ...fields })
      expect(Buffer.byteLength(body)).toBeGreaterThan(4 * 1024 * 1024)
      const response = await fetch(`${base}${path}${query}`, { method: 'POST', headers, body })
      const value = await response.json() as any
      expect(response.status, value.error).toBe(202)
      expect(value.prompt === prompt).toBe(true)
    }
  })

  test.each(['session', 'project'] as const)('%s accepts more than 64 identities in one request', async kind => {
    const requests: any[] = []
    const projectMode = kind === 'project'
    const base = await serve(value => requests.push(value), projectMode)
    const identityIds = Array.from({ length: 129 }, (_, index) => `agent:${index}`)
    const response = await fetch(`${base}/agents/runs${projectMode ? '?project=project' : ''}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${projectMode ? 'project-secret' : 'secret'}`, 'content-type': 'application/json' },
      body: JSON.stringify({ description: '多身份并行调用', identity_ids: identityIds, prompt: 'work' }),
    })
    expect(response.status).toBe(202)
    await response.json()
    expect(requests).toHaveLength(1)
    expect(requests[0].identityIds).toEqual(identityIds)
  })

  test('preserves Chinese task input split inside a UTF-8 character', async () => {
    const requests: any[] = []
    const base = await serve(value => requests.push(value))
    const body = Buffer.from(JSON.stringify({ description: '任务说明', identity_ids: ['agent:a'], prompt: '处理中文 🎉' }))
    const boundary = body.indexOf(Buffer.from('任务')) + 1
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/agents/runs`, { method: 'POST', headers: {
        authorization: 'Bearer secret', 'content-type': 'application/json',
      } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)) })
      req.on('error', reject)
      req.write(body.subarray(0, boundary))
      setTimeout(() => req.end(body.subarray(boundary)), 10)
    })
    expect(status).toBe(202)
    expect(requests).toMatchObject([{ description: '任务说明', prompt: '处理中文 🎉' }])
  })

  test('requires a live capability', async () => {
    const base = await serve()
    expect((await fetch(`${base}/agents/identities`)).status).toBe(401)
    expect((await fetch(`${base}/agents/identities`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(403)
  })

  test('stop, kill or restart while the body or a relay probe is in flight refuses the request without side effects', async () => {
    const session = { sessionName: 'project', chatId: 'chat', workDir: '/repo', codexAccountId: () => 'default' } as any
    const state = { live: true, epoch: 0 }
    const calls: string[] = []
    const run = { runId: 'agent_1', sessionName: 'project', chatId: 'chat', workDir: '/repo', description: 'd', prompt: 'p',
      depth: 0, status: 'running', createdAt: new Date().toISOString(), workers: [] }
    const service = {
      rootPrincipal: () => ({ kind: 'session', session, depth: -1 }),
      principalForCapability: () => null,
      cancellationEpochFor: () => state.epoch,
      async startRun() { calls.push('run'); return run },
      async followUp() { calls.push('follow-up'); return run },
      async answer() { calls.push('answer'); return run },
    }
    let onAuthorize = () => {}
    server = createServer((req, res) => {
      void handleAgentRequest(req, res, new URL(req.url ?? '/', `http://${req.headers.host}`), {
        service: service as any,
        authorizeSession: token => { onAuthorize(); return token === 'secret' && state.live ? session : null },
      })
    })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as import('node:net').AddressInfo
    let duringProbe = () => {}
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('http://127.0.0.1:')) return originalFetch(input, init)
      calls.push('probe')
      duringProbe()
      return Response.json({ data: [{ id: 'model-a', name: 'Model A' }] })
    }) as unknown as typeof fetch
    // Headers are authorized first; the rest of the body is sent only after `beforeBody` ran.
    // A raw socket, because an HTTP client may hold the request until the body is complete.
    const post = (path: string, value: object, beforeBody = () => {}) => new Promise<{ status: number; error: string }>((resolve, reject) => {
      const body = Buffer.from(JSON.stringify(value))
      const socket = connect(port, '127.0.0.1')
      let first = true
      onAuthorize = () => {
        if (!first) return
        first = false
        queueMicrotask(() => { beforeBody(); socket.write(body.subarray(1)) })
      }
      let text = ''
      socket.setEncoding('utf8')
      socket.on('data', chunk => { text += chunk })
      socket.on('end', () => {
        const payload = text.slice(text.indexOf('\r\n\r\n'))
        resolve({ status: Number(text.split(' ')[1]), error: JSON.parse(payload.slice(payload.indexOf('{'), payload.lastIndexOf('}') + 1)).error })
      })
      socket.on('error', reject)
      socket.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer secret\r\n`
        + `Content-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`)
      socket.write(body.subarray(0, 1))
    })
    const relay = { site_id: 'inflight-revoked', protocol: 'openai', base_url: 'https://gateway.test/v1', api_key: 'relay-key' }
    const requests: Array<[string, object]> = [
      ['/agents/runs', { description: '任务', identity_ids: ['agent:a'], prompt: 'work' }],
      ['/agents/runs/agent_1/follow-up', { description: '继续', prompt: 'next' }],
      ['/agents/runs/agent_1/answer', { request_id: 'r', answers: { q: 'a' } }],
      ['/agents/relays/test', relay],
      ['/agents/relays/configure', relay],
      ['/agents/relays/reload', { site_id: 'inflight-revoked' }],
    ]
    const revocations = {
      // stop keeps the main process and its capability but cancels delegated work.
      stop: () => { state.epoch++ },
      // kill/restart also revoke the capability.
      kill: () => { state.live = false; state.epoch++ },
    }
    try {
      for (const [name, revoke] of Object.entries(revocations)) {
        for (const [path, value] of requests) {
          Object.assign(state, { live: true, epoch: 0 })
          const response = await post(path, value, revoke)
          expect([name, path, response.status]).toEqual([name, path, 403])
          expect(response.error).toContain('revoked')
        }
        // Revoked during the external relay probe: no response for test, nothing written for configure.
        for (const path of ['/agents/relays/test', '/agents/relays/configure']) {
          Object.assign(state, { live: true, epoch: 0 })
          duringProbe = revoke
          const response = await post(path, relay)
          duringProbe = () => {}
          expect([name, path, response.status]).toEqual([name, path, 403])
        }
      }
      expect(calls).toEqual(['probe', 'probe', 'probe', 'probe'])
      expect(loadConfig().relays['inflight-revoked']).toBeUndefined()
      // A capability that stays valid still goes through.
      Object.assign(state, { live: true, epoch: 0 })
      expect((await post('/agents/runs', requests[0][1])).status).toBe(202)
      expect(calls.at(-1)).toBe('run')
    } finally { globalThis.fetch = originalFetch }
  })

  test('identity catalog failures stay inside the JSON error boundary', async () => {
    const session = { sessionName: 'project', chatId: 'chat', workDir: '/repo',
      codexAccountId: () => { throw new Error('account binding unavailable') } } as any
    const service = { rootPrincipal: () => ({ kind: 'session', session, depth: -1 }), principalForCapability: () => null, cancellationEpochFor: () => 0 }
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`)
      // Mirrors the notify server: an escaped rejection becomes a plain-text 500.
      handleAgentRequest(req, res, url, { service: service as any, authorizeSession: () => session })
        .catch(() => { res.statusCode = 500; res.end('internal error') })
    })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const address = server.address() as import('node:net').AddressInfo
    const response = await fetch(`http://127.0.0.1:${address.port}/agents/identities`, { headers: { authorization: 'Bearer secret' } })
    expect(response.status).toBe(409)
    expect(response.headers.get('content-type')).toBe('application/json')
    expect(await response.json()).toEqual({ error: 'account binding unavailable' })
  })

  test('passes work_dir to the service and reports the selected directory in run and status responses', async () => {
    const requests: any[] = []
    const base = await serve(request => requests.push(request))
    const headers = { authorization: 'Bearer secret', 'content-type': 'application/json' }
    const response = await fetch(`${base}/agents/runs`, {
      method: 'POST', headers,
      body: JSON.stringify({ description: '指定目录', identity_ids: ['agent:a'], prompt: 'work', work_dir: '/repo/packages/app' }),
    })
    expect(response.status).toBe(202)
    expect(await response.json()).toMatchObject({ run_id: 'agent_1', work_dir: '/repo/packages/app' })
    expect(requests[0]).toMatchObject({ workDir: '/repo/packages/app' })
    const status = await fetch(`${base}/agents/runs/agent_1`, { headers })
    expect(await status.json()).toMatchObject({ work_dir: '/repo/packages/app' })
    const invalid = await fetch(`${base}/agents/runs`, {
      method: 'POST', headers,
      body: JSON.stringify({ description: '目录非法', identity_ids: ['agent:a'], prompt: 'work', work_dir: '' }),
    })
    expect(invalid.status).toBe(409)
    expect(await invalid.json()).toMatchObject({ error: expect.stringContaining('work_dir') })
    expect(requests).toHaveLength(1)
  })

  test.each(['session', 'project'] as const)('%s discovery excludes subscriptions and preserves third-party Claude models without usage queries', async kind => {
    const previousSources = listTokenSources()
    let checks = 0
    const subscription: TokenSource = {
      id: 'claude-sub', kind: 'claude-subscription', agent: 'claude', display: 'Claude Code 订阅', enabled: true,
      models: [{ model: 'sonnet', display: 'Sonnet', efforts: ['high'], defaultEffort: 'high' }],
      defaultModel: 'sonnet', modelCatalogState: { status: 'ready', updatedAt: 1 },
      refreshModels: async () => {}, spawnEnv: env => env, resolveSpawnModel: model => model,
      readUsage: async () => { checks++; throw new Error('discovery must not query usage') },
    }
    const mixed: TokenSource = { ...subscription,
      id: 'packy', kind: 'packy', display: 'Packy', defaultModel: 'MiniMax-M3',
      models: [
        { model: 'claude-opus-5-5', display: 'Claude Opus', efforts: ['high'], defaultEffort: 'high' },
        { model: 'MiniMax-M3', display: 'MiniMax M3', efforts: ['default'], defaultEffort: 'default' },
      ],
    }
    resetTokenSourceRegistry()
    registerTokenSource(subscription)
    registerTokenSource(mixed)
    try {
      const before = buildAgentIdentityCatalog([subscription, mixed])
      const base = await serve(undefined, kind === 'project')
      const headers = { authorization: `Bearer ${kind === 'project' ? 'project-secret' : 'secret'}` }
      const path = `/agents/identities${kind === 'project' ? '?project=project' : ''}`
      const response = await fetch(`${base}${path}`, { headers })
      expect(response.status).toBe(200)
      const catalog = await response.json() as any
      expect(catalog.identities).toMatchObject([
        { token_source_id: 'packy', model: 'claude-opus-5-5', provider: 'claude', status: 'ready' },
        { token_source_id: 'packy', model: 'MiniMax-M3', provider: 'claude', status: 'ready' },
      ])
      expect(catalog.identities).toHaveLength(2)
      expect(catalog.source_failures).toEqual([])
      expect(buildAgentIdentityCatalog([subscription, mixed])).toEqual(before)
      expect(subscription.enabled).toBe(true)
      expect(subscription.models).toHaveLength(1)
      expect(mixed.models).toHaveLength(2)

      subscription.models.push({ model: 'future-model', display: 'Future', efforts: ['high'], defaultEffort: 'high' })
      mixed.models.push({ model: 'opaque-model', display: 'Claude Fable', efforts: ['high'], defaultEffort: 'high' })
      const refreshed = await fetch(`${base}${path}`, { headers })
      expect(refreshed.status).toBe(200)
      const refreshedCatalog = await refreshed.json() as any
      expect(refreshedCatalog.identities.map((identity: any) => identity.model)).toEqual(['claude-opus-5-5', 'MiniMax-M3', 'opaque-model'])
      expect(refreshedCatalog.identities.every((identity: any) => identity.token_source_id === 'packy')).toBe(true)
      expect(refreshedCatalog.source_failures).toEqual([])
      expect(checks).toBe(0)
    } finally {
      resetTokenSourceRegistry()
      for (const source of previousSources) registerTokenSource(source)
    }
  })

  test('creates, reads, follows up, answers, and cancels Agent runs', async () => {
    const base = await serve()
    const headers = { authorization: 'Bearer secret', 'content-type': 'application/json' }
    const created = await fetch(`${base}/agents/runs`, {
      method: 'POST', headers, body: JSON.stringify({ description: '任务说明', identity_ids: ['agent:a'], prompt: 'do it' }),
    })
    expect(created.status).toBe(202)
    const createdBody = await created.json() as any
    expect(createdBody.run_id).toBe('agent_1')
    expect(createdBody.session_name).toBeUndefined()
    expect((await fetch(`${base}/agents/runs/agent_1`, { headers })).status).toBe(200)

    const follow = await fetch(`${base}/agents/runs/agent_1/follow-up`, {
      method: 'POST', headers, body: JSON.stringify({ description: '继续任务', prompt: 'continue' }),
    })
    expect((await follow.json() as any)).toMatchObject({ run_id: 'agent_2', parent_kind: 'follow_up' })

    const answer = await fetch(`${base}/agents/runs/agent_1/answer`, {
      method: 'POST', headers, body: JSON.stringify({ request_id: 'r', answers: { q: 'a' } }),
    })
    expect(answer.status).toBe(200)
    expect((await fetch(`${base}/agents/runs/agent_1`, { method: 'DELETE', headers })).status).toBe(200)
  })

  test('accepts session_id plus new input and serializes the resumable session and content', async () => {
    const requests: any[] = []
    const base = await serve(request => requests.push(request))
    const headers = { authorization: 'Bearer secret', 'content-type': 'application/json' }
    const response = await fetch(`${base}/agents/runs`, {
      method: 'POST', headers, body: JSON.stringify({ description: '任务说明', session_id: 'native-sid', prompt: '  next\n' }),
    })
    expect(response.status).toBe(202)
    expect(requests).toEqual([{ description: '任务说明', identityIds: [], sessionId: 'native-sid', prompt: '  next\n' }])
    expect(await response.json()).toMatchObject({
      description: '任务说明', workers: [{ session_id: 'native-sid', output: '  next\n' }],
    })
    const invalid = await fetch(`${base}/agents/runs`, {
      method: 'POST', headers, body: JSON.stringify({ description: '任务说明', identity_ids: ['agent:a'], session_id: '', prompt: 'next' }),
    })
    expect(invalid.status).toBe(409)
    expect(requests).toHaveLength(1)
  })
})

test('project API authenticates independently and never upgrades session or worker credentials', async () => {
  const base = await serve(undefined, true)
  const request = { description: '独立项目任务', identity_ids: ['agent:a'], prompt: 'work' }
  const headers = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' })
  for (const token of ['secret', 'wrong']) {
    expect((await fetch(`${base}/agents/runs?project=project`, { method: 'POST', headers: headers(token), body: JSON.stringify(request) })).status).toBe(403)
  }
  expect((await fetch(`${base}/agents/identities`, { headers: headers('project-secret') })).status).toBe(403)
  expect((await fetch(`${base}/agents/identities?project=`, { headers: headers('project-secret') })).status).toBe(400)
  expect((await fetch(`${base}/agents/identities?project=project&project=other`, { headers: headers('project-secret') })).status).toBe(400)
  expect((await fetch(`${base}/agents/identities?project=unknown`, { headers: headers('project-secret') })).status).toBe(409)
  const created = await fetch(`${base}/agents/runs?project=project`, { method: 'POST', headers: headers('project-secret'), body: JSON.stringify(request) })
  expect(created.status).toBe(202)
  const value = await created.json() as any
  expect(value).toMatchObject({ binding: 'project', project: 'project', work_dir: '/repo' })
  expect(value.session_name).toBeUndefined()
  for (const action of ['follow-up', 'answer']) {
    const response = await fetch(`${base}/agents/runs/agent_1/${action}?project=project`, {
      method: 'POST', headers: headers('project-secret'),
      body: JSON.stringify(action === 'follow-up' ? { description: '继续', prompt: 'next' } : { request_id: 'q', answers: { q: 'yes' } }),
    })
    expect(response.status).toBe(action === 'follow-up' ? 202 : 409)
    if (action === 'answer') expect((await response.json() as any).error).toContain('non-interactive')
  }
  expect((await fetch(`${base}/agents/runs/agent_1?project=project`, { method: 'DELETE', headers: headers('project-secret') })).status).toBe(200)
})
