import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGY_LOCATION_HINT, AGY_LOGIN_HINT } from './agy'
import {
  agyGroupLabel,
  agyGroupModels,
  agyModelUsageWindows,
  agyUsageSnapshot,
  agyWindowPeriod,
  forgetAgyAccount,
  normalizeAgyModelName,
  readAgyCreditsData,
  readAgyQuota,
  readAgyUsageData,
  rememberAgyTier,
  rememberedAgyTier,
  resetAgyCreditsCache,
  resetAgyTiers,
} from './agy-usage'
import { accountUsageBlock, accountUsageLines } from './cards/account-usage'
import { unifiedUsageSummary } from './cards/console'

const root = mkdtempSync(join(tmpdir(), 'lodestar-agy-usage-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
beforeEach(() => resetAgyCreditsCache())

const HOUR = 3_600_000
const DAY = 86_400_000

/** 实测（agy 1.5.20，免费账号）`agy -p /usage --output-format json` 的完整输出结构；重置时间可改成相对现在，便于断言倒计时。 */
function usageResult(geminiReset = '2026-12-06T07:02:09Z') {
  return {
    conversation_id: '', status: 'SUCCESS',
    response: 'Gemini Models\tWeekly Limit Remaining\t88%\t2026-12-06T07:02:09Z\n',
    duration_seconds: 0, num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
    command: { name: 'usage', data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash',
          buckets: [{ id: 'gemini-weekly', name: 'Weekly Limit Remaining',
            description: 'You have used some of your weekly limit, it will fully refresh in 6 days, 21 hours.',
            window: 'weekly', remaining_fraction: 0.8778175711631775, reset_time: geminiReset }] },
        { name: 'Claude and GPT models', description: 'Models within this group: Claude Sonnet 4.6, Claude Opus 4.6, GPT-OSS 120B',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          ] },
      ],
    } },
  }
}

/** 实测（2026-11-29，Google AI Ultra 订阅账号）的分组结构：Gemini 组同时有周与 5h 额度；Claude/GPT 组没用过，两个窗口都未开始。 */
function ultraData(gemini: { weekly: [number, string]; fiveHour: [number, string] }) {
  return {
    description: 'Within each group, models share a weekly limit and a 5-hour limit.',
    groups: [
      { name: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, '
        + 'Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon), Gemini 3.8 Flash',
        buckets: [
          { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: gemini.weekly[0], reset_time: gemini.weekly[1] },
          { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: gemini.fiveHour[0], reset_time: gemini.fiveHour[1] },
        ] },
      { name: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B',
        buckets: [
          { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
        ] },
    ],
  }
}

/** 实测免费账号 `agy -p /credits --output-format json`（退出码 1）。 */
const NO_CREDITS = {
  conversation_id: '', status: 'ERROR', response: '', error: '/credits failed: retrieving credits: no credits info found',
  duration_seconds: 0, num_turns: 0, finished_reason: 'error',
}
/** 实测订阅账号 `agy -p /credits --output-format json`：没有 G1 积分时 remaining_credits 为 0。 */
const ZERO_CREDITS = { status: 'SUCCESS', response: '0\n',
  command: { name: 'credits', data: { remaining_credits: 0, upgrade_uri: 'https://antigravity.google/g1-upgrade' } } }

interface FakeCommand { stdout?: string; stderr?: string; exit?: number; sleep?: boolean; ignoreTerm?: boolean }

/** 假 agy：按 `-p` 后的斜杠命令输出预置内容，并把每次调用的命令记进日志；其他调用（含 `acp`）一律以退出码 9 结束。 */
function fakeAgy(name: string, commands: { usage?: FakeCommand; credits?: FakeCommand }): { bin: string; calls: () => string[] } {
  const files = (key: string, command: FakeCommand | undefined) => {
    writeFileSync(join(root, `${name}.${key}.out`), command?.stdout ?? '')
    writeFileSync(join(root, `${name}.${key}.err`), command?.stderr ?? '')
    // ignoreTerm：忽略 SIGTERM 的进程（Bun 的 execFile 遇到它永远不回调），只有 SIGKILL 能结束它。
    return command?.ignoreTerm ? `trap '' TERM; exec sleep 5`
      : command?.sleep ? `exec sleep 5`
      : `cat '${join(root, `${name}.${key}.out`)}'; cat '${join(root, `${name}.${key}.err`)}' >&2; exit ${command?.exit ?? 0}`
  }
  const log = join(root, `${name}.log`)
  const bin = join(root, `${name}.sh`)
  writeFileSync(bin, [
    '#!/bin/sh',
    `printf '%s|%s|%s|%s\\n' "$1" "$2" "$3" "$4" >> '${log}'`,
    'case "$2" in',
    `  /usage) ${files('usage', commands.usage)} ;;`,
    `  /credits) ${files('credits', commands.credits)} ;;`,
    'esac',
    'exit 9',
  ].join('\n'))
  chmodSync(bin, 0o755)
  return { bin, calls: () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [] }
}

const env = { PATH: process.env.PATH }
const json = (value: unknown) => JSON.stringify(value) + '\n'
const plain = (text: string) => text.replace(/<font color='[a-z]+'>|<\/font>/g, '')

describe('agy /usage snapshot', () => {
  test('one window per bucket, grouped in API order with 5h first, labels by group and window', () => {
    const fetchedAt = Date.parse('2026-11-29T10:00:00Z')
    const snapshot = agyUsageSnapshot(usageResult().command.data, fetchedAt)
    expect(snapshot.state).toBe('ok')
    expect(snapshot.fetchedAt).toBe(fetchedAt)
    expect(snapshot.credits).toBeUndefined()
    expect(snapshot.windows.map(window => [window.kind, window.label, window.percent])).toEqual([
      ['agy:weekly:0:gemini-weekly', 'Gemini 周', 12],
      ['agy:5h:1:3p-5h', 'Claude/GPT 5h', 0],
      ['agy:weekly:1:3p-weekly', 'Claude/GPT 周', 0],
    ])
    expect(snapshot.windows[0]!.resetsAt).toEqual(new Date('2026-12-06T07:02:09Z'))
    expect(snapshot.windows[0]!.models).toEqual(['Gemini 4 Hydrogen', 'Gemini 3.8 Flash'])
    expect(snapshot.windows[1]!.models).toEqual(['Claude Sonnet 4.6', 'Claude Opus 4.6', 'GPT-OSS 120B'])
    // 不能是 fiveHour / weekly：额度面板会把它们改名并把各组的周额度挪到最后。
    expect(snapshot.windows.some(window => window.kind === 'fiveHour' || window.kind === 'weekly')).toBe(false)
    expect(snapshot.windows.map(window => agyWindowPeriod(window.kind))).toEqual(['weekly', '5h', 'weekly'])
  })

  test('a full window reset at epoch 0 has not started: no reset time is invented, it is marked not started', () => {
    // 实测：窗口首次使用时才开始计时，重置于首次使用后 5h / 7d；没用过时 agy 报满额与 1970-01-01，不能按读取时间估算。
    const [gemini, fiveHour, weekly] = agyUsageSnapshot(usageResult().command.data, Date.now()).windows
    expect(gemini!.notStarted).toBeUndefined()
    expect([fiveHour!.resetsAt, fiveHour!.notStarted, fiveHour!.percent]).toEqual([null, true, 0])
    expect([weekly!.resetsAt, weekly!.notStarted, weekly!.percent]).toEqual([null, true, 0])
  })

  test('the subscription account reports both Gemini windows; started windows carry the native reset times', () => {
    const data = ultraData({ weekly: [0.9895, '2026-12-06T11:20:04Z'], fiveHour: [0.9712, '2026-11-29T16:20:04Z'] })
    const snapshot = agyUsageSnapshot(data, Date.now(), { hasCredits: false, unlimited: false, balance: 0 })
    expect(snapshot.windows.map(window => [window.label, window.percent, window.resetsAt?.toISOString() ?? null, window.notStarted ?? false])).toEqual([
      ['Gemini 5h', 3, '2026-11-29T16:20:04.000Z', false],
      ['Gemini 周', 1, '2026-12-06T11:20:04.000Z', false],
      ['Claude/GPT 5h', 0, null, true],
      ['Claude/GPT 周', 0, null, true],
    ])
    expect(snapshot.windows[0]!.models).toContain('Orchestrator (Neon)')
    expect(snapshot.windows[2]!.models).toEqual(['Claude Opus 5.5', 'Claude Sonnet 5.5', 'GPT-OSS 120B'])
    // 额度读取不提供档位。
    expect(snapshot.tier).toBeUndefined()
  })

  test('used percent is 100 minus the remaining percent agy itself displays, so the two always add up to 100%', () => {
    // 实测同一次读取（2026-11-29）：remaining_fraction 与 agy 文本里的剩余百分比；0.99637 显示 100%（四舍五入，不是截断）。
    const observed: Array<[number, number]> = [[0.9718194, 97], [0.9144832, 91], [0.9963670372962952, 100], [0.9927341938018799, 99],
      // 两位小数先取整会在 .5 附近差 1%：剩余 97.505% 显示 98%，已用必须是 2%。
      [0.97505, 98], [0, 0], [1, 100]]
    const windows = agyUsageSnapshot({ groups: [{ name: 'Gemini Models', buckets: observed.map(([remaining], index) =>
      ({ id: `b${index}`, window: 'weekly', remaining_fraction: remaining, reset_time: '2026-12-06T11:08:57Z' })) }] }, Date.now()).windows
    expect(windows.map(window => window.percent)).toEqual(observed.map(([, shown]) => 100 - shown))
  })

  test('a used window without a reset time keeps the reset MISS; an invalid fraction keeps the percent MISS', () => {
    const data = { groups: [{ name: 'Gemini Models', buckets: [
      { id: 'w', window: 'weekly', remaining_fraction: 0.5, reset_time: '1970-01-01T00:00:00Z' },
      { id: 'h', window: '5h', remaining_fraction: 0.25 },
      { id: 'x', window: '5h', remaining_fraction: 1.5, reset_time: 'not a date' },
      { id: 'd', name: 'Daily Limit Remaining', window: 'daily', remaining_fraction: 0, reset_time: '2026-11-30T00:00:00Z' },
      'not a bucket',
    ] }] }
    const windows = agyUsageSnapshot(data, Date.now()).windows
    expect(windows.map(window => [window.label, window.percent, window.resetsAt?.toISOString() ?? null])).toEqual([
      ['Gemini 5h', 75, null],
      ['Gemini 5h', null, null],
      ['Gemini 周', 50, null],
      ['Gemini Daily Limit Remaining', 100, '2026-11-30T00:00:00.000Z'],
    ])
    // 已经用过却没有重置时间：不是「未开始」，面板写「重置时间 MISS」。
    expect(windows.some(window => window.notStarted)).toBe(false)
    expect(windows[0]!.models).toBeUndefined()
    expect(() => agyUsageSnapshot({ description: 'no groups' }, Date.now())).toThrow('缺少额度分组')
  })

  test('group names shorten and model lists come from the group description', () => {
    expect(agyGroupLabel('Gemini Models')).toBe('Gemini')
    expect(agyGroupLabel('Claude and GPT models')).toBe('Claude/GPT')
    expect(agyGroupLabel('Models')).toBe('Models')
    expect(agyGroupModels('Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash.')).toEqual(['Gemini 4 Hydrogen', 'Gemini 3.8 Flash'])
    expect(agyGroupModels('Shared limits.')).toEqual([])
    expect(agyGroupModels(undefined)).toEqual([])
    expect(normalizeAgyModelName('  Claude  Sonnet 4.6 (Thinking) ')).toBe('claude sonnet 4.6')
    expect(normalizeAgyModelName('Gemini 4 Hydrogen (High) (Preview)')).toBe('gemini 4 hydrogen')
  })
})

describe('agy quota of the current model', () => {
  const snapshot = agyUsageSnapshot(usageResult().command.data, Date.now())

  test('picks the group that lists the model; Gemini has no 5h window', () => {
    const gemini = agyModelUsageWindows(snapshot, { id: 'gemini-3.8-flash', display: 'Gemini 3.8 Flash' })
    expect(gemini?.fiveHour).toBeNull()
    expect(gemini?.weekly?.label).toBe('Gemini 周')
    // 只有 ID 也能认出 Gemini：连字符当空格比较。
    expect(agyModelUsageWindows(snapshot, { id: 'gemini-4-hydrogen' })?.weekly?.label).toBe('Gemini 周')
    const sonnet = agyModelUsageWindows(snapshot, { id: 'claude-sonnet-4-6', display: 'Claude Sonnet 4.6 (Thinking)' })
    expect([sonnet?.fiveHour?.label, sonnet?.weekly?.label]).toEqual(['Claude/GPT 5h', 'Claude/GPT 周'])
    expect(agyModelUsageWindows(snapshot, { id: 'gpt-oss-120b-medium', display: 'GPT-OSS 120B (Medium)' })?.fiveHour?.label).toBe('Claude/GPT 5h')
  })

  test('subscription models map to their groups, including the orchestrators listed with a parenthetical', () => {
    const ultra = agyUsageSnapshot(ultraData({ weekly: [0.99, '2026-12-06T11:20:04Z'], fiveHour: [0.97, '2026-11-29T16:20:04Z'] }), Date.now())
    const labels = (id: string, display: string) => {
      const pair = agyModelUsageWindows(ultra, { id, display })
      return pair ? [pair.fiveHour?.label ?? null, pair.weekly?.label ?? null] : null
    }
    expect(labels('gemini-4-neon', 'Gemini 4 Neon')).toEqual(['Gemini 5h', 'Gemini 周'])
    expect(labels('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)')).toEqual(['Gemini 5h', 'Gemini 周'])
    expect(labels('claude-opus-5-5', 'Claude Opus 5.5 (Thinking)')).toEqual(['Claude/GPT 5h', 'Claude/GPT 周'])
    expect(labels('gpt-oss-120b', 'GPT-OSS 120B (Medium)')).toEqual(['Claude/GPT 5h', 'Claude/GPT 周'])
  })

  test('an unknown model is MISS; a single group applies to every model; group names are a last resort', () => {
    expect(agyModelUsageWindows(snapshot, { id: 'llama-9', display: 'Llama 9' })).toBeNull()
    expect(agyModelUsageWindows({ state: 'ok', windows: [] }, { id: 'gemini-3.8-flash' })).toBeNull()
    const single = agyUsageSnapshot({ groups: [usageResult().command.data.groups[0]] }, Date.now())
    expect(agyModelUsageWindows(single, { id: 'custom-model', display: 'custom-model' })?.weekly?.label).toBe('Gemini 周')
    // 组说明没有模型列表（或模型不在列表里）时，按组名关键词认出唯一的组。
    const undescribed = agyUsageSnapshot({ groups: usageResult().command.data.groups.map(group => ({ ...group, description: '' })) }, Date.now())
    expect(agyModelUsageWindows(undescribed, { id: 'claude-opus-9', display: 'Claude Opus 9' })?.fiveHour?.label).toBe('Claude/GPT 5h')
    expect(agyModelUsageWindows(undescribed, { id: 'gemini-9-pro' })?.weekly?.label).toBe('Gemini 周')
    expect(agyModelUsageWindows(undescribed, { id: 'mystery' })).toBeNull()
  })
})

describe('reading agy quota from the CLI', () => {
  test('runs the read-only print commands with JSON output in the given directory', async () => {
    const reset = new Date(Date.now() + 6.9 * DAY).toISOString()
    const fake = fakeAgy('ok', { usage: { stdout: json(usageResult(reset)) }, credits: { stdout: json(NO_CREDITS), stderr: 'error: /credits failed: retrieving credits: no credits info found\n', exit: 1 } })
    const snapshot = await readAgyQuota(fake.bin, env, root)
    expect(snapshot.state).toBe('ok')
    expect(snapshot.windows).toHaveLength(3)
    // 免费账号没有积分：不显示，也不算失败。
    expect(snapshot.credits).toBeUndefined()
    // 只运行不留下会话的只读斜杠命令：不启动 `agy acp`（session/new 即使不发 prompt 也会写下一个会话）。
    expect(fake.calls().sort()).toEqual(['-p|/credits|--output-format|json', '-p|/usage|--output-format|json'])
    expect(snapshot.tier).toBeUndefined()
  })

  test('the tier a session process saw in its ACP handshake rides along with the next quota read, per command path', async () => {
    resetAgyTiers()
    const fake = fakeAgy('tier', { usage: { stdout: json(usageResult()) }, credits: { stdout: json(NO_CREDITS), exit: 1 } })
    expect((await readAgyQuota(fake.bin, env, root)).tier).toBeUndefined()
    rememberAgyTier(fake.bin, '  Google AI Ultra  ')
    rememberAgyTier('/other/agy', 'Antigravity Starter Quota')
    // 空白档位不覆盖已知值。
    rememberAgyTier(fake.bin, '   ')
    expect(rememberedAgyTier(fake.bin)).toBe('Google AI Ultra')
    const snapshot = await readAgyQuota(fake.bin, env, root)
    expect(snapshot.tier).toBe('Google AI Ultra')
    expect(accountUsageBlock({ id: 'agy', label: 'Antigravity', usage: snapshot }).split('\n')[0]).toBe('**Antigravity**　Google AI Ultra')
    // 档位只从会话进程得来：读额度本身仍只跑两个只读斜杠命令。
    expect(fake.calls().every(call => call.startsWith('-p|'))).toBe(true)
    resetAgyTiers()
  })

  test('paid credits show as a balance; the result is cached while the quota is read again', async () => {
    const fake = fakeAgy('paid', { usage: { stdout: json(usageResult()) },
      credits: { stdout: json({ status: 'SUCCESS', response: '1234\n', command: { name: 'credits', data: { remaining_credits: 1234 } } }) } })
    expect((await readAgyQuota(fake.bin, env, root)).credits).toEqual({ hasCredits: true, unlimited: false, balance: 1234 })
    expect((await readAgyQuota(fake.bin, env, root)).credits).toEqual({ hasCredits: true, unlimited: false, balance: 1234 })
    expect(fake.calls().filter(call => call.includes('/credits'))).toHaveLength(1)
    expect(fake.calls().filter(call => call.includes('/usage'))).toHaveLength(2)
    const zero = fakeAgy('paid-zero', { credits: { stdout: json({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: '0' } } }) } })
    expect(await readAgyCreditsData(zero.bin, env, root)).toEqual({ hasCredits: false, unlimited: false, balance: 0 })
  })

  test('signing out forgets the cached credits and the remembered tier of that command; another command keeps its own', async () => {
    resetAgyTiers()
    const fake = fakeAgy('signed-out', { usage: { stdout: json(usageResult()) },
      credits: { stdout: json({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 50 } } }) } })
    rememberAgyTier(fake.bin, 'Google AI Ultra')
    rememberAgyTier('/other/agy', 'Antigravity Starter Quota')
    expect(await readAgyQuota(fake.bin, env, root)).toMatchObject({ tier: 'Google AI Ultra', credits: { balance: 50 } })
    forgetAgyAccount(fake.bin)
    const after = await readAgyQuota(fake.bin, env, root)
    expect(after.tier).toBeUndefined()
    expect(fake.calls().filter(call => call.includes('/credits'))).toHaveLength(2)
    expect(rememberedAgyTier('/other/agy')).toBe('Antigravity Starter Quota')
    resetAgyTiers()
  })

  test('an unexpected credits failure shows credits MISS, is retried next time, and never fails the quota', async () => {
    const fake = fakeAgy('credits-broken', { usage: { stdout: json(usageResult()) },
      credits: { stdout: json({ status: 'ERROR', error: 'backend unavailable' }), exit: 1 } })
    expect((await readAgyQuota(fake.bin, env, root)).credits).toBeNull()
    expect((await readAgyQuota(fake.bin, env, root)).credits).toBeNull()
    expect(fake.calls().filter(call => call.includes('/credits'))).toHaveLength(2)
    const odd = fakeAgy('credits-odd', { credits: { stdout: json({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: [1, 2] } } }) } })
    expect(await readAgyCreditsData(odd.bin, env, root)).toBeNull()
  })

  test('failures report the native error and stderr with the login or location hint, never an invented quota', async () => {
    const failure = async (name: string, usage: FakeCommand, timeoutMs?: number) =>
      String(await readAgyUsageData(fakeAgy(name, { usage }).bin, env, root, timeoutMs).then(() => 'resolved', error => error))

    const auth = await failure('auth', { stdout: json({ status: 'ERROR', error: 'authentication required' }), stderr: 'Error: authentication required\n', exit: 1 })
    expect(auth).toContain('agy /usage 额度查询失败（退出码 1）')
    expect(auth).toContain('authentication required')
    expect(auth).toContain(AGY_LOGIN_HINT)

    const location = await failure('location', { stderr: 'AGY_ERROR: {"short_error":"Antigravity is not currently available in your location (403)","status":"PERMISSION_DENIED"}\n', exit: 3 })
    expect(location).toContain('退出码 3')
    expect(location).toContain('not currently available in your location')
    expect(location).toContain(AGY_LOCATION_HINT)

    expect(await failure('garbled', { stdout: 'Gemini Models\tWeekly Limit Remaining\t88%\n' })).toContain('输出无法识别')
    expect(await failure('wrong-command', { stdout: json({ status: 'SUCCESS', command: { name: 'model', data: {} } }) })).toContain('输出缺少额度分组')
    expect(await failure('status', { stdout: json({ status: 'ERROR', error: { type: 'UNAVAILABLE', message: 'try later' } }) })).toContain('UNAVAILABLE: try later')
    expect(await failure('slow', { sleep: true }, 300)).toContain('超时（0.3s）')
    expect(String(await readAgyUsageData(join(root, 'missing-agy'), env, root).then(() => 'resolved', error => error))).toContain('命令不存在')
  })

  test('a CLI that ignores SIGTERM never leaves the quota refresh pending: the quota fails and credits are MISS at the timeout', async () => {
    const fake = fakeAgy('ignores-term', { usage: { ignoreTerm: true }, credits: { ignoreTerm: true } })
    const started = Date.now()
    const usage = String(await readAgyUsageData(fake.bin, env, root, 300).then(() => 'resolved', error => error))
    expect(usage).toContain('agy /usage 额度查询失败（超时（0.3s））')
    expect(await readAgyCreditsData(fake.bin, env, root, 300)).toBeNull()
    const quota = String(await readAgyQuota(fake.bin, env, root, 300).then(() => 'resolved', error => error))
    expect(quota).toContain('超时（0.3s）')
    expect(Date.now() - started).toBeLessThan(3_000)
  })
})

describe('agy subscription quota from the CLI', () => {
  test('both Gemini windows with native resets; zero G1 credits are a successful read that shows nothing', async () => {
    const usage = { stdout: json({ status: 'SUCCESS', command: { name: 'usage',
      data: ultraData({ weekly: [0.9895, '2026-12-06T11:20:04Z'], fiveHour: [0.9712, '2026-11-29T16:20:04Z'] }) } }) }
    const fake = fakeAgy('ultra', { usage, credits: { stdout: json(ZERO_CREDITS) } })
    const quota = await readAgyQuota(fake.bin, env, root)
    expect(quota.windows.map(window => [window.label, window.percent, window.resetsAt?.toISOString() ?? null, window.notStarted ?? false])).toEqual([
      ['Gemini 5h', 3, '2026-11-29T16:20:04.000Z', false],
      ['Gemini 周', 1, '2026-12-06T11:20:04.000Z', false],
      ['Claude/GPT 5h', 0, null, true],
      ['Claude/GPT 周', 0, null, true],
    ])
    expect(quota.credits).toEqual({ hasCredits: false, unlimited: false, balance: 0 })
    // 积分为 0 是确定结果：缓存期内不再起进程读积分，额度照常每次读取。
    await readAgyQuota(fake.bin, env, root)
    expect(fake.calls().filter(call => call.includes('/credits'))).toHaveLength(1)
    expect(fake.calls().filter(call => call.includes('/usage'))).toHaveLength(2)
    expect(fake.calls().some(call => call.startsWith('acp|'))).toBe(false)
  })
})

describe('agy quota in the account panels', () => {
  test('hi and the 1:1 panel show the native tier first when known, one row per group window, and mark unused windows 未开始', () => {
    // 档位只能由已在运行的会话握手提供（额度读取不调用会留下会话的 session/new）；有档位时写在账号行第一项。
    const snapshot = { ...agyUsageSnapshot(usageResult(new Date(Date.now() + 6.9 * DAY + 60_000).toISOString()).command.data, Date.now(),
      { hasCredits: true, unlimited: false, balance: 1234 }), tier: 'Google AI Ultra' }
    const block = accountUsageBlock({ id: 'agy', label: 'Antigravity', usage: snapshot })
    expect(block).toContain("<font color='grey'>未开始</font>")
    const lines = plain(block).split('\n')
    expect(lines[0]).toBe('**Antigravity**　Google AI Ultra · 积分 1.2k')
    expect(lines.slice(1).map(line => line.replace(/[▰▱]+ /, ''))).toEqual([
      'Gemini 周　12%　6.9d',
      'Claude/GPT 5h　0%　未开始',
      'Claude/GPT 周　0%　未开始',
    ])
    // 群里 hi：账号名在上方，第一行就是档位。档位不进 footer 用的摘要。
    expect(plain(accountUsageLines(snapshot)[0]!)).toBe('Google AI Ultra · 积分 1.2k')
    expect(unifiedUsageSummary(snapshot)).toBe('额度 Gemini 周 已用 12% · Claude/GPT 5h 已用 0% · Claude/GPT 周 已用 0% · 积分 1.2k')
  })

  test('the subscription account shows both Gemini windows with their native resets; zero G1 credits are omitted', () => {
    const snapshot = agyUsageSnapshot(ultraData({
      weekly: [0.9895, new Date(Date.now() + 6.9 * DAY + 60_000).toISOString()],
      fiveHour: [0.9712, new Date(Date.now() + 4.2 * HOUR + 60_000).toISOString()],
    }), Date.now(), { hasCredits: false, unlimited: false, balance: 0 })
    const lines = plain(accountUsageBlock({ id: 'agy', label: 'Antigravity', usage: snapshot })).split('\n')
    expect(lines.map(line => line.replace(/[▰▱]+ /, ''))).toEqual([
      '**Antigravity**',
      'Gemini 5h　3%　4.2h',
      'Gemini 周　1%　6.9d',
      'Claude/GPT 5h　0%　未开始',
      'Claude/GPT 周　0%　未开始',
    ])
  })
})
