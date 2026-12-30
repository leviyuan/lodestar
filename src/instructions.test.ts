import { describe, expect, test } from 'bun:test'
import { AGENT_PROVIDERS } from './agent-process'
import { USER_MESSAGE_TOOL } from './claude-user-message'
import { channelInstructions, STEERING_NOTE, withoutSteeringNote, withSteeringNote } from './instructions'

const QUESTION_LINES = {
  codex: '- 当你有问题需要澄清时，使用 request_user_input 工具向用户提问；不要把多选题写成文本',
  claude: '- 当你有问题需要澄清时，使用 Claude Code 自带的 AskUserQuestion 工具向用户提问',
  dsh: '- 当你有问题需要澄清时，使用 ask_user_question 工具向用户提问；不要把多选题写成文本',
  agy: '- 当你有问题需要澄清时，使用 ask_question 工具向用户提问；不要把多选题写成文本',
} as const

describe('channel instructions', () => {
  test('uses the approved Chinese wording verbatim with each backend\'s question tool', () => {
    for (const provider of AGENT_PROVIDERS) {
      expect(channelInstructions(provider)).toBe(`你现在通过飞书 / Lark 通道插件与用户协作，需要遵守以下约定
- 收到的消息中，\`[file: /abs/path]\` 表示附件，有需要可以直接读取
- 需要交付文件时，检查文件后独占一行输出 \`[[send: /实际绝对路径]]\`
${QUESTION_LINES[provider]}
- 以下消息要在末尾独占一行输出 \`[[notice: <20 字左右说明>]]\`，用户会立刻收到额外的通知：每次回答用户的提问，包括任务进行中插进来的提问；手上的工作全部完成（还在等后台任务不算）；有内容需要用户尽快查看或决定，或者比常规内容更重要
- Bash / shell 命令首行写 \`# desc: <一句中文说明>\`${provider === 'codex' ? '\n- 派发原生子代理任务时，请让子代理在第一条进度消息首行写「任务：<一句简短的中文任务说明>」，供任务卡展示。说明只写工作目标，不含凭据和私密内容。' : ''}
- 所有飞书 / Lark 相关的内容由通道插件处理，除了以上约定，你不需要做任何额外的事情`)
    }
  })

  test('Claude models get one more line about messages in the middle of a task', () => {
    const plain = channelInstructions('claude').split('\n')
    const lines = channelInstructions('claude', USER_MESSAGE_TOOL).split('\n')
    expect(lines.filter(line => !plain.includes(line))).toEqual([
      '- 任务还没结束、后面还要继续调用工具时，回答用户插进来的提问，或发带 `[[notice: …]]`、`[[send: …]]` 的消息，都用 `mcp__lodestar__send_to_user` 工具：直接写在两次工具调用之间的话，稍长就会被改写成摘要，标签也会丢。任务结束时的回复照常直接写',
    ])
    expect(lines.filter(line => plain.includes(line))).toEqual(plain)
  })

  test('the note on a mid-task message names the tool only when the process has it', () => {
    expect(STEERING_NOTE).toBe('（用户在任务进行中发来了这条消息：如果是提问，就先回答，并在这条回答末尾输出通知标签，不要留到最后总结）')
    expect(withSteeringNote('端口是多少？')).toBe(`端口是多少？\n\n${STEERING_NOTE}`)
    expect(withSteeringNote('端口是多少？', null)).toBe(`端口是多少？\n\n${STEERING_NOTE}`)
    const noted = withSteeringNote('端口是多少？', USER_MESSAGE_TOOL)
    expect(noted).toBe('端口是多少？\n\n（用户在任务进行中发来了这条消息：如果是提问，就先用 mcp__lodestar__send_to_user 工具回答，并在这条回答末尾输出通知标签，不要留到最后总结）')
    expect(withoutSteeringNote(noted)).toBe('端口是多少？')
    expect(withoutSteeringNote(withSteeringNote('端口是多少？'))).toBe('端口是多少？')
    expect(withSteeringNote('/compact', USER_MESSAGE_TOOL)).toBe('/compact')
  })

  test('names a different question tool for every backend', () => {
    const lines = AGENT_PROVIDERS.map(provider => channelInstructions(provider).split('\n')[3])
    expect(new Set(lines).size).toBe(AGENT_PROVIDERS.length)
    for (const line of lines) expect(line).toStartWith('- 当你有问题需要澄清时，使用 ')
  })
})
