import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as agentUpdates from './agent-updates'
import { ClaudeAgentProcess } from './claude-agent-process'
import { runsClaudeModel } from './claude-models'
import { USER_MESSAGE_TOOL } from './claude-user-message'

function recorder(opts: Record<string, unknown> = {}) {
  const proc = new ClaudeAgentProcess({ workDir: '/tmp', effort: 'high', ...opts }) as any
  const events: unknown[] = []
  for (const name of ['assistant_text', 'assistant_block_stop', 'tool_use', 'tool_result']) {
    proc.on(name, (event: any) => events.push(name === 'assistant_text' ? event.text : name === 'assistant_block_stop' ? '完' : [name, event.name ?? event.content]))
  }
  let n = 0
  /** 与 SDK 一致：同一条回复的每个内容块各到一次，思考块外层带请求用的 display。 */
  const block = (model: string, content: Record<string, unknown>, outer: Record<string, unknown> = {}) => proc.handleMessage({
    type: 'assistant', uuid: `m${++n}`, parent_tool_use_id: null,
    ...(content.type === 'thinking' ? { thinking_display: 'updates' } : {}), ...outer, message: { model, content: [content] },
  })
  const think = (thinking: string) => ({ type: 'thinking', thinking, signature: 'sig' })
  return { proc, events, block, think }
}

describe('Claude messages written between tool calls', () => {
  test('a rewritten progress update reaches the card as text, the hidden reasoning does not', () => {
    const { events, block, think } = recorder()
    block('claude-opus-5-6', think(''))
    block('claude-opus-5-6', think('登录模块已改完，接着跑测试。\n\n'))
    block('claude-opus-5-6', { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'true' } })
    // 同一进程里后来的回复可以不带思考块，直接是进度更新。
    block('claude-opus-5-6', think('测试过了。'))
    block('claude-opus-5-6', { type: 'text', text: '全部完成。' })
    expect(events).toEqual(['登录模块已改完，接着跑测试。', '完', ['tool_use', 'Bash'], '测试过了。', '完', '全部完成。', '完'])
  })

  test('full reasoning from other models and other display modes stays hidden', () => {
    const { events, block, think } = recorder()
    // 第三方模型不认 display，SDK 照样标 updates，而 thinking 里是完整的思考过程。
    block('GLM-5.3-Flash', think('用户想要……我先看看文件。'))
    block('deepseek-v4', think(''))
    block('deepseek-v4', think('先想一下。'))
    // 中转站上的 Claude 也可能返回思考内容：没见过它的空思考块之前不当进度更新。
    block('anthropic/claude-opus-4.6', think('Let me think about it.'))
    block('claude-opus-5-6', think(''))
    block('claude-opus-5-6', think('思考摘要'), { thinking_display: 'summarized' })
    block('claude-opus-5-6', think('思考摘要'), { thinking_display: undefined })
    block('claude-opus-5-6', think('This part of the response was interrupted before it finished.'))
    expect(events).toEqual([])
  })

  test('send_to_user shows its text verbatim and leaves no tool panel', () => {
    const { proc, events, block } = recorder({ userMessageTool: true })
    const text = '7 个 ls-* 是上次排查留下的临时目录，删掉不影响任何功能。\n\n[[notice: 可以放心删]]'
    const call = { type: 'tool_use', id: 'say1', name: USER_MESSAGE_TOOL, input: { text } }
    block('claude-opus-5-6', call)
    block('claude-opus-5-6', call)
    proc.handleMessage({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'say1', content: '已显示给用户' }] } })
    // 参数不对时由工具报错给模型，卡片上什么都不出现。
    block('claude-opus-5-6', { type: 'tool_use', id: 'say2', name: USER_MESSAGE_TOOL, input: {} })
    expect(events).toEqual([text, '完'])
    expect(proc.userMessageTool).toBe(USER_MESSAGE_TOOL)
    expect(recorder().proc.userMessageTool).toBeNull()
  })
})

describe('the send_to_user tool at launch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-user-message-'))
  afterEach(() => rmSync(join(dir, '.mcp.json'), { force: true }))

  async function launched(opts: Record<string, unknown>): Promise<any> {
    let options: any
    const spy = spyOn(agentUpdates, 'loadClaudeSdk').mockResolvedValue({
      tool: (name: string, description: string, inputSchema: unknown, handler: unknown) => ({ name, description, inputSchema, handler }),
      createSdkMcpServer: (server: unknown) => ({ type: 'sdk', server }),
      query: (args: any) => {
        options = args.options
        const ended = Promise.withResolvers<void>()
        return { close: () => ended.resolve(), async *[Symbol.asyncIterator]() { await ended.promise } }
      },
    } as any)
    const proc = new ClaudeAgentProcess({ workDir: dir, effort: 'high', ...opts,
      transformEnv: (env: Record<string, string | undefined>) => ({ ...env, CLAUDE_CONFIG_DIR: dir }) } as any)
    try { await proc.initializationPromise() } finally { await proc.kill(); spy.mockRestore() }
    return options
  }

  test('is declared upfront next to the project servers, and only when asked for', async () => {
    expect((await launched({})).mcpServers).toBeUndefined()
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { project: { command: '/bin/true' } } }))
    expect(Object.keys((await launched({})).mcpServers)).toEqual(['project'])
    const { mcpServers } = await launched({ userMessageTool: true })
    expect(Object.keys(mcpServers)).toEqual(['project', 'lodestar'])
    const { name, alwaysLoad, tools } = mcpServers.lodestar.server
    expect([name, alwaysLoad, tools.length]).toEqual(['lodestar', true, 1])
    expect(`mcp__${name}__${tools[0].name}`).toBe(USER_MESSAGE_TOOL)
    expect(await tools[0].handler({ text: '你好' })).toEqual({ content: [{ type: 'text', text: '已显示给用户' }] })
    expect(tools[0].inputSchema.text.safeParse('你好').success).toBe(true)
  })

  test('goes to Claude models only, whatever source serves them', () => {
    expect(runsClaudeModel('claude-subscription', 'opus')).toBe(true)
    expect(runsClaudeModel('claude-subscription', undefined)).toBe(true)
    expect(runsClaudeModel('reclaude', 'claude:fable')).toBe(true)
    expect(runsClaudeModel('openrouter', 'anthropic/claude-opus-5.6')).toBe(true)
    expect(runsClaudeModel('relay', 'claude:claude-sonnet-5-6')).toBe(true)
    expect(runsClaudeModel('glm', 'GLM-5.3-Flash')).toBe(false)
    // `claude:` 只是本机选择的前缀，不代表模型是 Claude。
    expect(runsClaudeModel('glm', 'claude:GLM-5.3-Flash')).toBe(false)
  })
})
