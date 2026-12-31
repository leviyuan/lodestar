import type { AgentProvider } from './agent-process'
import type { AgentRunOwner } from './agent-run-types'
import type { Session } from './session'
import type { GroupTpm } from './token-stats/group'

export interface AgentExecutionContext {
  owner: AgentRunOwner
  codexAccountId?: string
  sessionInstructions?: (provider: AgentProvider) => string
  /** 会话归属的委派沿用根会话的用量登记，独立项目调用没有此入口。 */
  rememberUsage?: GroupTpm['remember']
}

export type AgentPrincipal =
  | { kind: 'session'; session: Session; depth: -1 }
  | { kind: 'project'; context: AgentExecutionContext; depth: -1 }
  | { kind: 'worker'; context: AgentExecutionContext; runId: string; identityId: string; depth: number }

export function agentPrincipalContext(principal: AgentPrincipal): AgentExecutionContext {
  if (principal.kind !== 'session') return principal.context
  const session = principal.session
  return {
    owner: { kind: 'session', name: session.sessionName, chatId: session.chatId, workDir: session.workDir },
    codexAccountId: session.codexAccountId(),
    sessionInstructions: provider => session.delegatedAgentDeveloperInstructions(provider),
    rememberUsage: session.opts?.groupTpm?.remember,
  }
}
