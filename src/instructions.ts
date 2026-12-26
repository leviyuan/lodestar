import type { AgentProvider } from './agent-process'

/** 各后端的提问工具名不同，只有这一条按后端区分。 */
const QUESTION_INSTRUCTIONS: Record<AgentProvider, string> = {
  codex: '- 当你有问题需要澄清时，使用 request_user_input 工具向用户提问；不要把多选题写成文本',
  claude: '- 当你有问题需要澄清时，使用 Claude Code 自带的 AskUserQuestion 工具向用户提问',
  dsh: '- 当你有问题需要澄清时，使用 ask_user_question 工具向用户提问；不要把多选题写成文本',
  agy: '- 当你有问题需要澄清时，使用 ask_question 工具向用户提问；不要把多选题写成文本',
}

/** 附在任务进行中追加的消息后面。只写在系统提示词里时，模型多半把插进来的提问留到最后总结里答，通知也就迟了。 */
const steeringNote = (answer: string): string =>
  `（用户在任务进行中发来了这条消息：如果是提问，就先${answer}，并在这条回答末尾输出通知标签，不要留到最后总结）`
export const STEERING_NOTE = steeringNote('回答')

/** `userMessageTool`：这个进程给了模型原样发话的工具（`AgentProcess.userMessageTool`），回答就由它发。 */
export function withSteeringNote(text: string, userMessageTool?: string | null): string {
  // 斜杠命令后面的文字会被当成参数，不附提示。
  if (text.startsWith('/')) return text
  return `${text}\n\n${userMessageTool ? steeringNote(`用 ${userMessageTool} 工具回答`) : STEERING_NOTE}`
}

/** 续接列表显示用户输入时去掉附加的提示。原生记录会把换行并成空格，也可能截掉后半句，所以只认开头。 */
export function withoutSteeringNote(text: string): string {
  const start = text.indexOf(STEERING_NOTE.slice(0, STEERING_NOTE.indexOf('：')))
  return start < 0 ? text : text.slice(0, start).trimEnd()
}

/** The same channel contract applies to every backend and delivery mode; only the question tool is named per backend,
 * and Claude models get one more line for the tool that carries mid-task messages verbatim. */
export function channelInstructions(provider: AgentProvider, userMessageTool?: string | null): string {
  return [
    '你现在通过飞书 / Lark 通道插件与用户协作，需要遵守以下约定',
    '- 收到的消息中，`[file: /abs/path]` 表示附件，有需要可以直接读取',
    '- 需要交付文件时，检查文件后独占一行输出 `[[send: /实际绝对路径]]`',
    QUESTION_INSTRUCTIONS[provider],
    '- 以下消息要在末尾独占一行输出 `[[notice: <20 字左右说明>]]`，用户会立刻收到额外的通知：每次回答用户的提问，包括任务进行中插进来的提问；手上的工作全部完成（还在等后台任务不算）；有内容需要用户尽快查看或决定，或者比常规内容更重要',
    ...(userMessageTool ? [`- 任务还没结束、后面还要继续调用工具时，回答用户插进来的提问，或发带 \`[[notice: …]]\`、\`[[send: …]]\` 的消息，都用 \`${userMessageTool}\` 工具：直接写在两次工具调用之间的话，稍长就会被改写成摘要，标签也会丢。任务结束时的回复照常直接写`] : []),
    '- Bash / shell 命令首行写 `# desc: <一句中文说明>`',
    '- 所有飞书 / Lark 相关的内容由通道插件处理，除了以上约定，你不需要做任何额外的事情',
  ].join('\n')
}
