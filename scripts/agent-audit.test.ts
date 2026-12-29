import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_AUDIT_EXCEPTIONS, auditAgentRuntime, type AgentAuditDeps, type AgentAuditException } from './agent-audit'

const TAR_EXCEPTION: AgentAuditException = {
  agent: 'dsh', advisory: 'GHSA-mhqm-9wj8-w7r4', package: 'tar', reason: 'tar 8 is a rewrite the dependent cannot load',
}
const TAR = {
  source: 1200001, name: 'tar', dependency: 'tar', title: 'node-tar symlink escape',
  url: `https://github.com/advisories/${TAR_EXCEPTION.advisory}`, severity: 'high', range: '<8.0.0',
}
const OTHER = {
  source: 1100001, name: 'undici', dependency: 'undici', title: 'undici leaks headers',
  url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', severity: 'moderate', range: '<8.12.3',
}

/** npm 10 `npm audit --json` 报告的形状：根因公告是对象，受牵连的包只列名字。 */
function report(...advisories: Array<typeof TAR>): string {
  const vulnerabilities: Record<string, unknown> = {}
  for (const advisory of advisories) {
    vulnerabilities[advisory.name] = { name: advisory.name, severity: advisory.severity, isDirect: false,
      via: advisories.filter(item => item.name === advisory.name), effects: ['@deepseek-ai/dsh-upstream-skills'],
      range: '*', nodes: [`node_modules/${advisory.name}`],
      fixAvailable: { name: '@deepseek-ai/dsh', version: undefined, isSemVerMajor: true } }
  }
  if (advisories.length) {
    vulnerabilities['@deepseek-ai/dsh-upstream-skills'] = { name: '@deepseek-ai/dsh-upstream-skills', severity: 'high', isDirect: false,
      via: advisories.map(advisory => advisory.name), effects: [], range: '*', nodes: [] }
  }
  const total = Object.keys(vulnerabilities).length
  return JSON.stringify({ auditReportVersion: 2, vulnerabilities,
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: total, critical: 0, total } } })
}

function deps(output: string, overrides: AgentAuditDeps = {}): AgentAuditDeps & { latestCalls: string[] } {
  const latestCalls: string[] = []
  return {
    runAudit: () => output,
    latestVersion: name => { latestCalls.push(name); return '7.5.24' },
    exceptions: [TAR_EXCEPTION],
    latestCalls,
    ...overrides,
  }
}

function failure(run: () => unknown): string {
  try { run() } catch (error) { return error instanceof Error ? error.message : String(error) }
  throw new Error('expected the audit to fail')
}

describe('Agent runtime audit exceptions', () => {
  test('a clean runtime passes without asking the registry', () => {
    const d = deps(report())
    expect(auditAgentRuntime('codex', '/runtime', d)).toEqual([])
    expect(d.latestCalls).toEqual([])
  })

  test('each audit checks upstream again and stops exempting an advisory as soon as a fix is available', () => {
    const d = deps(report(TAR), { dependentRanges: () => [] })
    const exempted = auditAgentRuntime('dsh', '/runtime', d)
    expect(exempted).toEqual(['⚠️ dsh: 暂时豁免 GHSA-mhqm-9wj8-w7r4（tar high，受影响范围 <8.0.0，latest 7.5.24 仍受影响）：tar 8 is a rewrite the dependent cannot load'])
    expect(auditAgentRuntime('dsh', '/runtime', d)).toEqual(exempted)
    expect(d.latestCalls).toEqual(['tar', 'tar'])
    d.latestVersion = () => '8.0.0'
    const message = failure(() => auditAgentRuntime('dsh', '/runtime', d))
    expect(message).toContain('tar@8.0.0 已不在受影响范围 <8.0.0')
    expect(message).toContain('agentRuntimeOverrides.dsh')
  })

  test('only the current agent’s unused exceptions are flagged for review, without granting an exemption', () => {
    const unused: AgentAuditException[] = []
    const d = deps(report(), {
      exceptions: [TAR_EXCEPTION, { ...TAR_EXCEPTION, agent: 'claude' }],
      reportUnused: items => unused.push(...items),
    })
    expect(auditAgentRuntime('dsh', '/runtime', d)).toEqual([])
    expect(unused).toEqual([TAR_EXCEPTION])
    expect(d.latestCalls).toEqual([])
    d.runAudit = () => report(TAR)
    expect(auditAgentRuntime('dsh', '/runtime', d)).toHaveLength(1)
    expect(unused).toEqual([TAR_EXCEPTION])
  })

  test('an unknown latest version, another agent or another package blocks the release', () => {
    expect(failure(() => auditAgentRuntime('dsh', '/runtime', deps(report(TAR), {
      latestVersion: () => { throw new Error('registry ETIMEDOUT') },
    })))).toContain('无法确认上游是否已有修复版本：registry ETIMEDOUT')
    expect(failure(() => auditAgentRuntime('dsh', '/runtime', deps(report(TAR), { latestVersion: () => 'not-a-version' }))))
      .toContain('版本号无法识别')
    expect(failure(() => auditAgentRuntime('codex', '/runtime', deps(report(TAR)))))
      .toContain('codex 运行目录 npm audit 未通过')
    expect(failure(() => auditAgentRuntime('dsh', '/runtime', deps(report({ ...OTHER, url: TAR.url })))))
      .toContain('undici <8.12.3 moderate GHSA-mhqm-9wj8-w7r4')
  })

  test('any other advisory still blocks, even next to an exempted one', () => {
    const message = failure(() => auditAgentRuntime('dsh', '/runtime', deps(report(TAR, OTHER))))
    expect(message).toBe('dsh 运行目录 npm audit 未通过：\nundici <8.12.3 moderate GHSA-aaaa-bbbb-cccc undici leaks headers')
    const unlisted = { ...TAR, url: OTHER.url, source: OTHER.source }
    expect(failure(() => auditAgentRuntime('dsh', '/runtime', deps(report(TAR, unlisted)))))
      .toContain('tar <8.0.0 high GHSA-aaaa-bbbb-cccc')
  })

  test('each affected range of the same advisory is judged on its own', () => {
    const fixedLine = { ...TAR, source: 1200002, range: '<7.0.0' }
    const openLine = { ...TAR, range: '>=7.5.0 <8.0.0' }
    const message = failure(() => auditAgentRuntime('dsh', '/runtime', deps(report(fixedLine, openLine))))
    expect(message).toBe('dsh 运行目录 npm audit 未通过：\ntar <7.0.0 high GHSA-mhqm-9wj8-w7r4 node-tar symlink escape'
      + '（tar@7.5.24 已不在受影响范围 <7.0.0：请在 agentRuntimeOverrides.dsh 覆盖到修复版本并删除豁免）')
    expect(auditAgentRuntime('dsh', '/runtime', deps(report(openLine, openLine)))).toHaveLength(1)
  })

  test('advisories share a registry lookup only within one audit and are checked separately', () => {
    const other = { ...TAR, source: OTHER.source, url: OTHER.url, range: '<7.5.25' }
    const versions = ['7.5.24', '7.5.25']
    const d = deps(report(TAR, other), {
      exceptions: [TAR_EXCEPTION, { ...TAR_EXCEPTION, advisory: 'GHSA-aaaa-bbbb-cccc' }],
      dependentRanges: () => ['^7.5.22'],
      maxSatisfying: () => versions.shift()!,
    })
    expect(auditAgentRuntime('dsh', '/runtime', d)).toHaveLength(2)
    expect(versions).toEqual(['7.5.25'])
    const message = failure(() => auditAgentRuntime('dsh', '/runtime', d))
    expect(message).toContain('GHSA-aaaa-bbbb-cccc')
    expect(message).toContain('tar@7.5.25 不在受影响范围 <7.5.25')
    expect(message).not.toContain(TAR_EXCEPTION.advisory)
  })

  test('a fix only in a new major that the dependents exclude keeps the exception, judged by their declared ranges', () => {
    const asked: string[] = []
    const d = deps(report(TAR), {
      dependentRanges: (_directory, name) => name === 'tar' ? ['^7.5.22'] : [],
      maxSatisfying: (name, range) => { asked.push(`${name}@${range}`); return '7.5.24' },
      latestVersion: () => { throw new Error('npm latest must not decide when dependents declare a range') },
    })
    const exempted = auditAgentRuntime('dsh', '/runtime', d)
    expect(exempted).toEqual(['⚠️ dsh: 暂时豁免 GHSA-mhqm-9wj8-w7r4（tar high，受影响范围 <8.0.0，依赖方声明 ^7.5.22 内最高 7.5.24 仍受影响）：tar 8 is a rewrite the dependent cannot load'])
    expect(asked).toEqual(['tar@^7.5.22'])

    // As soon as any declared range admits a fixed release, the exception ends.
    const fixed = failure(() => auditAgentRuntime('dsh', '/runtime', deps(report(TAR), {
      dependentRanges: () => ['^7.5.22', '>=7 <9'],
      maxSatisfying: (_name, range) => range === '^7.5.22' ? '7.5.24' : '8.1.8',
    })))
    expect(fixed).toContain('声明范围 >=7 <9 内已有 tar@8.1.8 不在受影响范围 <8.0.0')
    expect(fixed).toContain('agentRuntimeOverrides.dsh')

    // Registry or manifest failures fail closed.
    expect(failure(() => auditAgentRuntime('dsh', '/runtime', deps(report(TAR), {
      dependentRanges: () => ['^7.5.22'], maxSatisfying: () => { throw new Error('registry ETIMEDOUT') },
    })))).toContain('无法确认声明范围内是否已有修复版本 ^7.5.22：registry ETIMEDOUT')
    expect(failure(() => auditAgentRuntime('dsh', '/runtime', deps(report(TAR), {
      dependentRanges: () => ['^7.5.22'], maxSatisfying: () => 'weird',
    })))).toContain('版本号无法识别')
    expect(failure(() => auditAgentRuntime('dsh', '/runtime', deps(report(TAR), {
      dependentRanges: () => { throw new Error('EACCES') },
    })))).toContain('无法读取依赖方声明：EACCES')
  })

  test('declared ranges are read from every installed dependent, scoped and nested', () => {
    const root = mkdtempSync(join(tmpdir(), 'lodestar-agent-audit-'))
    try {
      const write = (path: string, manifest: object) => {
        mkdirSync(join(root, path), { recursive: true })
        writeFileSync(join(root, path, 'package.json'), JSON.stringify(manifest))
      }
      write('node_modules/@deepseek-ai/dsh-upstream-skills', { name: '@deepseek-ai/dsh-upstream-skills', dependencies: { tar: '^7.5.22' } })
      write('node_modules/@deepseek-ai/dsh-upstream-skills/node_modules/inner', { name: 'inner', optionalDependencies: { tar: '~7.4.0' } })
      write('node_modules/other', { name: 'other', dependencies: { tar: '^7.5.22', yaml: '^2' } })
      write('node_modules/tar', { name: 'tar', version: '7.5.24' })
      const asked: string[] = []
      auditAgentRuntime('dsh', root, deps(report(TAR), {
        maxSatisfying: (_name, range) => { asked.push(range); return '7.5.24' },
      }))
      expect(asked.sort()).toEqual(['^7.5.22', '~7.4.0'])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  test('unreadable or failed audits fail closed', () => {
    expect(failure(() => auditAgentRuntime('dsh', '/runtime', deps('npm ERR! network'))))
      .toContain('npm audit 输出不是 JSON')
    expect(failure(() => auditAgentRuntime('dsh', '/runtime', deps(JSON.stringify({ error: { code: 'ENOAUDIT', summary: 'no audit' } })))))
      .toContain('npm audit 没有给出可识别的报告')
    expect(failure(() => auditAgentRuntime('dsh', '/runtime', deps(JSON.stringify({ auditReportVersion: 2,
      vulnerabilities: { tar: { name: 'tar', via: ['dependency-only'] } },
      metadata: { vulnerabilities: { total: 1 } } })))))
      .toContain('没有公告明细')
  })

  test('every exception names one agent, one GHSA advisory, one package and a reason', () => {
    const seen = new Set<string>()
    for (const exception of AGENT_AUDIT_EXCEPTIONS) {
      expect(['codex', 'claude', 'dsh']).toContain(exception.agent)
      expect(exception.advisory).toMatch(/^GHSA(?:-[0-9a-z]{4}){3}$/)
      expect(exception.package).toMatch(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/)
      const key = `${exception.agent}/${exception.package}/${exception.advisory}`
      expect(seen.has(key)).toBe(false)
      seen.add(key)
      expect(exception.reason.length).toBeGreaterThan(10)
    }
  })
})
