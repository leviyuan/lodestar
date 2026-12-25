import type { AgentProvider } from './agent-process'

/** 各后端的提问工具名不同，只有这一条按后端区分。 */
const QUESTION_INSTRUCTIONS: Record<AgentProvider, string> = {
  codex: '- 当你有问题需要澄清时，使用 request_user_input 工具向用户提问；不要把多选题写成文本',
  claude: '- 当你有问题需要澄清时，使用 Claude Code 自带的 AskUserQuestion 工具向用户提问',
  dsh: '- 当你有问题需要澄清时，使用 ask_user_question 工具向用户提问；不要把多选题写成文本',
  agy: '- 当你有问题需要澄清时，使用 ask_question 工具向用户提问；不要把多选题写成文本',
}

/** 附在任务进行中追加的消息后面。只写在系统提示词里时，模型多半把插进来的提问留到最后总结里答，通知也就迟了。 */
export const STEERING_NOTE = '（用户在任务进行中发来了这条消息：如果是提问，就先回答，并在这条回答末尾输出通知标签，不要留到最后总结）'

export function withSteeringNote(text: string): string {
  // 斜杠命令后面的文字会被当成参数，不附提示。
  return text.startsWith('/') ? text : `${text}\n\n${STEERING_NOTE}`
}

/** 续接列表显示用户输入时去掉附加的提示。原生记录会把换行并成空格，也可能截掉后半句，所以只认开头。 */
export function withoutSteeringNote(text: string): string {
  const start = text.indexOf(STEERING_NOTE.slice(0, STEERING_NOTE.indexOf('：')))
  return start < 0 ? text : text.slice(0, start).trimEnd()
}

/** The same channel contract applies to every backend and delivery mode; only the question tool is named per backend. */
export function channelInstructions(provider: AgentProvider): string {
  return [
    '你现在通过飞书 / Lark 通道插件与用户协作，需要遵守以下约定',
    '- 收到的消息中，`[file: /abs/path]` 表示附件，有需要可以直接读取',
    '- 需要交付文件时，检查文件后独占一行输出 `[[send: /实际绝对路径]]`',
    QUESTION_INSTRUCTIONS[provider],
    '- 以下消息要在末尾独占一行输出 `[[notify: <15 字以内说明>]]`，用户会立刻收到额外的通知：每次回答用户的提问，包括任务进行中插进来的提问；手上的工作全部完成（还在等后台任务不算）；有内容需要用户尽快查看或决定，或者比常规内容更重要',
    '- Bash / shell 命令首行写 `# desc: <一句中文说明>`',
    '- 所有飞书 / Lark 相关的内容由通道插件处理，除了以上约定，你不需要做任何额外的事情',
  ].join('\n')
}
