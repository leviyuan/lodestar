import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Session } from './session'
import type { AgentService, AgentPrincipal } from './agent-service'
import { agentPrincipalContext } from './agent-context'
import { agentOwnerKey, agentRunOwner, PROJECT_AGENT_INPUT_ERROR } from './agent-run-types'
import { getAgentSkillIdentityCatalog, type AgentIdentityCatalog } from './agent-identities'
import {
  parseAgentAnswerRequest,
  parseAgentFollowUpRequest,
  parseAgentRunRequest,
  type AgentRunSnapshot,
} from './agent-run-types'
import { assertRelayCodexProviderAvailable, configureRelay, RELAY_SITE_ID, reloadRelays, testRelay, type RelayReloadEntry } from './relay-config'
import type { RelayConfig } from './config'
import { agentVisibleText } from './agent-visible-text'

export { agentVisibleText } from './agent-visible-text'

export interface AgentApiContext {
  service: AgentService
  authorizeSession(capability: string): Session | null
  authorizeProject?(capability: string, project: string): AgentPrincipal | null
}

export async function handleAgentRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  context: AgentApiContext,
): Promise<boolean> {
  if (url.pathname !== '/agents' && !url.pathname.startsWith('/agents/')) return false
  const send = (status: number, value: object): true => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(value))
    return true
  }
  const capability = bearerToken(req.headers.authorization)
  if (!capability) return send(401, { error: 'missing bearer capability' })
  const projects = url.searchParams.getAll('project')
  const authorize = (): AgentPrincipal | null => projects.length
    ? context.authorizeProject?.(capability, projects[0]) ?? null
    : authorizePrincipal(context, capability)
  let principal: AgentPrincipal | null
  try {
    if (projects.length > 1 || (projects.length && !projects[0].trim())) return send(400, { error: 'invalid project selector' })
    principal = authorize()
  } catch (error) { return send(409, { error: messageOf(error) }) }
  if (!principal) return send(403, { error: 'invalid or stale agent capability' })
  // 鉴权发生在读请求体之前。读请求体和中转站外部探测期间会话可能已 stop/kill/restart（吊销 capability、
  // 取消代次前进）：有副作用的操作前按同一口径重新核对，已失效以 403 拒绝，不沿用旧身份。
  const authorized = principal
  const epoch = context.service.cancellationEpochFor(authorized)
  const assertStillAuthorized = (): void => {
    let current: AgentPrincipal | null = null
    try { current = authorize() } catch {}
    if (!current || !samePrincipal(current, authorized) || context.service.cancellationEpochFor(current) !== epoch) {
      throw new StaleCapabilityError()
    }
  }
  const readBody = async (): Promise<unknown> => {
    const body = await readJsonBody(req)
    assertStillAuthorized()
    return body
  }
  const fail = (error: unknown): true => send(error instanceof StaleCapabilityError ? 403 : 409, { error: messageOf(error) })

  // Relay maintenance is allowed only from a session-bound Agent capability;
  // project workers must not mutate the daemon's global configuration.
  if (url.pathname.startsWith('/agents/relays/')) {
    try {
      if (principal.kind !== 'session' && agentPrincipalContext(principal).owner.kind !== 'session') {
        return send(403, { error: 'relay configuration requires a session-bound Agent capability' })
      }
      if (req.method === 'POST' && url.pathname === '/agents/relays/test') {
        const input = parseRelayRequest(await readBody())
        // Same refusal as configure, before the endpoint is probed.
        assertRelayCodexProviderAvailable(input.siteId, input.config.protocol)
        const tested = await testRelay(input.config)
        assertStillAuthorized()
        return send(200, { ok: true, site_id: input.siteId, protocol: tested.protocol,
          base_url: tested.base_url, models: tested.models.map(model => ({ id: model.id, display: model.display,
            ...(model.efforts ? { efforts: model.efforts } : {}), ...(model.defaultEffort ? { default_effort: model.defaultEffort } : {}) })) })
      }
      if (req.method === 'POST' && url.pathname === '/agents/relays/configure') {
        const input = parseRelayRequest(await readBody())
        await configureRelay(input.siteId, input.config, assertStillAuthorized)
        return send(200, { ok: true, site_id: input.siteId, sources: visibleSources(await reloadRelays(input.siteId)) })
      }
      if (req.method === 'POST' && url.pathname === '/agents/relays/reload') {
        const body = await readBody()
        const siteId = body && typeof body === 'object' && !Array.isArray(body)
          && typeof (body as Record<string, unknown>).site_id === 'string'
          ? String((body as Record<string, unknown>).site_id).trim() : undefined
        return send(200, { ok: true, sources: visibleSources(await reloadRelays(siteId || undefined)) })
      }
    } catch (error) {
      return fail(error)
    }
    return send(405, { error: 'unsupported relay endpoint' })
  }

  if (req.method === 'GET' && url.pathname === '/agents/identities') {
    try {
      return send(200, serializeCatalog(await getAgentSkillIdentityCatalog(agentPrincipalContext(principal).codexAccountId)))
    } catch (error) {
      return send(409, { error: messageOf(error) })
    }
  }
  if (req.method === 'POST' && url.pathname === '/agents/runs') {
    try {
      const run = await context.service.startRun(principal, parseAgentRunRequest(await readBody()))
      return send(202, serializeRun(run))
    } catch (error) {
      return fail(error)
    }
  }
  const match = url.pathname.match(/^\/agents\/runs\/([^/]+)(?:\/(follow-up|answer))?$/)
  if (!match) return send(405, { error: 'unsupported agent endpoint' })
  const runId = decodeRunId(match[1])
  if (!runId) return send(400, { error: 'invalid agent run id encoding' })
  const action = match[2]
  try {
    if (!action && req.method === 'GET') {
      return send(200, serializeRun(context.service.getRun(principal, runId)))
    }
    if (!action && req.method === 'DELETE') {
      const cancelled = await context.service.cancelRun(principal, runId, 'cancelled by agent client')
      return send(cancelled ? 200 : 409, cancelled
        ? { ok: true, run_id: runId }
        : { error: 'agent run is already terminal', run_id: runId })
    }
    if (action === 'follow-up' && req.method === 'POST') {
      const run = await context.service.followUp(principal, runId, parseAgentFollowUpRequest(await readBody()))
      return send(202, serializeRun(run))
    }
    if (action === 'answer' && req.method === 'POST') {
      if (agentPrincipalContext(principal).owner.kind === 'project') return send(409, { error: PROJECT_AGENT_INPUT_ERROR })
      const run = await context.service.answer(principal, runId, parseAgentAnswerRequest(await readBody()))
      return send(200, serializeRun(run))
    }
  } catch (error) {
    return fail(error)
  }
  return send(405, { error: 'unsupported agent endpoint' })
}

class StaleCapabilityError extends Error {
  constructor() { super('agent capability was revoked or its session was stopped while the request was in flight') }
}

/** 同一 capability 重新鉴权须得到同一身份：同一会话、同一 worker（run 与身份）或同一项目归属。 */
function samePrincipal(a: AgentPrincipal, b: AgentPrincipal): boolean {
  if (a.kind === 'session') return b.kind === 'session' && a.session === b.session
  if (b.kind === 'session' || a.kind !== b.kind) return false
  if (agentOwnerKey(a.context.owner) !== agentOwnerKey(b.context.owner)) return false
  return a.kind !== 'worker' || (b.kind === 'worker' && a.runId === b.runId && a.identityId === b.identityId)
}

function parseRelayRequest(value: unknown): { siteId: string; config: RelayConfig } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('relay request must be an object')
  const body = value as Record<string, unknown>
  const siteId = typeof body.site_id === 'string' ? body.site_id.trim() : ''
  const protocol = typeof body.protocol === 'string' ? body.protocol.trim().toLowerCase() : ''
  const baseUrl = typeof body.base_url === 'string' ? body.base_url.trim() : ''
  // A pasted key often carries a trailing newline; only the key itself is tested and saved.
  const apiKey = typeof body.api_key === 'string' ? body.api_key.trim() : ''
  if (!siteId || !RELAY_SITE_ID.test(siteId)) {
    throw new Error('invalid relay site_id: use lowercase letters, digits, "_", "-" or "." (Codex provider ids are lowercase)')
  }
  if (protocol !== 'anthropic' && protocol !== 'openai') throw new Error('relay protocol must be anthropic or openai')
  if (!baseUrl || !apiKey) throw new Error('relay base_url and api_key are required')
  const balanceScript = typeof body.balance_script === 'string' ? body.balance_script.trim() : undefined
  const display = typeof body.display === 'string' ? body.display.trim() : undefined
  return { siteId, config: { protocol, base_url: baseUrl, api_key: apiKey,
    ...(display ? { display } : {}), ...(balanceScript ? { balance_script: balanceScript } : {}) } }
}

/** 来源目录错误可能带宿主路径与上游原文（如 DSH 视图的运行时报错），与其他 `/agents` 诊断同一口径脱敏。 */
function visibleSources(sources: RelayReloadEntry[]): RelayReloadEntry[] {
  return sources.map(source => source.error === undefined ? source : { ...source, error: agentVisibleText(source.error) })
}

function authorizePrincipal(context: AgentApiContext, capability: string): AgentPrincipal | null {
  const session = context.authorizeSession(capability)
  if (session) return context.service.rootPrincipal(session)
  return context.service.principalForCapability(capability)
}

function decodeRunId(value: string): string | null {
  try { return decodeURIComponent(value) }
  catch { return null }
}

function bearerToken(header: string | undefined): string {
  return header?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? ''
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  let raw = ''
  req.setEncoding('utf8')
  for await (const chunk of req) raw += chunk
  try { return JSON.parse(raw || '{}') }
  catch { throw new Error('bad json') }
}

function serializeCatalog(catalog: AgentIdentityCatalog): object {
  return {
    catalog_generation: catalog.catalogGeneration,
    identities: catalog.identities.map(identity => ({
      id: identity.id,
      display_name: identity.displayName,
      token_source_id: identity.tokenSourceId,
      token_source_display: identity.tokenSourceDisplay,
      provider: identity.provider,
      model: identity.model,
      model_display: identity.modelDisplay,
      default_effort: identity.defaultEffort,
      supported_efforts: identity.supportedEfforts,
      source_default: identity.sourceDefault,
      status: identity.status,
      ...(identity.reason === undefined ? {} : { reason: agentVisibleText(identity.reason) }),
    })),
    source_failures: catalog.sourceFailures.map(failure => ({
      token_source_id: failure.tokenSourceId,
      display: failure.display,
      status: failure.status,
      reason: agentVisibleText(failure.reason),
    })),
  }
}

function serializeRun(run: AgentRunSnapshot): object {
  return {
    run_id: run.runId,
    binding: agentRunOwner(run).kind,
    ...(agentRunOwner(run).kind === 'project' ? { project: agentRunOwner(run).name } : {}),
    ...(run.requestId ? { request_id: run.requestId } : {}),
    work_dir: run.workDir,
    prompt: run.prompt,
    description: run.description,
    parent_run_id: run.parentRunId,
    resumed_from_run_id: run.resumedFromRunId,
    parent_kind: run.parentKind,
    ...(run.display ? { display: run.display } : {}),
    depth: run.depth,
    status: run.status,
    workers: run.workers.map(worker => ({
      identity_id: worker.identityId,
      identity_name: worker.identityName,
      token_source_id: worker.tokenSourceId,
      provider: worker.provider,
      model: worker.model,
      effort: worker.effort,
      status: worker.status,
      output: worker.output,
      output_truncated: worker.outputTruncated,
      session_id: worker.sessionId,
      checkpoint_id: worker.checkpointId,
      pending_input: worker.pendingInput && {
        request_id: worker.pendingInput.requestId,
        tool_use_id: worker.pendingInput.toolUseId,
        questions: worker.pendingInput.questions,
      },
      queued_reason: worker.queuedReason,
      steps: worker.steps.map(step => ({ ...step, detail: agentVisibleText(step.detail) })),
      error: worker.error === undefined ? undefined : agentVisibleText(worker.error),
      started_at: worker.startedAt,
      finished_at: worker.finishedAt,
      duration_ms: worker.durationMs,
      usage: worker.usage,
    })),
    created_at: run.createdAt,
    finished_at: run.finishedAt,
    error: run.error === undefined ? undefined : agentVisibleText(run.error),
    presentation_errors: run.presentationErrors?.map(agentVisibleText),
  }
}

function messageOf(error: unknown): string {
  return agentVisibleText(error instanceof Error ? error.message : String(error))
}
