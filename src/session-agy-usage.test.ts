import { afterEach, describe, expect, test } from 'bun:test'
import { resetFeishuMock } from './feishu-test-mock'
import { Session } from './session'
import { agyUsageSnapshot } from './agy-usage'
import type { CodexCredits } from './codex-credits'
import type { TokenSource, UsageSnapshotUnified } from './token-source'

const HOUR = 3_600_000
const DAY = 86_400_000
const later = (ms: number) => new Date(Date.now() + ms + 60_000).toISOString()

/** 实测（agy 1.5.20，免费账号）的分组结构：Gemini 组只有周额度，Claude/GPT 组的 5h 与周额度都还没开始计时。 */
function quota(credits?: CodexCredits | null): UsageSnapshotUnified {
  return agyUsageSnapshot({ groups: [
    { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash',
      buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.8778, reset_time: later(6.9 * DAY) }] },
    { name: 'Claude and GPT models', description: 'Models within this group: Claude Sonnet 4.6, Claude Opus 4.6, GPT-OSS 120B',
      buckets: [
        { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
        { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
      ] },
  ] }, Date.now(), credits)
}

/** 实测（2026-11-29，Google AI Ultra）：Gemini 组有 5h 与周额度，G1 积分为 0；档位若由会话提供也不进 footer。 */
function ultraQuota(): UsageSnapshotUnified {
  return agyUsageSnapshot({ groups: [
    { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, '
      + 'Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon), Gemini 3.8 Flash',
      buckets: [
        { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9895, reset_time: later(6.9 * DAY) },
        { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9712, reset_time: later(4.2 * HOUR) },
      ] },
    { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B',
      buckets: [
        { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
        { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
      ] },
  ] }, Date.now(), { hasCredits: false, unlimited: false, balance: 0 })
}

function agySource(usage: () => UsageSnapshotUnified): TokenSource {
  return {
    id: 'agy', kind: 'agy', agent: 'agy', display: 'Antigravity', enabled: true,
    models: [
      { model: 'gemini-3.8-flash', display: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { model: 'claude-sonnet-4-6', display: 'Claude Sonnet 4.6 (Thinking)', efforts: ['default'], defaultEffort: 'default' },
      { model: 'custom-x', display: 'custom-x', efforts: ['default'], defaultEffort: 'default', origin: 'custom' },
    ],
    defaultModel: 'gemini-3.8-flash', modelCatalogState: { status: 'ready', updatedAt: Date.now() },
    refreshModels: async () => {}, spawnEnv: env => ({ ...env }), resolveSpawnModel: model => model,
    readUsage: async () => usage(),
  }
}

const sessions: Session[] = []
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose()
  resetFeishuMock()
})

describe('Antigravity reply footer quota', () => {
  test('shows only the windows of the group the current model belongs to, in the compact window format', async () => {
    const s = new Session('agy-footer-quota', 'oc_agy_footer')
    sessions.push(s)
    const footer = (source: TokenSource, model: string | null) =>
      (s as any).footerUsageSuffix('agy', null, 'agy', source, null, model) as Promise<string>
    let snapshot = quota()
    const source = agySource(() => snapshot)
    // Gemini 组只有周额度：不补造 5h 段。
    expect(await footer(source, 'gemini-3.8-flash')).toBe('  |  [6.9d·12%]')
    // Claude/GPT 组的窗口还没开始计时（首次使用才开始）：没有重置时间，只写已用 0%，不编造倒计时。
    expect(await footer(source, 'claude-sonnet-4-6')).toBe('  |  0%·[0%]')
    // 认不出所在组：MISS，不拿别组的额度充数。
    expect(await footer(source, 'custom-x')).toBe('  |  额度 MISS')

    snapshot = quota({ hasCredits: true, unlimited: false, balance: 1234 })
    expect(await footer(source, 'gemini-3.8-flash')).toBe('  |  [6.9d·12%] · 积分 1.2k')
    snapshot = quota(null)
    expect(await footer(source, 'gemini-3.8-flash')).toBe('  |  [6.9d·12%] · 积分 MISS')
    snapshot = quota({ hasCredits: false, unlimited: false, balance: 0 })
    expect(await footer(source, 'gemini-3.8-flash')).toBe('  |  [6.9d·12%]')
  })

  test('the subscription account shows both Gemini windows; the tier and zero credits stay out of the footer', async () => {
    const s = new Session('agy-footer-ultra', 'oc_agy_footer_ultra')
    sessions.push(s)
    const source: TokenSource = { ...agySource(() => ({ ...ultraQuota(), tier: 'Google AI Ultra' })), models: [
      { model: 'gemini-4-neon', display: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { model: 'gemini-pro-orchestrator-neon', display: 'Orchestrator (Neon)', efforts: ['default'], defaultEffort: 'default' },
      { model: 'claude-opus-5-5', display: 'Claude Opus 5.5', efforts: ['low', 'high'], defaultEffort: 'high' },
      { model: 'gpt-oss-120b', display: 'GPT-OSS 120B', efforts: ['medium'], defaultEffort: 'medium' },
    ] }
    const footer = (model: string) => (s as any).footerUsageSuffix('agy', null, 'agy', source, null, model) as Promise<string>
    expect(await footer('gemini-4-neon')).toBe('  |  4.2h·3%·[6.9d·1%]')
    expect(await footer('gemini-pro-orchestrator-neon')).toBe('  |  4.2h·3%·[6.9d·1%]')
    expect(await footer('claude-opus-5-5')).toBe('  |  0%·[0%]')
    expect(await footer('gpt-oss-120b')).toBe('  |  0%·[0%]')
  })

  test('a failed or not yet loaded quota keeps the shared MISS wording', async () => {
    const s = new Session('agy-footer-miss', 'oc_agy_footer_miss')
    sessions.push(s)
    const footer = (source: TokenSource) => (s as any).footerUsageSuffix('agy', null, 'agy', source, null, 'gemini-3.8-flash') as Promise<string>
    expect(await footer(agySource(() => ({ state: 'network', windows: [], reason: 'agy /usage 额度查询失败（超时（30s））' })))).toBe('  |  额度 MISS')
    expect(await footer(agySource(() => ({ state: 'no_credentials', windows: [], reason: 'authentication required' })))).toBe('  |  额度 MISS')
  })
})
