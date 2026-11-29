import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agyCwdCandidates, agySessionTitle, listAgyConversations } from './agy'
import { fakeAgyCase, writeFakeAgy } from './agy-test-fake'

const root = mkdtempSync(join(tmpdir(), 'lodestar-agy-list-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('agy session/list working directories', () => {
  test('percent-encoded candidates: decoded form added only when it differs and decodes', () => {
    expect(agyCwdCandidates('/p/test-mac')).toEqual(['/p/test-mac'])
    expect(agyCwdCandidates('/p/test-mac%5Bgemini%5D')).toEqual(['/p/test-mac%5Bgemini%5D', '/p/test-mac[gemini]'])
    expect(agyCwdCandidates('/p/%E9%A1%B9%E7%9B%AE%20a')).toEqual(['/p/%E9%A1%B9%E7%9B%AE%20a', '/p/项目 a'])
    // 不成对的 `%` 解不开：只用原样路径。
    expect(agyCwdCandidates('/p/100%done')).toEqual(['/p/100%done'])
  })

  test('titles cut inside a multibyte character lose the replacement characters', () => {
    expect(agySessionTitle('gemini的模型有哪些？��..')).toBe('gemini的模型有哪些？..')
    expect(agySessionTitle('  普通标题  ')).toBe('普通标题')
  })

  test('a WT directory with brackets, spaces and CJK reported URI-escaped (as agy 1.5.20 does) still lists its conversations', async () => {
    const FAKE = writeFakeAgy(root)
    // Lodestar 的 WT 目录是 `<项目>[分支]`；实测 agy 把 `test-mac[gemini]` 报成 `test-mac%5Bgemini%5D`。
    const name = 'test-mac[gemini] 项目'
    const real = join(realpathSync(root), name)
    const escaped = real.split('/').map(segment => encodeURIComponent(segment)).join('/')
    expect(escaped).toContain('%5Bgemini%5D')
    const fake = fakeAgyCase(root, name, { acp: { sessions: [
      { sessionId: 'sess-escaped', cwd: escaped, title: '以鹈鹕骑车为主题做一条视频', updatedAt: '2026-11-29T11:51:00Z' },
      { sessionId: 'sess-main', cwd: join(realpathSync(root), 'test-mac'), title: '主项目的会话', updatedAt: '2026-11-29T11:52:00Z' },
    ] } })
    const rows = await listAgyConversations(FAKE, { PATH: process.env.PATH, ...fake.env }, fake.dir)
    expect(rows).toEqual([
      { provider: 'agy', sessionId: 'sess-escaped', cwd: fake.dir, preview: '以鹈鹕骑车为主题做一条视频', ts: Date.parse('2026-11-29T11:51:00Z') },
    ])
  })
})
