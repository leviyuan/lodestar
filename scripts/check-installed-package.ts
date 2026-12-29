/** 验收发布包与其自动安装的 latest Agent：真实路径、版本、审计和原生目录。 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { auditAgentRuntime, type AuditedAgent } from './agent-audit'

assert.ok(process.argv[2], '需要实际安装 tarball 的 npm prefix')
const prefix = resolve(process.argv[2]!)
assert.ok(isAbsolute(prefix))
const expected = JSON.parse(readFileSync(join(import.meta.dir, '../package.json'), 'utf8'))
const packageRoot = join(prefix, 'node_modules', expected.name)
const installed = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
assert.equal(installed.version, expected.version)
assert.ok(!Object.keys(installed.dependencies).some(name => name.startsWith('@deepseek-ai/') || name.startsWith('@anthropic-ai/') || name === '@openai/codex'),
  'Agent 不应作为固定发布依赖安装')

const commandPath = (name: string) => join(prefix, 'node_modules/.bin', name)
assert.deepEqual(Object.keys(installed.bin), ['lodestar'], '发布包只应暴露 lodestar 一个命令')
const help = Bun.spawnSync({ cmd: [commandPath('lodestar'), '--help'], stdout: 'pipe', stderr: 'pipe' })
assert.equal(help.exitCode, 0, help.stderr.toString())
assert.ok(help.stdout.toString().includes('lodestar agent'), 'lodestar npm 命令链接没有执行 CLI')

// 版本命令必须只输出版本号且以 0 退出；stop 的 --help 不能产生副作用。
const version = Bun.spawnSync({ cmd: [commandPath('lodestar'), '--version'], stdout: 'pipe', stderr: 'pipe' })
assert.equal(version.exitCode, 0, version.stderr.toString())
assert.equal(version.stdout.toString().trim(), installed.version, 'lodestar --version 与安装包版本不一致')
for (const args of [['stop', '--help'], ['update', '--help'], ['version', '--help'], ['setup', '--help'], ['agent', '--help'], ['claude', '--help']]) {
  const help = Bun.spawnSync({ cmd: [commandPath('lodestar'), ...args], stdout: 'pipe', stderr: 'pipe' })
  assert.equal(help.exitCode, 0, `${args.join(' ')}: ${help.stderr.toString()}`)
  assert.ok(help.stdout.toString().includes('lodestar'), `${args.join(' ')} 没有打印帮助`)
}


const scratch = mkdtempSync(join(tmpdir(), 'lodestar-installed-check-'))
const entry = join(scratch, 'probe.ts')
const output = join(packageRoot, 'dist', '_installed_runtime_check.js')
assert.ok(!existsSync(output), '安装目录已存在同名验收文件')
let verified = false
try {
  writeFileSync(entry, `
    import assert from 'node:assert/strict'
    import { mkdirSync } from 'node:fs'
    import { execFileSync } from 'node:child_process'
    import { join } from 'node:path'
    import { queryDshRuntime } from ${JSON.stringify(join(import.meta.dir, '../src/dsh-runtime.ts'))}
    import { AGENTS, updateAgentRuntimes, agentRuntimeState, agentBin, loadClaudeSdk } from ${JSON.stringify(join(import.meta.dir, '../src/agent-updates.ts'))}
    const root = process.argv[2]
    const reports: string[] = []
    await updateAgentRuntimes({ report: message => { console.log(message); reports.push(message) } })
    assert.ok(!reports.some(message => message.includes('npm 跳过了')), 'Agent 运行目录有未放行的安装脚本')
    assert.equal(typeof (await loadClaudeSdk()).query, 'function')
    for (const agent of AGENTS) {
      const state = agentRuntimeState(agent)
      assert.ok(state?.directory && !state.error)
      if (agent !== 'dsh') console.log(execFileSync(agentBin(agent, agent), ['--version'], { encoding: 'utf8', timeout: 30000 }).trim())
      // npm audit 由外层验收脚本按 scripts/agent-audit.ts 的规则执行。
      console.log(JSON.stringify({ agent, version: state.versions[agent === 'codex' ? '@openai/codex' : agent === 'claude' ? '@anthropic-ai/claude-agent-sdk' : '@deepseek-ai/dsh'], auditDirectory: state.directory }))
    }
    mkdirSync(join(root, 'workspace'))
    const models = await queryDshRuntime({ cwd: join(root, 'workspace'), home: join(root, 'home'),
      profile: { loadProjectMcp: false }, env: { PATH: process.env.PATH, LODESTAR_DSH_NODE: process.execPath,
        DEEPSEEK_API_KEY: 'catalog-probe-no-network', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1', LODESTAR_DSH_PROVIDER: 'deepseek-official' } }, 'model/list')
    assert.ok(models.length > 0 && models.every(model => model.efforts.includes(model.defaultEffort)))
    console.log(JSON.stringify({ installedDshCatalog: models.map(model => model.model) }))
  `, { mode: 0o600 })
  const built = await Bun.build({ entrypoints: [entry], target: 'node', packages: 'external',
    outdir: join(packageRoot, 'dist'), naming: '_installed_runtime_check.js' })
  assert.ok(built.success, built.logs.map(String).join('\n'))
  const child = Bun.spawn({ cmd: ['node', output, scratch],
    env: { ...process.env, NODE_ENV: 'production', LODESTAR_DATA_DIR: join(scratch, 'state') }, stdout: 'pipe', stderr: 'pipe' })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  assert.equal(code, 0, `${stdout}\n${stderr}`)
  console.log(stdout.trim())
  const runtimes = stdout.split('\n').flatMap(line => {
    try {
      const value = JSON.parse(line)
      return typeof value?.agent === 'string' && typeof value?.auditDirectory === 'string' ? [value as { agent: AuditedAgent; auditDirectory: string }] : []
    } catch { return [] }
  })
  assert.deepEqual(runtimes.map(runtime => runtime.agent).sort(), ['claude', 'codex', 'dsh'], '验收探针没有报告全部 Agent 运行目录')
  for (const runtime of runtimes) {
    const warnings = auditAgentRuntime(runtime.agent, runtime.auditDirectory, {
      reportUnused: items => {
        const names = items.map(item => `${item.package} ${item.advisory}`).join('、')
        console.log(`ℹ️ ${runtime.agent} 本次审计未命中以下豁免，请核对并删除不再需要的条目：${names}`)
      },
    })
    for (const warning of warnings) console.log(warning)
    console.log(JSON.stringify({ agent: runtime.agent, audit: 'passed' }))
  }
  console.log(JSON.stringify({ installedVersion: installed.version, latestAgentRuntimes: 'passed', cliSymlink: 'passed' }))
  verified = true
} finally {
  try {
    if (existsSync(output)) unlinkSync(output)
    if (verified) rmSync(scratch, { recursive: true })
  } finally {
    if (existsSync(scratch)) console.error(`安装包验收未完成或清理失败，诊断目录已保留：${scratch}`)
  }
}
