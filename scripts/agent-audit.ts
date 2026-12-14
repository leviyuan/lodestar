/**
 * 发布验收对自动安装的 latest Agent 运行目录做 `npm audit --omit=dev`，默认任何公告都拦截。
 * `AGENT_AUDIT_EXCEPTIONS` 只临时放行上游还没有可用修复版本的个别公告，必须同时满足：Agent、
 * 公告编号和包名一致；未过到期日（含当天，UTC）；且没有可用的修复版本。“可用”按运行目录里
 * 依赖该包的各个包所声明的版本范围判定：任一声明范围内的最高版本已不在受影响范围，就当作上游已有
 * 修复、豁免失效；只有修复落在声明范围之外（大版本重写、覆盖过去会把依赖方弄坏）时才继续放行。
 * 找不到依赖方声明时退回按 npm latest 判定。豁免失效后在 package.json 的
 * `agentRuntimeOverrides` 把该包覆盖到修复版本并删除豁免。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export type AuditedAgent = 'codex' | 'claude' | 'dsh'

export interface AgentAuditException {
  agent: AuditedAgent
  /** GitHub 公告编号（GHSA-…）。 */
  advisory: string
  package: string
  /** YYYY-MM-DD，含当天（UTC）；过期后照常拦截。 */
  expires: string
  reason: string
}

export const AGENT_AUDIT_EXCEPTIONS: readonly AgentAuditException[] = [{
  agent: 'dsh',
  advisory: 'GHSA-fc5q-39xc-vjpf',
  package: 'picomatch',
  expires: '2026-12-31',
  reason: 'picomatch 单分支重复 extglob 的 ReDoS（CVE-2026-112366）：<=4.0.7 全部受影响，最新版就是 4.0.7，上游还没有修复版本；经 @deepseek-ai/dsh-hmr 进入 DSH 运行目录。',
}, ...[
  'GHSA-25mm-r35j-6hgm', 'GHSA-mhqm-9wj8-w7r4', 'GHSA-jmj2-9c5q-vw73', 'GHSA-hqgx-p3r3-2cfg',
  'GHSA-gvrf-jx37-rjv5', 'GHSA-6wwr-g865-f46r', 'GHSA-4pf9-5fpx-xmr6', 'GHSA-3wwj-8j6r-q339',
  'GHSA-98v3-7xjr-fg83', 'GHSA-wpwg-r92p-fjjh', 'GHSA-rgjp-p5j7-w36x', 'GHSA-qv2w-fc3h-pm27',
  'GHSA-p96f-8xj2-g85p', 'GHSA-mpg7-vg3p-wc3m', 'GHSA-ffhw-4r4q-5cwv', 'GHSA-7c32-79xj-j3jp',
  'GHSA-72fp-85cc-g945', 'GHSA-xm6h-2993-3ch9', 'GHSA-9hmx-4f52-v64x', 'GHSA-9239-v992-p74f',
  'GHSA-5qxq-cgm8-6j7r', 'GHSA-343g-5v7x-x325',
].map((advisory): AgentAuditException => ({
  agent: 'dsh',
  advisory,
  package: 'tar',
  expires: '2027-01-15',
  reason: 'node-tar 7.x 的一组归档解析公告只在 8.x 修复；@deepseek-ai/dsh-upstream-skills 声明 tar ^7.5.22，'
    + '且用到的无输入 t() 解析流在 8.x 重写后不再提供，覆盖到 8.x 会让 DSH 上游技能下载失效。DSH 只用 strict 模式列出'
    + '归档内容，拒绝符号链接与越界路径、只保留普通文件，文件由 DSH 自己写出、不经 tar 解压。经用户同意临时豁免，等 DSH 迁到 tar 8 或 7.x 出修复。',
}))]

export interface AgentAuditDeps {
  /** 返回 `npm audit --json` 的 stdout。 */
  runAudit?: (directory: string) => string
  /** 返回 npm 上该包 latest 标签的版本号（找不到依赖方声明时使用）。 */
  latestVersion?: (packageName: string) => string
  /** 运行目录里依赖该包的各个包所声明的版本范围（去重）。 */
  dependentRanges?: (directory: string, packageName: string) => string[]
  /** 返回 npm 上满足该范围的最高版本。 */
  maxSatisfying?: (packageName: string, range: string) => string
  /** 返回 UTC 日期 YYYY-MM-DD。 */
  today?: () => string
  exceptions?: readonly AgentAuditException[]
}

interface NpmAdvisory {
  name: string
  url: string
  severity: string
  title: string
  range: string
}

function npmAuditJson(directory: string): string {
  try {
    return execFileSync('npm', ['audit', '--prefix', directory, '--omit=dev', '--json'],
      { stdio: 'pipe', encoding: 'utf8', timeout: 120_000 })
  } catch (error) {
    // npm audit 发现公告时退出码为 1，报告仍在 stdout；其余失败原样抛出。
    const stdout = (error as { stdout?: unknown }).stdout
    if (typeof stdout === 'string' && stdout.trim()) return stdout
    throw error
  }
}

function npmLatestVersion(packageName: string): string {
  return execFileSync('npm', ['view', packageName, 'version'], { stdio: 'pipe', encoding: 'utf8', timeout: 60_000 }).trim()
}

function npmMaxSatisfying(packageName: string, range: string): string {
  const output = execFileSync('npm', ['view', `${packageName}@${range}`, 'version', '--json'], { stdio: 'pipe', encoding: 'utf8', timeout: 60_000 })
  const parsed: unknown = output.trim() ? JSON.parse(output) : []
  const versions = (Array.isArray(parsed) ? parsed : [parsed]).filter((item): item is string => typeof item === 'string')
  if (!versions.length) throw new Error(`npm 上没有满足 ${range} 的 ${packageName} 版本`)
  return versions.reduce((best, version) => Bun.semver.order(version, best) > 0 ? version : best)
}

/** 遍历运行目录的 node_modules（含嵌套与 scope），收集对 `packageName` 的声明范围。 */
function installedDependentRanges(directory: string, packageName: string): string[] {
  const ranges = new Set<string>()
  const visit = (modules: string): void => {
    let entries: string[]
    try { entries = readdirSync(modules) } catch { return }
    for (const entry of entries) {
      if (entry.startsWith('.')) continue
      if (entry.startsWith('@')) {
        let scoped: string[]
        try { scoped = readdirSync(join(modules, entry)) } catch { continue }
        for (const name of scoped) inspect(join(modules, entry, name))
      } else inspect(join(modules, entry))
    }
  }
  const inspect = (pkg: string): void => {
    try {
      const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
      for (const field of ['dependencies', 'optionalDependencies']) {
        const range = manifest?.[field]?.[packageName]
        if (typeof range === 'string' && range.trim()) ranges.add(range.trim())
      }
    } catch { /* not a package directory */ }
    visit(join(pkg, 'node_modules'))
  }
  visit(join(directory, 'node_modules'))
  return [...ranges]
}

function advisoriesOf(report: any): NpmAdvisory[] {
  if (!report || typeof report !== 'object' || report.error || !report.vulnerabilities || typeof report.vulnerabilities !== 'object') {
    throw new Error(`npm audit 没有给出可识别的报告：${JSON.stringify(report?.error ?? report).slice(0, 500)}`)
  }
  const found = new Map<string, NpmAdvisory>()
  for (const entry of Object.values<any>(report.vulnerabilities)) {
    for (const via of Array.isArray(entry?.via) ? entry.via : []) {
      if (!via || typeof via !== 'object') continue
      // 同一个公告可能按受影响区间拆成多条（source、range 不同），每一段都要单独判定，
      // 只合并完全相同的重复项。
      found.set(`${via.source ?? ''}\n${via.url}\n${via.name}\n${via.range}`, {
        name: String(via.name), url: String(via.url), severity: String(via.severity),
        title: String(via.title), range: String(via.range),
      })
    }
  }
  const total = report.metadata?.vulnerabilities?.total
  if (Object.keys(report.vulnerabilities).length > 0 && found.size === 0 || typeof total === 'number' && total > 0 && found.size === 0) {
    throw new Error('npm audit 报告有受影响的包，但没有公告明细')
  }
  return [...found.values()]
}

function ghsaOf(url: string): string | null {
  return /\/advisories\/(GHSA(?:-[0-9a-z]{4}){3})(?:$|[/?#])/i.exec(url)?.[1] ?? null
}

/** 审计一个 Agent 运行目录：返回本次放行的公告说明，其余公告或任何无法确认的情况都抛错。 */
export function auditAgentRuntime(agent: AuditedAgent, directory: string, deps: AgentAuditDeps = {}): string[] {
  const output = (deps.runAudit ?? npmAuditJson)(directory)
  let report: unknown
  try { report = JSON.parse(output) }
  catch { throw new Error(`npm audit 输出不是 JSON：${output.slice(0, 500)}`) }
  const advisories = advisoriesOf(report)
  const today = (deps.today ?? (() => new Date().toISOString().slice(0, 10)))()
  const exceptions = deps.exceptions ?? AGENT_AUDIT_EXCEPTIONS
  const blocked: string[] = []
  const exempted: string[] = []
  for (const advisory of advisories) {
    const ghsa = ghsaOf(advisory.url)
    const label = `${advisory.name} ${advisory.range} ${advisory.severity} ${ghsa ?? advisory.url} ${advisory.title}`
    const exception = ghsa ? exceptions.find(item => item.agent === agent
      && item.advisory.toLowerCase() === ghsa.toLowerCase() && item.package === advisory.name) : undefined
    if (!exception) {
      blocked.push(label)
      continue
    }
    if (today > exception.expires) {
      blocked.push(`${label}（豁免已于 ${exception.expires} 到期）`)
      continue
    }
    const versionPattern = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
    let ranges: string[]
    try { ranges = (deps.dependentRanges ?? installedDependentRanges)(directory, advisory.name) } catch (error) {
      blocked.push(`${label}（无法读取依赖方声明：${error instanceof Error ? error.message : String(error)}）`)
      continue
    }
    if (ranges.length) {
      // A fix that some dependent's declared range already admits can be applied with an override.
      const candidates: Array<{ range: string; version: string }> = []
      let unresolved: string | undefined
      for (const range of ranges) {
        try {
          const version = (deps.maxSatisfying ?? npmMaxSatisfying)(advisory.name, range)
          if (!versionPattern.test(version)) throw new Error(`版本号无法识别：${version.slice(0, 100)}`)
          candidates.push({ range, version })
        } catch (error) {
          unresolved = `${range}：${error instanceof Error ? error.message : String(error)}`
          break
        }
      }
      if (unresolved !== undefined) {
        blocked.push(`${label}（无法确认声明范围内是否已有修复版本 ${unresolved}）`)
        continue
      }
      const fixed = candidates.find(item => !Bun.semver.satisfies(item.version, advisory.range))
      if (fixed) {
        blocked.push(`${label}（声明范围 ${fixed.range} 内已有 ${advisory.name}@${fixed.version} 不在受影响范围 ${advisory.range}：请在 agentRuntimeOverrides.${agent} 覆盖到修复版本并删除豁免）`)
        continue
      }
      const within = candidates.map(item => `${item.range} 内最高 ${item.version}`).join('、')
      exempted.push(`⚠️ ${agent}: 暂时豁免 ${ghsa}（${advisory.name} ${advisory.severity}，受影响范围 ${advisory.range}，依赖方声明 ${within} 仍受影响，${exception.expires} 到期）：${exception.reason}`)
      continue
    }
    let latest: string
    try {
      latest = (deps.latestVersion ?? npmLatestVersion)(advisory.name)
      if (!versionPattern.test(latest)) throw new Error(`版本号无法识别：${latest.slice(0, 100)}`)
    } catch (error) {
      blocked.push(`${label}（无法确认上游是否已有修复版本：${error instanceof Error ? error.message : String(error)}）`)
      continue
    }
    if (!Bun.semver.satisfies(latest, advisory.range)) {
      blocked.push(`${label}（${advisory.name}@${latest} 已不在受影响范围 ${advisory.range}：请在 agentRuntimeOverrides.${agent} 覆盖到修复版本并删除豁免）`)
      continue
    }
    exempted.push(`⚠️ ${agent}: 暂时豁免 ${ghsa}（${advisory.name} ${advisory.severity}，受影响范围 ${advisory.range}，latest ${latest} 仍受影响，${exception.expires} 到期）：${exception.reason}`)
  }
  if (blocked.length) throw new Error(`${agent} 运行目录 npm audit 未通过：\n${blocked.join('\n')}`)
  return exempted
}
