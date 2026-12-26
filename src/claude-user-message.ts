import { z } from 'zod'
import type { loadClaudeSdk } from './agent-updates'

const SERVER = 'lodestar'
const TOOL = 'send_to_user'

/** Opus 5.5、Sonnet 5.5、Fable 5 起，写在两次工具调用之间的话稍长就不再按原文返回：服务端改写成一两句摘要，里面的标签
 * 也随之丢失。工具参数不会被改写，所以主会话用 Claude 模型时给它这个工具，要用户原样看到的话由它发。 */
export const USER_MESSAGE_TOOL = `mcp__${SERVER}__${TOOL}`

const DESCRIPTION = '把一段话原样显示给用户。后面还要继续调用工具时，用户需要一字不差看到的内容用它发：'
  + '回答任务中途插进来的提问、具体的数值或代码、带 `[[notice: …]]` 或 `[[send: …]]` 标签的消息。'
  + '平常的进度说明和任务结束时的回复照常直接写，不用它；子 Agent 不要用。'

/** 内容在 `ClaudeAgentProcess` 收到工具调用时就写进卡片，这里只回执。 */
export function userMessageServer(sdk: Awaited<ReturnType<typeof loadClaudeSdk>>) {
  return {
    [SERVER]: sdk.createSdkMcpServer({
      name: SERVER,
      alwaysLoad: true,
      tools: [sdk.tool(TOOL, DESCRIPTION, { text: z.string().describe('要显示的内容，支持 Markdown；标签照常独占一行') },
        async () => ({ content: [{ type: 'text', text: '已显示给用户' }] }))],
    }),
  }
}

/** 响应被截断时，没写完的那段由服务端换成这句固定的话，不是模型说的。 */
const INTERRUPTED_UPDATE = 'This part of the response was interrupted before it finished.'

/** 认出改写后的摘要：请求的 display 为 `updates`（CLI 默认）时，思考块不带正文，有字的 thinking 块就是模型写给
 * 用户的进度。第三方模型不认 display，thinking 里是完整的思考过程、从来没有空块，所以只认 Claude 模型，
 * 并且要先见过它的空思考块。 */
export class ProgressUpdates {
  private thinkingHidden = false

  read(raw: any, block: any): string | null {
    if (block.type !== 'thinking' || raw.thinking_display !== 'updates' || !/claude/i.test(raw.message?.model ?? '')) return null
    const text = typeof block.thinking === 'string' ? block.thinking.trim() : ''
    if (!text) { this.thinkingHidden = true; return null }
    return this.thinkingHidden && text !== INTERRUPTED_UPDATE ? text : null
  }
}
