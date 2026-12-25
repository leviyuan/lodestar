import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { PerKeyActor } from './card-action-runtime'
import { FeishuRequestError } from './feishu-retry'
import {
  createChatBindingRuntime, conflictText, takenOverNoticeText,
  type BoundChatRead, type ChatBindingDeps,
} from './chat-binding'

interface FakeSession {
  sessionName: string
  chatId: string
  running: boolean
  disposed: boolean
  isRunning(): boolean
  dispose(): void
}

function fakeSession(sessionName: string, chatId: string, running = false): FakeSession {
  return {
    sessionName, chatId, running, disposed: false,
    isRunning() { return this.running },
    dispose() { this.disposed = true },
  }
}

const normal = (name: string | null): BoundChatRead => ({ name, status: 'normal' })
const rejection = (code: number, message: string) =>
  new FeishuRequestError(`feishu chat.get failed code=${code} message=${message} log_id=MISS`, 400, code)

function harness(opts: {
  bindings?: Record<string, string>
  sessions?: FakeSession[]
  chats?: Record<string, BoundChatRead | Error | ((chatId: string) => Promise<BoundChatRead>)>
  leases?: Record<string, string>
  runExclusive?: ChatBindingDeps<FakeSession>['runExclusive']
} = {}) {
  const bindings = new Map(Object.entries(opts.bindings ?? {}))
  const registry = new Map((opts.sessions ?? []).map(session => [session.chatId, session]))
  const reads: string[] = []
  const texts: Array<[string, string]> = []
  const logs: string[] = []
  const errors: string[] = []
  const exclusive: string[] = []
  let persisted = 0
  const deps: ChatBindingDeps<FakeSession> = {
    registry,
    boundChatIdForSession: name => bindings.get(name) ?? null,
    bindSessionToChat: (name, chatId) => { bindings.set(name, chatId) },
    readChat: async chatId => {
      reads.push(chatId)
      const chat = opts.chats?.[chatId]
      if (chat instanceof Error) throw chat
      if (typeof chat === 'function') return await chat(chatId)
      if (!chat) throw new Error('unexpected read')
      return chat
    },
    tempLeaseChatId: name => opts.leases?.[name] ?? null,
    runExclusive: opts.runExclusive ?? (async (chatId, task) => { exclusive.push(chatId); return await task() }),
    sendText: async (chatId, text) => { texts.push([chatId, text]); return 'om_text' },
    persistRecovery: () => { persisted++ },
    log: event => logs.push(event),
    logError: event => errors.push(event),
  }
  return {
    runtime: createChatBindingRuntime(deps), bindings, registry, reads, texts, logs, errors, exclusive,
    persisted: () => persisted,
  }
}

// Everything posted in a group: never a chat_id or member id.
function expectNoIds(texts: Array<[string, string]>): void {
  for (const [, text] of texts) expect(text).not.toMatch(/\b(?:oc|ou|on)_[0-9a-z]/i)
}

describe('same-name group binding', () => {
  test('the bound group and the first group of a name never read anything', async () => {
    const h = harness()
    expect(await h.runtime.admit('oc_first', 'foo', 'hi')).toBe(true)
    expect(h.bindings.get('foo')).toBe('oc_first')
    expect(await h.runtime.admit('oc_first', 'foo', '修一下登录')).toBe(true)
    expect(h.reads).toEqual([])
    expect(h.texts).toEqual([])
  })

  test('a same-name group never takes the binding while the bound group runs the session', async () => {
    const h = harness({ bindings: { foo: 'oc_original' }, sessions: [fakeSession('foo', 'oc_original', true)] })
    for (const text of ['hi', '帮我看看', 'kill']) expect(await h.runtime.admit('oc_samename', 'foo', text)).toBe(false)
    expect(h.bindings.get('foo')).toBe('oc_original')
    // Running in this daemon counts as alive without asking Feishu.
    expect(h.reads).toEqual([])
    expect(h.texts).toEqual(Array(3).fill(['oc_samename', conflictText('foo', true)]))
    expect(h.texts[0]![1]).toContain('bind')
    expect(h.texts[0]![1]).toContain('kill')
    expectNoIds(h.texts)
    expect(h.logs).toEqual(Array(3).fill('chat-binding: conflict rejected'))
  })

  test.each([
    ['main group', 'foo', 'foo'],
    // Group names that only normalize to the same project name collide just the same.
    ['normalized name', 'foo_bar', 'foo bar'],
    ['temporary group', 'foo*note', 'foo*note'],
    ['worktree group', 'foo[feature]', 'foo[feature]'],
  ])('a live %s keeps its binding and the other group\'s message is not executed', async (_kind, sessionName, liveName) => {
    const h = harness({
      bindings: { [sessionName]: 'oc_original' },
      sessions: [fakeSession(sessionName, 'oc_original')],
      chats: { oc_original: normal(liveName) },
    })
    expect(await h.runtime.admit('oc_samename', sessionName, 'hi')).toBe(false)
    expect(h.bindings.get(sessionName)).toBe('oc_original')
    expect(h.reads).toEqual(['oc_original'])
    expect(h.texts).toEqual([['oc_samename', conflictText(sessionName, false)]])
    expectNoIds(h.texts)
  })

  test.each([
    ['dissolved (232009)', rejection(232009, 'Chat is dissolved.')],
    ['invalid chat_id (232006)', rejection(232006, 'Invalid chat_id.')],
    ['bot removed (232011)', rejection(232011, 'Operator can NOT be out of the chat.')],
    ['dissolved status', { name: 'foo', status: 'dissolved' }],
    ['dissolved and kept', { name: 'foo', status: 'dissolved_save' }],
    ['renamed', normal('foo-old')],
    ['name removed', normal('')],
  ] as const)('the bound group gone (%s) lets the new group take the name', async (_case, chat) => {
    const h = harness({ bindings: { foo: 'oc_original' }, sessions: [fakeSession('foo', 'oc_original')], chats: { oc_original: chat } })
    expect(await h.runtime.admit('oc_new', 'foo', 'hi')).toBe(true)
    expect(h.bindings.get('foo')).toBe('oc_new')
    expect(h.texts).toEqual([])
    expect(h.logs).toEqual(['chat-binding: rebound'])
    // Bound now: later messages do not read again.
    expect(await h.runtime.admit('oc_new', 'foo', 'hi')).toBe(true)
    expect(h.reads).toEqual(['oc_original'])
  })

  test.each([
    ['a timeout', new DOMException('The operation timed out.', 'TimeoutError')],
    ['a rate limit after retries', rejection(99991400, 'request trigger frequency limit')],
    ['another rejection', rejection(232010, 'Operator and chat can NOT be in different tenants.')],
    ['a rejection that echoes ids', rejection(99991663, `chat oc_${'0a'.repeat(16)} invisible to ou_${'1b'.repeat(16)}`)],
    ['a missing name', normal(null)],
  ] as const)('%s while reading the bound group refuses the message and keeps the binding', async (_case, chat) => {
    const h = harness({ bindings: { foo: 'oc_original' }, chats: { oc_original: chat } })
    expect(await h.runtime.admit('oc_new', 'foo', 'hi')).toBe(false)
    expect(h.bindings.get('foo')).toBe('oc_original')
    expect(h.texts).toHaveLength(1)
    expect(h.texts[0]![0]).toBe('oc_new')
    expect(h.texts[0]![1]).toStartWith('❌ 无法确认另一个同名群是否仍在使用「foo」')
    expect(h.texts[0]![1]).toContain('本条消息未执行，绑定未改变')
    expectNoIds(h.texts)
    expect(h.errors).toEqual(['chat-binding: bound chat read failed'])
  })

  test('a binding moved by another group during the read is re-checked, never overwritten', async () => {
    const h = harness({
      bindings: { foo: 'oc_original' },
      chats: {
        oc_original: async () => {
          // A third same-name group rebinds while this read is in flight.
          h.bindings.set('foo', 'oc_third')
          return { name: 'foo', status: 'dissolved' }
        },
        oc_third: normal('foo'),
      },
    })
    expect(await h.runtime.admit('oc_new', 'foo', 'hi')).toBe(false)
    expect(h.bindings.get('foo')).toBe('oc_third')
    expect(h.reads).toEqual(['oc_original', 'oc_third'])
    expect(h.texts).toEqual([['oc_new', conflictText('foo', false)]])
  })

  test('a session started elsewhere during the read keeps the binding where it was', async () => {
    const original = fakeSession('foo', 'oc_original')
    const h = harness({
      bindings: { foo: 'oc_original' },
      sessions: [original],
      chats: { oc_original: async () => { original.running = true; return normal('foo-renamed') } },
    })
    expect(await h.runtime.admit('oc_new', 'foo', 'hi')).toBe(false)
    expect(h.bindings.get('foo')).toBe('oc_original')
    expect(h.texts).toEqual([['oc_new', conflictText('foo', true)]])
  })
})

describe('bind command', () => {
  test('takes the name over from a live group whose session is stopped; the old group is then refused', async () => {
    const original = fakeSession('foo', 'oc_original')
    const h = harness({
      bindings: { foo: 'oc_original' },
      sessions: [original],
      chats: { oc_original: normal('foo'), oc_new: normal('foo') },
    })
    expect(await h.runtime.admit('oc_new', 'foo', 'hi')).toBe(false)
    h.texts.length = 0
    expect(await h.runtime.admit('oc_new', 'foo', ' BIND ')).toBe(false)
    expect(h.bindings.get('foo')).toBe('oc_new')
    // Committed in the old group's queue, after anything already queued there.
    expect(h.exclusive).toEqual(['oc_original'])
    // The old group's stopped Session is retired: its old cards can no longer start the same session there.
    expect(original.disposed).toBe(true)
    expect(h.registry.has('oc_original')).toBe(false)
    expect(h.persisted()).toBe(1)
    // Each group is told: the new one in reply, the old one so a takeover never goes unnoticed there.
    expect(h.texts).toHaveLength(2)
    expect(h.texts).toContainEqual(['oc_new', '✅ 本群已接管「foo」：之后本群的消息照常执行，原来绑定的同名群再发消息会被拒绝并提示。'])
    expect(h.texts).toContainEqual(['oc_original', takenOverNoticeText('foo')])
    expectNoIds(h.texts)
    expect(h.logs).toContain('chat-binding: taken over')

    // The new group now runs normally without reading anything.
    h.reads.length = 0
    h.texts.length = 0
    expect(await h.runtime.admit('oc_new', 'foo', 'hi')).toBe(true)
    expect(h.reads).toEqual([])
    // The old group is refused by the same rule.
    expect(await h.runtime.admit('oc_original', 'foo', 'hi')).toBe(false)
    expect(h.reads).toEqual(['oc_new'])
    expect(h.texts).toEqual([['oc_original', conflictText('foo', false)]])
    expect(h.bindings.get('foo')).toBe('oc_new')
  })

  test('is refused while another group still runs the session', async () => {
    const h = harness({ bindings: { foo: 'oc_original' }, sessions: [fakeSession('foo', 'oc_original', true)] })
    expect(await h.runtime.admit('oc_new', 'foo', 'bind')).toBe(false)
    expect(h.bindings.get('foo')).toBe('oc_original')
    expect(h.exclusive).toEqual([])
    expect(h.texts).toEqual([['oc_new', '❌ 另一个群里「foo」的会话仍在运行，未接管。请先在那个群发送 kill 结束会话，再在本群发送 bind。']])
  })

  test('re-checks in the old group\'s queue: a session started there first keeps the binding', async () => {
    const original = fakeSession('foo', 'oc_original')
    const h = harness({
      bindings: { foo: 'oc_original' },
      sessions: [original],
      // A `hi` queued in the old group ahead of the takeover starts the session.
      runExclusive: async (_chatId, task) => { original.running = true; return await task() },
    })
    expect(await h.runtime.admit('oc_new', 'foo', 'bind')).toBe(false)
    expect(h.bindings.get('foo')).toBe('oc_original')
    expect(original.disposed).toBe(false)
    expect(h.registry.has('oc_original')).toBe(true)
    expect(h.texts[0]![1]).toContain('仍在运行，未接管')
    expect(h.texts).toHaveLength(1)
  })

  test('two groups taking each other\'s name both finish, and their queues move on', async () => {
    const actor = new PerKeyActor()
    const h = harness({
      // 群 A 原名 foo、群 B 原名 bar，随后两个群互换了名字。
      bindings: { foo: 'oc_a', bar: 'oc_b' },
      runExclusive: (chatId, task) => actor.enqueueWithin(chatId, task, 40),
    })
    const message = (chatId: string, sessionName: string) => actor.enqueue(chatId, async () => {
      // 群名查询：两条消息都已经占着自己群的队列。
      await Bun.sleep(5)
      return h.runtime.admit(chatId, sessionName, 'bind')
    })
    expect(await Promise.all([message('oc_a', 'bar'), message('oc_b', 'foo')])).toEqual([false, false])
    // Whatever each group sends next still gets its turn.
    expect(await Promise.all([actor.enqueue('oc_a', async () => 'a'), actor.enqueue('oc_b', async () => 'b')])).toEqual(['a', 'b'])
    // Each group is told what happened to its own command.
    for (const [chatId, name] of [['oc_a', 'bar'], ['oc_b', 'foo']] as const) {
      const taken = h.bindings.get(name) === chatId
      expect(h.texts.filter(([to, text]) => to === chatId && text.startsWith(taken ? '✅ 本群已接管' : '❌ 没有接管'))).toHaveLength(1)
    }
    expectNoIds(h.texts)
  })

  test('gives up when the old group stays busy: says so, and the binding stays where it was', async () => {
    const actor = new PerKeyActor()
    const original = fakeSession('foo', 'oc_original')
    const h = harness({
      bindings: { foo: 'oc_original' },
      sessions: [original],
      runExclusive: (chatId, task) => actor.enqueueWithin(chatId, task, 20),
    })
    let release!: () => void
    const busy = actor.enqueue('oc_original', () => new Promise<void>(resolve => { release = resolve }))
    expect(await h.runtime.admit('oc_new', 'foo', 'bind')).toBe(false)
    expect(h.texts).toEqual([['oc_new', expect.stringMatching(/^❌ 没有接管「foo」：.*没有轮到；请稍后重试$/)]])
    expect(h.errors).toEqual(['chat-binding: takeover not committed'])
    release()
    await busy
    await actor.enqueue('oc_original', async () => {})
    // The abandoned takeover never runs later.
    expect(h.bindings.get('foo')).toBe('oc_original')
    expect(original.disposed).toBe(false)
  })

  test('in the bound group, or for a name nobody holds, it only answers or binds', async () => {
    const h = harness({ bindings: { foo: 'oc_main' } })
    expect(await h.runtime.admit('oc_main', 'foo', 'bind')).toBe(false)
    expect(h.texts).toEqual([['oc_main', '⚪ 本群已绑定「foo」，无需接管。']])
    expect(await h.runtime.admit('oc_bar', 'bar', 'Bind')).toBe(false)
    expect(h.bindings.get('bar')).toBe('oc_bar')
    expect(h.texts[1]).toEqual(['oc_bar', '✅ 本群已绑定「bar」。'])
    expect(h.exclusive).toEqual([])
    expect(h.reads).toEqual([])
  })

  test('cannot take a temporary session name leased to another group', async () => {
    const h = harness({ bindings: { 'foo*note': 'oc_temp' }, leases: { 'foo*note': 'oc_temp' } })
    expect(await h.runtime.admit('oc_copy', 'foo*note', 'bind')).toBe(false)
    expect(h.bindings.get('foo*note')).toBe('oc_temp')
    expect(h.texts).toEqual([['oc_copy', '❌ 「foo*note」是 btw/fk 为另一个群登记的临时会话，不能接管；请给本群改个名字。']])
    expect(await h.runtime.admit('oc_temp', 'foo*note', 'bind')).toBe(false)
    expect(h.texts[1]).toEqual(['oc_temp', '⚪ 本群已绑定「foo*note」，无需接管。'])
  })

  test('is a bare word: other text, post messages and longer commands are ordinary input', async () => {
    const h = harness({ bindings: { foo: 'oc_main' } })
    for (const text of ['bind foo', 'rebind', '']) expect(await h.runtime.admit('oc_main', 'foo', text)).toBe(true)
    expect(h.texts).toEqual([])
  })
})

// The real feishu.ts read behind the rule, with the SDK methods replaced in an isolated child
// process (feishu.ts reads its config on import); any real request fails.
async function runIsolated(script: string): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-chat-binding-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const configFile = join(root, 'config.toml')
  writeFileSync(configFile, '[feishu]\napp_id = "cli_binding_test"\napp_secret = "secret"\n')
  try {
    const child = Bun.spawn([process.execPath, '--eval', `
      import assert from 'node:assert/strict'
      const lark = await import('@larksuiteoapi/node-sdk')
      lark.defaultHttpInstance.request = async () => { throw new Error('unexpected SDK network request') }
      globalThis.fetch = async () => { throw new Error('unexpected network request') }
      const feishu = await import('./src/feishu')
      ${script}
    `], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        LODESTAR_CONFIG: configFile,
        LODESTAR_DATA_DIR: dataDir,
        HTTP_PROXY: '', http_proxy: '', HTTPS_PROXY: '', https_proxy: '', ALL_PROXY: '', all_proxy: '',
        NO_PROXY: '*', no_proxy: '*',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    expect(code, stdout + stderr).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('readBoundChat reads the name and status, and confirms the bot is still in the group', async () => {
  await runIsolated(`
    const calls = []
    let chat = { code: 0, data: { name: 'foo', chat_status: 'normal' } }
    let members = { code: 0, data: { items: [{ member_id: 'ou_someone' }] } }
    feishu.client.im.chat.get = async args => { calls.push(['chat.get', args.path.chat_id]); return chat }
    feishu.client.im.chatMembers.get = async args => { calls.push(['chatMembers.get', args.path.chat_id, args.params]); return members }

    assert.deepEqual(await feishu.readBoundChat('oc_bound'), { name: 'foo', status: 'normal' })
    assert.deepEqual(calls, [['chat.get', 'oc_bound'], ['chatMembers.get', 'oc_bound', { member_id_type: 'open_id', page_size: 1 }]])

    // chat.get answers a caller outside the group with its name and status only; the member read is what fails.
    members = { code: 232011, msg: 'Operator can NOT be out of the chat.' }
    let error = await feishu.readBoundChat('oc_bound').then(() => null, error => error)
    assert.equal(error?.code, 232011)
    assert.ok(!String(error?.message).includes('oc_bound'))

    // A dissolved group is not asked for members.
    calls.length = 0
    chat = { code: 0, data: { name: 'foo', chat_status: 'dissolved' } }
    assert.deepEqual(await feishu.readBoundChat('oc_bound'), { name: 'foo', status: 'dissolved' })
    assert.deepEqual(calls, [['chat.get', 'oc_bound']])

    // Rejections keep their code for the caller to classify; a permanent one is not retried.
    calls.length = 0
    chat = { code: 232009, msg: 'Chat is dissolved.' }
    error = await feishu.readBoundChat('oc_bound').then(() => null, error => error)
    assert.equal(error?.code, 232009)
    assert.deepEqual(calls, [['chat.get', 'oc_bound']])
    assert.ok(!String(error?.message).includes('oc_bound'))

    // Fields Feishu did not return stay missing rather than guessed.
    chat = { code: 0, data: {} }
    members = { code: 0, data: { items: [] } }
    assert.deepEqual(await feishu.readBoundChat('oc_bound'), { name: null, status: null })
    await assert.rejects(feishu.readBoundChat(''), /without chat_id/)
  `)
})

describe('daemon wiring for same-name groups', () => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const source = ts.createSourceFile('daemon.ts', readFileSync(join(root, 'daemon.ts'), 'utf8'), ts.ScriptTarget.Latest, true)
  const calls: ts.CallExpression[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) calls.push(node)
    ts.forEachChild(node, visit)
  }
  visit(source)

  // daemon.ts boots the service on import, so its wiring is checked structurally.
  test('the runtime gets the live registry, the saved bindings, the live read and the chat queue', () => {
    const declaration = source.statements
      .flatMap(statement => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
      .find(candidate => ts.isIdentifier(candidate.name) && candidate.name.text === 'chatBinding')
    const call = declaration?.initializer as ts.CallExpression
    expect(call.expression.getText(source)).toBe('createChatBindingRuntime')
    expect(call.typeArguments?.map(type => type.getText(source))).toEqual(['Session'])
    const deps = call.arguments[0] as ts.ObjectLiteralExpression
    expect(Object.fromEntries(deps.properties.map(property => [
      property.name!.getText(source),
      ts.isPropertyAssignment(property) ? property.initializer.getText(source) : property.getText(source),
    ]))).toEqual({
      registry: 'sessions',
      boundChatIdForSession: 'feishu.boundChatIdForSession',
      bindSessionToChat: 'feishu.bindSessionToChat',
      readChat: 'feishu.readBoundChat',
      tempLeaseChatId: 'name => feishu.listTempSessionLeases().find(lease => lease.sessionName === name)?.chatId ?? null',
      runExclusive: 'runInChat',
      sendText: 'feishu.sendText',
      persistRecovery: '() => sessionRecovery.persist()',
      log: 'log',
      logError: 'logError',
    })
  })

  test('every group message passes the rule before a Session, activity or command exists', () => {
    const handler = source.statements.find((statement): statement is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === 'handleMessage')
    const statements = [...handler!.body!.statements]
    const at = (pattern: RegExp) => statements.findIndex(statement => pattern.test(statement.getText(source)))
    const guard = statements.findIndex(statement => ts.isIfStatement(statement)
      && /chatBinding\.admit\(/.test(statement.expression.getText(source)))
    expect(statements[guard]!.getText(source)).toBe(
      "if (!await chatBinding.admit(chatId, sessionName, message.message_type === 'text' ? String(contentObjForDebug.text ?? '') : '')) return",
    )
    expect(guard).toBeGreaterThan(at(/^const sessionName = feishu\.sanitizeSessionName\(groupName\)$/))
    for (const pattern of [/sessionFor\(/, /recordUserMessage\(/, /runCommand\(/, /downloadAttachment\(/, /acceptGroupMessage\(/]) {
      expect(at(pattern)).toBeGreaterThan(guard)
    }
    // Only the runtime writes the binding: no message rebinds a name directly any more.
    expect(calls.filter(call => /bindSessionToChat$/.test(call.expression.getText(source)))).toEqual([])
  })
})

describe('chat binding module', () => {
  test('imports only pure helpers', () => {
    const file = fileURLToPath(new URL('./chat-binding.ts', import.meta.url))
    const text = readFileSync(file, 'utf8')
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const imports = source.statements.filter(ts.isImportDeclaration)
      .filter(statement => !statement.importClause?.isTypeOnly)
      .map(statement => (statement.moduleSpecifier as ts.StringLiteral).text)
    expect(imports.sort()).toEqual(['./feishu-errors', './session-name'])
    expect(text).not.toMatch(/\bimport\s*\(|\brequire\s*\(/)
  })
})
