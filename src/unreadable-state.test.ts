import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Every saved table whose load failure used to be followed by a save of the nearly empty in-memory table. */
const FILES = [
  'session-chat-map.json', 'session-resume-map.json', 'session-turns-map.json', 'session-model-map.json',
  'temp-session-leases.json', 'auto-btw.json', 'claude-session-accounts.json', 'claude-task-lists.json',
]

test('tables that cannot be read at startup are kept aside instead of being saved over with a nearly empty one', async () => {
  // Truncated by hand editing or a bad disk, or a different shape altogether.
  for (const damaged of ['{"旧项目": "这里原来有', 'null', '"整个文件是一段文字"']) {
    const root = mkdtempSync(join(tmpdir(), 'lodestar-unreadable-'))
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    for (const file of FILES) writeFileSync(join(dataDir, file), damaged)
    writeFileSync(join(root, 'config.toml'), '[feishu]\napp_id = "t"\napp_secret = "t"\n')
    try {
      const child = Bun.spawn([process.execPath, '--eval', `
        import assert from 'node:assert/strict'
        const feishu = await import('./src/feishu')
        const { takeUnreadableStateNotices } = await import('./src/state-store')
        const { setAutoBtw } = await import('./src/auto-btw')
        const { recordClaudeSessionAccount } = await import('./src/claude-session-accounts')
        const { saveClaudeTaskList } = await import('./src/claude-task-lists')
        // The daemon loads the group bindings twice while starting.
        feishu.loadSessionChatMap()
        feishu.loadTempSessionLeases(); feishu.loadSessionChatMap(); feishu.loadSessionResumeMap()
        feishu.loadSessionTurnsMap(); feishu.loadSessionModelMap()
        // The first message of one group saves all of them.
        feishu.bindSessionToChat('新项目', 'oc_new')
        feishu.bindSessionResumeChecked('新项目', { provider: 'claude', sessionId: 'talk', cwd: '/repo' })
        feishu.replaceTurnAnchors('新项目', [], { kind: 'fresh' })
        feishu.bindSessionModelChecked('新项目', 'claude', 'claude:opus', null, 'claude-sub')
        feishu.registerTempSessionLease('新项目*备注', 'oc_temp')
        setAutoBtw('新项目', true)
        recordClaudeSessionAccount('talk', 'default')
        saveClaudeTaskList({ board: [], listId: 'talk', clearedThrough: 0, allCompletedSince: null, cleared: [] })
        const notices = takeUnreadableStateNotices()
        // Two of the tables only affect what is displayed; the user hears about the other six, once each.
        assert.equal(notices.length, 6, notices.join('\\n'))
        assert.equal(new Set(notices).size, 6)
      `], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: { ...process.env, LODESTAR_DATA_DIR: dataDir, LODESTAR_CONFIG: join(root, 'config.toml') },
        stdout: 'pipe', stderr: 'pipe',
      })
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ])
      expect(code, stdout + stderr).toBe(0)
      for (const file of FILES) {
        const kept = readdirSync(dataDir).filter(name => name.startsWith(`${file}.unreadable-`))
        expect(kept, file).toHaveLength(1)
        expect(readFileSync(join(dataDir, kept[0]!), 'utf8'), file).toBe(damaged)
        expect(readFileSync(join(dataDir, file), 'utf8'), file).toContain(file.startsWith('claude-') ? 'talk' : '新项目')
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})
