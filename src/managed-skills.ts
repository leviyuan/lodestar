import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { log, logError } from './log'
import { writeStateFileAtomic } from './state-store'
import { MANAGED_CLAUDE_PLUGIN_DIR } from './paths'
import { removeManagedSkill as cleanupManagedSkill } from './managed-skill-cleanup.cjs'

export interface ManagedSkill {
  name: string
  body: string
}

/** Antigravity CLI 的用户级 Skill 目录：实测 agy 1.5.20 读取 `~/.gemini/config/skills/<name>/SKILL.md`
 * （不读 `~/.claude/skills`）。只在 agy 已经建立过自己的配置目录时同步，不为没装 agy 的用户创建 `~/.gemini`；
 * 不写跨工具共用的 `~/.agents/skills`，免得 Codex 等同时读到重复的 Skill。 */
export function agyManagedSkillRoot(home = homedir()): string | null {
  const configDir = join(home, '.gemini', 'config')
  return existsSync(configDir) ? join(configDir, 'skills') : null
}

/** 受管 Skill 的默认目标目录：Codex、Claude Code，以及已初始化的 Antigravity CLI。 */
export function defaultManagedSkillRoots(home = homedir()): string[] {
  const agy = agyManagedSkillRoot(home)
  return [join(home, '.codex', 'skills'), join(home, '.claude', 'skills'), ...(agy ? [agy] : [])]
}

/** Version-locked, idempotent sync for daemon-owned skills on every supported
 * main-agent backend that reads standalone Skill files. */
export function syncManagedSkill(skill: ManagedSkill, roots?: string[]): void {
  if (process.env.LODESTAR_DISABLE_SKILL_SYNC === '1') {
    return
  }
  const targetRoots = roots ?? defaultManagedSkillRoots()
  for (const root of targetRoots) {
    const skillFile = join(root, skill.name, 'SKILL.md')
    try {
      const current = existsSync(skillFile) ? readFileSync(skillFile, 'utf8') : null
      if (current === skill.body) continue
      writeStateFileAtomic(skillFile, skill.body)
    } catch (error) {
      logError('skill: sync failed', error)
    }
  }
  if (!roots) syncClaudePluginSkill(skill, MANAGED_CLAUDE_PLUGIN_DIR)
}

/** Claude SDK sessions with injected GLM/DeepSeek credentials deliberately
 * omit the `user` setting source, so ~/.claude/skills is not discoverable.
 * Mirror every daemon-owned Skill into one explicit local plugin; the SDK host
 * loads this path without importing user settings, hooks, env, or MCP. */
export function syncClaudePluginSkill(skill: ManagedSkill, pluginRoot: string): void {
  if (process.env.LODESTAR_DISABLE_SKILL_SYNC === '1') {
    return
  }
  const manifestFile = join(pluginRoot, '.claude-plugin', 'plugin.json')
  const skillFile = join(pluginRoot, 'skills', skill.name, 'SKILL.md')
  const manifest = JSON.stringify({
    name: 'lodestar-managed',
    description: 'Lodestar daemon-managed Skills for Claude Agent SDK sessions',
    version: '1.0.0',
    author: { name: 'Lodestar' },
  }, null, 2) + '\n'
  for (const [file, content] of [[manifestFile, manifest], [skillFile, skill.body]] as const) {
    try {
      const current = existsSync(file) ? readFileSync(file, 'utf8') : null
      if (current === content) continue
      writeStateFileAtomic(file, content)
    } catch (error) {
      logError('skill: Claude plugin sync failed', error)
    }
  }
}

/** Remove an obsolete daemon-owned Skill only when its exact SKILL.md still
 * identifies itself by that name. A same-named user replacement is preserved. */
export function removeManagedSkill(name: string, roots?: string[]): void {
  cleanupManagedSkill(name, roots, message => {
    if (/failed/i.test(message)) logError('skill: obsolete managed skill removal failed', message)
    else log('skill: obsolete managed skill checked')
  })
}
