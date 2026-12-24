import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { projectProfiles, resetFeishuMock, sentRawTexts } from './feishu-test-mock'
import * as btwNote from './btw-note'
import { setAutoBtw } from './auto-btw'
import { INTERNAL_REQUESTER } from './requester-tenant'

// feishu-test-mock 必须先注册，Session 才会拿到共享的 Feishu 替身。
const { Session } = await import('./session')
const { pendingSourceCommands } = await import('./session-commands')

const NAME = 'auto-btw-project'
let createCalls: any[] = []
let session: InstanceType<typeof Session>
let ownInputs: unknown[][] = []

beforeEach(() => {
  resetFeishuMock()
  projectProfiles.set(NAME, { cwd: '/workspace/auto-btw' })
  createCalls = []
  ownInputs = []
  session = new Session(NAME, 'oc_auto', { onCreateTempSession: async input => { createCalls.push(input); return { ok: true } } })
  session.onUserMessage = async (...args: unknown[]) => { ownInputs.push(args) }
})
afterEach(() => { setAutoBtw(NAME, false); session.dispose() })

const settled = () => Promise.all(pendingSourceCommands().map(work => work.catch(() => {})))

test('关着时消息交给本群的 Agent；打开后另开群处理，不占本群的队列', async () => {
  await session.acceptGroupMessage('', ['/tmp/a.png'], 'ou_1', ['om_1'], INTERNAL_REQUESTER)
  await session.acceptGroupMessage('合并的消息', [], 'ou_1', ['om_2', 'om_3'])
  expect(ownInputs).toEqual([['(empty)', ['/tmp/a.png'], 'ou_1', 'om_1'], ['合并的消息', [], 'ou_1', 'om_3']])

  let finishNaming!: (note: string) => void
  const suggest = spyOn(btwNote, 'suggestBtwNote').mockImplementation(() => new Promise(resolve => { finishNaming = resolve }))
  try {
    expect(await session.runCommand('btw on', 'ou_1')).toBe(true)
    // 起名还没结束就返回：本群照常处理后面的消息和命令。
    await session.acceptGroupMessage('删旧日志', [], 'ou_1', ['om_4'], INTERNAL_REQUESTER)
    while (!finishNaming) await Bun.sleep(1)
    expect(createCalls).toEqual([])
    finishNaming('清理日志')
    await settled()
    expect(createCalls.map(call => [call.chatName, call.firstMessage])).toEqual([
      [`${NAME}*清理日志`, { text: '删旧日志', files: [], messageIds: ['om_4'] }]])
    expect(ownInputs).toHaveLength(2)

    expect(await session.runCommand('btw off', 'ou_1')).toBe(true)
    await session.acceptGroupMessage('回到本群', [], 'ou_1', ['om_5'])
    expect(ownInputs.at(-1)).toEqual(['回到本群', [], 'ou_1', 'om_5'])
  } finally { suggest.mockRestore() }
})

test('开群途中出错时在本群说明', async () => {
  setAutoBtw(NAME, true)
  session.opts.onCreateTempSession = async () => { throw new Error('daemon 正在停机') }
  const suggest = spyOn(btwNote, 'suggestBtwNote').mockResolvedValue('清理日志')
  try {
    await session.acceptGroupMessage('删旧日志', [], 'ou_1', ['om_1'])
    await settled()
    expect(sentRawTexts).toEqual(['❌ 自动 BTW 失败：daemon 正在停机'])
  } finally { suggest.mockRestore() }
})

// 停机信号不可撤销，放在独立进程里测。
test('停机时放弃正在起的名字，卡片说明消息没有处理，不再开群', () => {
  const result = Bun.spawnSync([process.execPath, '--preload', './src/test-preload.ts', '-e', `
    const { spyOn } = await import('bun:test')
    const { updatedCards } = await import('./src/feishu-test-mock')
    const btwNote = await import('./src/btw-note')
    const { runAutoBtw, stopAutoBtw } = await import('./src/session-temp')
    spyOn(btwNote, 'suggestBtwNote').mockImplementation((_routing, _text, cancel) => new Promise((_resolve, reject) => {
      cancel.addEventListener('abort', () => reject(cancel.reason))
    }))
    let created = 0
    const session = { sessionName: 'project', chatId: 'oc_1', workDir: '/w', backendLabel: () => 'Codex', conversationRouting: () => ({}),
      opts: { onCreateTempSession: async () => { created++; return { ok: true } } } }
    const run = runAutoBtw(session, { text: '删旧日志', files: [], messageIds: ['om_1'] }, 'ou_1')
    setTimeout(stopAutoBtw, 20)
    await run
    console.log(JSON.stringify({ created, card: updatedCards.map(([, card]) => card.body.elements[0].content) }))
  `], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: 'test' }, stdout: 'pipe', stderr: 'pipe' })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const { created, card } = JSON.parse(result.stdout.toString().trim().split('\n').at(-1)!)
  expect(created).toBe(0)
  expect(card).toEqual(['**操作失败**\n🚩 `删旧日志`\nLodestar 正在重启，这条消息还没有处理，请稍后重发。'])
})
