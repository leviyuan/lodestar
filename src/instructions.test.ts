import { describe, expect, test } from 'bun:test'
import { AGENT_PROVIDERS } from './agent-process'
import { channelInstructions } from './instructions'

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
- 以下消息要在末尾独占一行输出 \`[[notify: <15 字以内说明>]]\`，用户会立刻收到额外的通知：每次回答用户的提问，包括任务进行中插进来的提问；手上的工作全部完成（还在等后台任务不算）；有内容需要用户尽快查看或决定，或者比常规内容更重要
- Bash / shell 命令首行写 \`# desc: <一句中文说明>\`
- 所有飞书 / Lark 相关的内容由通道插件处理，除了以上约定，你不需要做任何额外的事情`)
    }
  })

  test('names a different question tool for every backend', () => {
    const lines = AGENT_PROVIDERS.map(provider => channelInstructions(provider).split('\n')[3])
    expect(new Set(lines).size).toBe(AGENT_PROVIDERS.length)
    for (const line of lines) expect(line).toStartWith('- 当你有问题需要澄清时，使用 ')
  })
})
