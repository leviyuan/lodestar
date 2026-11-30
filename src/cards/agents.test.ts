import { describe, expect, test } from 'bun:test'
import type { AgentIdentity } from '../agent-identities'
import type { AgentRunSnapshot } from '../agent-run-types'
import { agentIdentityListCard, agentRunCard, agentRunSummary, agentRunElementId, agentWorkerPreviewBytes, delegationCardSummary } from './agents'
import { sessionWorkloadLabel } from './task-kind'

const identity: AgentIdentity = {
  id: 'agent:a', displayName: 'GLM · 5.3', tokenSourceId: 'glm', tokenSourceDisplay: 'GLM',
  provider: 'claude', model: 'GLM-5.3', modelDisplay: '5.3', defaultEffort: 'max',
  supportedEfforts: ['low', 'max'], sourceDefault: true, status: 'ready',
}

describe('delegated Agent cards', () => {
  test('renders the catalog as executable Agents without reviewer controls', () => {
    const card = JSON.stringify(agentIdentityListCard({ panelId: 'p', page: 0, totalPages: 1, catalog: [identity], failures: [] }))
    expect(card).toContain('主 Agent 统一分配和汇总')
    expect(card).toContain('agent_identity_page')
    expect(card).not.toContain('评审角色')
  })

  test('shows questions and progress without exposing internal delegation metadata', () => {
    const run: AgentRunSnapshot = {
      runId: 'agent_r', sessionName: 'project', chatId: 'chat', workDir: '/repo', description: '检查接口', prompt: 'do it',
      depth: 1, status: 'needs_input', createdAt: new Date().toISOString(), workers: [{
        identityId: identity.id, identityName: identity.displayName, tokenSourceId: 'glm', provider: 'claude',
        model: identity.model, effort: 'max', status: 'needs_input', output: '', sessionId: 'private-session-id', steps: [],
        pendingInput: { requestId: 'private-request-id', questions: [{ id: 'q', question: 'Proceed?', options: [{ label: 'Yes' }] }] },
      }],
    }
    const rendered = agentRunCard(run) as any
    const card = JSON.stringify(rendered)
    expect(card).toContain('等待主 Agent 回答')
    expect(card).toContain('Proceed?')
    expect(card).toContain(agentRunElementId(run.runId))
    expect(rendered.header).toBeUndefined()
    expect(rendered.body.elements).toHaveLength(1)
    expect(rendered.body.elements[0].expanded).toBe(false)
    expect(rendered.body.elements[0].header.title.content).toBe('❓ 委派任务等待主 Agent 回复 · 检查接口')
    expect(rendered.body.elements[0].header.title.content).not.toContain('do it')
    expect(card).not.toContain('depth')
    expect(card).not.toContain('private-session-id')
    expect(card).not.toContain('private-request-id')
    expect(agentRunSummary(run)).not.toContain('depth')
  })

  test('keeps completed and failed results collapsed with all details available', () => {
    const run: AgentRunSnapshot = {
      runId: 'r', sessionName: 'project', chatId: 'chat', workDir: '/repo', description: '检查接口', prompt: '检查接口',
      depth: 0, status: 'completed', createdAt: '2026-09-06T00:00:00Z', finishedAt: '2026-09-06T00:01:05Z',
      workers: [{
        identityId: identity.id, identityName: identity.displayName, tokenSourceId: 'glm', provider: 'claude',
        model: identity.model, effort: 'max', status: 'completed', output: '接口检查通过', durationMs: 65_000, steps: [],
      }],
    }
    const card = agentRunCard(run) as any
    expect(card.body.elements[0].elements[0].content).toContain('完成 1/1')
    expect(card.body.elements[0].elements[0].content).toContain('用时 1.1m')
    expect(card.body.elements[0].elements[0].content).not.toContain('失败 0')
    const panel = card.body.elements.find((item: any) => item.element_id === agentRunElementId(run.runId))
    expect(panel.expanded).toBe(false)
    expect(panel.elements[0].content).toContain('用时 1.1m')
    expect(JSON.stringify(panel)).toContain('接口检查通过')

    run.status = 'failed'
    run.workers[0]!.status = 'failed'
    run.workers[0]!.error = '连接失败'
    const failedCard = agentRunCard(run) as any
    expect(failedCard.body.elements[0].expanded).toBe(false)
    expect(failedCard.body.elements[0].header.title.content).toContain('❌ 委派任务失败')
    const failed = JSON.stringify(failedCard)
    expect(failed).toContain('失败原因')
    expect(failed).toContain('连接失败')
    expect(failed).toContain('已生成的内容')
    expect(failed).toContain('接口检查通过')
  })

  test('compacts the task prompt while keeping the complete result', () => {
    const run: AgentRunSnapshot = {
      runId: 'long-content', sessionName: 'project', chatId: 'chat', workDir: '/repo',
      description: '长任务', prompt: `先完成核心检查 ${'任务细节 '.repeat(200)}任务末尾标记`,
      depth: 0, status: 'completed', createdAt: '2026-09-06T00:00:00Z',
      workers: [{
        identityId: identity.id, identityName: identity.displayName, tokenSourceId: 'glm', provider: 'claude',
        model: identity.model, effort: 'max', status: 'completed',
        output: `${'完整结果 '.repeat(1000)}结果末尾标记`, steps: [],
      }],
    }
    const content = (agentRunCard(run) as any).body.elements[0].elements[0].content
    expect(content).toContain('任务内容已精简')
    expect(content).not.toContain('任务末尾标记')
    expect(content).toContain('结果末尾标记')
  })

  test('截断超出安全上限的结果并明确提示', () => {
    const run: AgentRunSnapshot = {
      runId: 'bounded-result', sessionName: 'project', chatId: 'chat', workDir: '/repo',
      description: '超长结果', prompt: '检查', depth: 0, status: 'completed',
      createdAt: '2026-09-06T00:00:00Z', workers: [{
        identityId: identity.id, identityName: identity.displayName, tokenSourceId: 'glm', provider: 'claude',
        model: identity.model, effort: 'max', status: 'completed',
        output: `${'完整结果 '.repeat(2000)}结果截断标记`, steps: [],
      }],
    }
    const content = (agentRunCard(run) as any).body.elements[0].elements[0].content
    expect(content).toContain('结果超过卡片安全上限，已截断')
    expect(content).not.toContain('结果截断标记')
  })

  test('many workers share the byte budget and a long failure reason is cut', () => {
    const worker = (id: string) => ({
      identityId: id, identityName: id, tokenSourceId: 'glm', provider: 'claude' as const, model: 'GLM-5.3', effort: 'max',
      status: 'failed' as const, output: `${'r'.repeat(30_000)}结果尾`, error: `${'e'.repeat(10_000)}原因尾`, steps: [],
    })
    const run = (count: number): AgentRunSnapshot => ({
      runId: `budget-${count}`, sessionName: 'project', chatId: 'chat', workDir: '/repo', description: '并行', prompt: '并行',
      depth: 0, status: 'failed', createdAt: '2026-09-06T00:00:00Z', workers: Array.from({ length: count }, (_, i) => worker(`w${i}`)),
    })
    expect([1, 2, 8, 20, 40].map(agentWorkerPreviewBytes)).toEqual([20_000, 10_000, 2_500, 1_000, 1_000])
    const one = (agentRunCard(run(1)) as any).body.elements[0].elements[0].content as string
    expect(one).not.toContain('原因尾')
    expect(one).not.toContain('结果尾')
    // One worker: the reason keeps up to 6000 bytes, the result the rest of the 20000.
    const longest = (content: string, char: string) => Math.max(...content.match(new RegExp(`${char}{100,}`, 'g'))!.map(match => match.length))
    expect(longest(one, 'e')).toBeGreaterThan(5_900)
    expect(longest(one, 'e')).toBeLessThanOrEqual(6_000)
    expect(longest(one, 'e') + longest(one, 'r')).toBeGreaterThan(19_800)
    expect(longest(one, 'e') + longest(one, 'r')).toBeLessThanOrEqual(20_000)
    const ten = (agentRunCard(run(10)) as any).body.elements[0].elements[0].content as string
    // 20000 / 10 workers: reason and result of each worker share 2000 bytes, the reason half of it.
    expect(longest(ten, 'e')).toBeLessThanOrEqual(1_000)
    expect(longest(ten, 'e') + longest(ten, 'r')).toBeLessThanOrEqual(2_000)
    expect(ten.match(/结果超过卡片安全上限，已截断/g)).toHaveLength(20)
  })

  test('the whole card stays under the 30 KB Card Kit limit for 1, 2, 4 and 8 workers with long Chinese or English results', () => {
    const run = (count: number, output: string, error?: string, detail = ''): AgentRunSnapshot => ({
      runId: `size-${count}`, sessionName: 'project', chatId: 'chat', workDir: '/repo', description: '并行审查'.repeat(15),
      prompt: '任务说明'.repeat(200), depth: 0, status: error ? 'failed' : 'completed', createdAt: '2026-09-06T00:00:00Z',
      finishedAt: '2026-09-06T00:10:00Z', workers: Array.from({ length: count }, (_, i) => ({
        identityId: `a${i}`, identityName: `Agent 名称 ${i}`, tokenSourceId: 'glm', provider: 'claude' as const, model: 'GLM-5.3',
        effort: 'max', status: error ? 'failed' as const : 'completed' as const, output, durationMs: 65_000, ...(error ? { error } : {}),
        steps: ['mcp__lodestar__read_file', 'tool result', 'Codex 额度换号'].map(tool => ({ at: '', phase: 'info' as const, tool, detail })),
      })),
    })
    const outputs = {
      chinese: `${'中文结论段落，包含“引号”与换行。\n'.repeat(2_000)}结果末尾`,
      english: `${'English result line with "quotes" and <tags> & more.\n'.repeat(2_000)}result tail`,
    }
    for (const [language, output] of Object.entries(outputs)) {
      for (const count of [1, 2, 4, 8]) {
        // Long failure reasons and the longest step details (3 × 180 characters per worker) included.
        for (const [error, detail] of [[undefined, ''], [`失败原因 ${'E'.repeat(30_000)}`, '重试原因说明'.repeat(40)]] as const) {
          const card = agentRunCard(run(count, output, error, detail))
          const bytes = Buffer.byteLength(JSON.stringify(card))
          expect({ language, count, error: !!error, over: bytes >= 30_000 }).toEqual({ language, count, error: !!error, over: false })
          const content = (card as any).body.elements[0].elements[0].content as string
          expect(content.match(/…\n\n_结果超过卡片安全上限，已截断。_/g)).toHaveLength(count * (error ? 2 : 1))
          expect(content).not.toContain(language === 'chinese' ? '结果末尾' : 'result tail')
        }
      }
    }
  })

  test('a cut result never splits a character, including emoji outside the BMP', () => {
    const run: AgentRunSnapshot = {
      runId: 'emoji', sessionName: 'project', chatId: 'chat', workDir: '/repo', description: '表情', prompt: '表情',
      depth: 0, status: 'completed', createdAt: '2026-09-06T00:00:00Z', workers: ['a', 'b', 'c'].map(id => ({
        identityId: id, identityName: id, tokenSourceId: 'glm', provider: 'claude' as const, model: 'GLM-5.3', effort: 'max',
        status: 'completed' as const, output: `x${'🙂'.repeat(10_000)}`, steps: [],
      })),
    }
    const content = (agentRunCard(run) as any).body.elements[0].elements[0].content as string
    expect(content).toContain('🙂…\n\n_结果超过卡片安全上限，已截断。_')
    expect(content).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/)
  })

  test('option labels with backticks stay literal inline code', () => {
    const run: AgentRunSnapshot = {
      runId: 'label', sessionName: 'project', chatId: 'chat', workDir: '/repo', description: '提问', prompt: '提问',
      depth: 0, status: 'needs_input', createdAt: '2026-09-06T00:00:00Z', workers: [{
        identityId: identity.id, identityName: identity.displayName, tokenSourceId: 'glm', provider: 'claude',
        model: identity.model, effort: 'max', status: 'needs_input', output: '', steps: [],
        pendingInput: { requestId: 'r', questions: [{ id: 'q', question: '选?', options: [{ label: 'a` <at id=all></at> `b' }] }] },
      }],
    }
    const content = (agentRunCard(run) as any).body.elements[0].elements[0].content as string
    expect(content).toContain('选项：`a`&#96;` <at id=all></at> `&#96;`b`')
  })

  test('keeps parallel workers in one row and namespaces repeated identities by run', () => {
    const run: AgentRunSnapshot = {
      runId: 'r', sessionName: 'project', chatId: 'chat', workDir: '/repo', prompt: '并行检查', description: '并行检查',
      depth: 0, status: 'running', createdAt: '2026-09-06T00:00:00Z', workers: ['a', 'b'].map(id => ({
        identityId: id, identityName: id, tokenSourceId: 'glm', provider: 'claude', model: 'GLM-5.3',
        effort: 'max', status: 'running', output: '检查结果', steps: [],
      })),
    }
    const card = agentRunCard(run) as any
    expect(card.body.elements).toHaveLength(1)
    expect(card.body.elements[0].expanded).toBe(false)
    expect(card.body.elements[0].header.title.content).toContain('并行检查 · 0/2')
    expect(card.body.elements[0].elements[0].content).toContain('**⏳ 运行中 · a**')
    expect(card.body.elements[0].elements[0].content).toContain('**⏳ 运行中 · b**')
    const next = agentRunCard({ ...run, runId: 'next' }) as any
    expect(next.body.elements[0].element_id).not.toBe(card.body.elements[0].element_id)
    expect(card.body.elements[0].element_id.length).toBeLessThanOrEqual(20)
  })

})

describe('shared card chat-list summary', () => {
  const task = (kind: 'delegated' | 'subagent' | 'background', status = 'running') => ({
    summary: 'x', status, terminal: !['running', 'needs_input', 'paused'].includes(status), kind,
  })

  test('keeps the ~15 character preview focused on the running kinds', () => {
    expect(delegationCardSummary([task('background')])).toBe('⏳1')
    expect(delegationCardSummary([task('subagent'), task('background')])).toBe('🤖1·⏳1')
    expect(delegationCardSummary([task('delegated'), task('subagent'), task('background')])).toBe('3项进行中')
  })

  test('never prefixes the running counts with the background glyph', () => {
    // ⏳ 在计数里就是后台进程数：只写 `🤖1`，不能写成 `⏳ 🤖1` 让人以为后台进程缺数量。
    expect(delegationCardSummary([task('subagent')])).toBe('🤖1')
    expect(delegationCardSummary([task('delegated')])).toBe('委派1')
    expect(delegationCardSummary([task('subagent'), task('subagent')])).toBe('🤖2')
  })

  test('marks the real end instead of reusing the running sentence', () => {
    expect(delegationCardSummary([task('subagent', 'completed'), task('background', 'completed')]))
      .toBe('✅ 🤖1·⏳1')
    expect(delegationCardSummary([task('subagent', 'completed'), task('background', 'failed')]))
      .toBe('❌ 1失败·1完成')
  })

  test('puts a pending question before the running counts', () => {
    expect(delegationCardSummary([task('delegated', 'needs_input'), task('background')])).toBe('❓ 待回答1·1项')
  })

  test('lets a dedicated project card keep its descriptive summary', () => {
    const project = { summary: '⏳ 项目任务正在执行 · 检查接口', status: 'running', terminal: false, kind: 'project' as const }
    expect(delegationCardSummary([project])).toBe(project.summary)
  })
})

describe('session status workload label', () => {
  test('uses the task-card preview notation and omits kinds with nothing running', () => {
    expect(sessionWorkloadLabel({ background: 2, subagents: 1 })).toBe('🤖1·⏳2')
    expect(sessionWorkloadLabel({ background: 1, subagents: 0 })).toBe('⏳1')
    expect(sessionWorkloadLabel({ background: 0, subagents: 3 })).toBe('🤖3')
    expect(sessionWorkloadLabel({ background: 0, subagents: 0 })).toBe('')
    expect(sessionWorkloadLabel(null)).toBe('')
    expect(sessionWorkloadLabel(undefined)).toBe('')
  })

  test('shows an unreadable background set as MISS instead of zero', () => {
    expect(sessionWorkloadLabel({ background: null, subagents: 0 })).toBe('⏳MISS')
    expect(sessionWorkloadLabel({ background: null, subagents: 2 })).toBe('🤖2·⏳MISS')
  })
})
