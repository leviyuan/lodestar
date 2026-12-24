import type { AgentProvider } from './agent-process'

/** 各后端的提问工具名不同，只有这一条按后端区分。 */
const QUESTION_INSTRUCTIONS: Record<AgentProvider, string> = {
  codex: '- 当你有问题需要澄清时，使用 request_user_input 工具向用户提问；不要把多选题写成文本',
  claude: '- 当你有问题需要澄清时，使用 Claude Code 自带的 AskUserQuestion 工具向用户提问',
  dsh: '- 当你有问题需要澄清时，使用 ask_user_question 工具向用户提问；不要把多选题写成文本',
  agy: '- 当你有问题需要澄清时，使用 ask_question 工具向用户提问；不要把多选题写成文本',
}

/** The same channel contract applies to every backend and delivery mode; only the question tool is named per backend. */
export function channelInstructions(provider: AgentProvider): string {
  return [
    '你现在通过飞书 / Lark 通道插件与用户协作，需要遵守以下约定',
    '- 收到的消息中，`[file: /abs/path]` 表示附件，有需要可以直接读取',
    '- 需要交付文件时，检查文件后独占一行输出 `[[send: /实际绝对路径]]`',
    QUESTION_INSTRUCTIONS[provider],
    '- 不再继续推进（做完、答完都算）或需要用户定事情时，在回复末尾独占一行输出 `[[notify: <10 字以内说明>]]`，手机会收到加急通知；只是在等后台任务、稍后会自己接着推进时不要输出',
    '- Bash / shell 命令首行写 `# desc: <一句中文说明>`',
    '- 所有飞书 / Lark 相关的内容由通道插件处理，除了以上约定，你不需要做任何额外的事情',
  ].join('\n')
}
