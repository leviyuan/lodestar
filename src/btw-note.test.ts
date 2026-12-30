import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentReasoningEffort } from './agent-process'
import { cheapestModels, parseBtwNote, suggestBtwNote } from './btw-note'
import type { ConversationRouting } from './conversation'
import { registerTokenSource, resetTokenSourceRegistry, type TokenSource } from './token-source'

type Entry = [model: string, efforts: AgentReasoningEffort[], unavailableReason?: string]
const source = (...models: Entry[]) => ({ display: '测试来源', models: models.map(([model, efforts, unavailableReason]) =>
  ({ model, display: model, efforts, ...(unavailableReason ? { unavailableReason } : {}) })) }) as unknown as TokenSource

describe('起名用来源里最便宜的模型和最低档位', () => {
  test.each<[string, Entry[], string, AgentReasoningEffort]>([
    ['Claude Code', [['claude-fable-5-2', ['low', 'max']], ['opus', ['low', 'high']], ['claude-haiku-4-5-20251001', ['max']], ['haiku', ['low', 'max']], ['sonnet', ['low']]], 'haiku', 'low'],
    ['Codex', [['gpt-6-sol', ['low', 'high']], ['gpt-6-terra', ['low']], ['gpt-6-luna', ['none', 'low', 'high']]], 'gpt-6-luna', 'none'],
    ['GLM', [['GLM-5.2', ['high', 'max']], ['GLM-5-Turbo', ['high']], ['GLM-5.3-Flash', ['low', 'high']]], 'GLM-5.3-Flash', 'low'],
    ['DeepSeek', [['deepseek-v4-pro', ['off', 'high']], ['deepseek-v4-flash', ['high', 'off']]], 'deepseek-v4-flash', 'off'],
    ['OpenRouter', [['google/gemini-3.8-flash', ['low']], ['tencent/hy4-preview', ['low']], ['xiaomi/mimo-v3-pro', ['none']]], 'xiaomi/mimo-v3-pro', 'none'],
    // Seed Turbo 单价更低，但只有 default 一档，关不掉思考。
    ['OpenRouter 有关不掉思考的模型', [['bytedance-seed/seed-2-1-turbo', ['default']], ['google/gemini-3.8-flash', ['high', 'low']]], 'google/gemini-3.8-flash', 'low'],
    ['中转站', [['claude-opus-5-6', ['default']], ['claude-sonnet-5-6', ['low']], ['claude-haiku-5-5', ['default']]], 'claude-haiku-5-5', 'default'],
    ['Antigravity', [['gemini-3.8-pro', ['high']], ['claude-sonnet-5-6', ['low']], ['gemini-3.8-flash', ['medium', 'low']]], 'gemini-3.8-flash', 'low'],
  ])('%s', (_name, models, model, effort) => {
    expect(cheapestModels(source(...models), models[0]![0])[0]).toEqual({ model, effort })
  })

  test('同一档取新一代；不可用的跳过', () => {
    const models: Entry[] = [['glm-5.2-flash', ['low']], ['glm-5.10-flash', ['low']], ['glm-6-flash', ['low'], '套餐未包含']]
    expect(cheapestModels(source(...models), null).map(choice => choice.model)).toEqual(['glm-5.10-flash', 'glm-5.2-flash'])
  })

  test('认不出便宜的就用本群当前模型，没有模型时说明原因', () => {
    expect(cheapestModels(source(['big-a', ['high']], ['big-b', ['default']]), 'big-b')).toEqual([{ model: 'big-b', effort: 'default' }])
    // 当前模型排在便宜的后面，作最后的备用。
    expect(cheapestModels(source(['big-b', ['high']], ['grok-4', ['low']], ['mimo-v2', ['off']]), 'big-b').map(choice => choice.model))
      .toEqual(['mimo-v2', 'grok-4', 'big-b'])
    expect(() => cheapestModels(source(), null)).toThrow('测试来源 没有可用模型')
  })
})

test('备注取第一个 15 个字以内的候选，去掉序号、引号和标点', () => {
  expect(parseBtwNote('验证码失灵\n登录修复')).toBe('验证码失灵')
  expect(parseBtwNote('备选：\n1. 「登录验证码点两次」\n2. 「验证码」。')).toBe('登录验证码点两次')
  expect(parseBtwNote('竞品定价研究\n竞品定价')).toBe('竞品定价研究')
  const limit = '登录验证码重复发送导致账号锁定'
  expect(parseBtwNote(limit)).toBe(limit)
  expect(parseBtwNote(`${limit}了\n验证码失灵`)).toBe('验证码失灵')
  expect(parseBtwNote('登录验证码重复发送导致账号锁定问题')).toBeNull()
  // 连续的字母数字算一个字。
  expect(parseBtwNote('Codex额度MISS')).toBe('Codex额度MISS')
  expect(parseBtwNote('修复 BTW 建群')).toBe('修复BTW建群')
  // 一长串字母数字也不行。
  expect(parseBtwNote('agent-updates-lock-test\n锁测试')).toBe('锁测试')
  for (const output of ['', '。。。']) expect(parseBtwNote(output)).toBeNull()
})

// 替身是一个 shell 脚本，Windows 上不能直接执行。
describe.skipIf(process.platform === 'win32')('向来源问一句', () => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-btw-note-test-'))
  const log = join(root, 'call.txt')
  afterAll(() => { resetTokenSourceRegistry(); rmSync(root, { recursive: true, force: true }) })
  const routing: ConversationRouting = { provider: 'agy', tokenSourceId: '', model: 'gemini-3.8-pro', effort: 'high' }
  let count = 0

  /** 每次用新的来源 id，前一个用例里调不通的模型不影响后面。 */
  function useAgy(body: string): void {
    routing.tokenSourceId = `btw-agy-${++count}`
    const bin = join(root, 'agy')
    writeFileSync(bin, `#!/bin/sh\n${body}\n`)
    chmodSync(bin, 0o755)
    registerTokenSource({ id: routing.tokenSourceId, agent: 'agy', kind: 'agy', display: 'Antigravity', agyCommand: bin, spawnEnv: (env: any) => env, models: [
      { model: 'gemini-3.8-pro', display: 'Pro', efforts: ['high'], effortModelIds: { high: 'pro-high' } },
      { model: 'gemini-3.8-flash', display: 'Flash', efforts: ['high', 'low'], effortModelIds: { high: 'flash-high', low: 'flash-low' } },
    ] } as unknown as TokenSource)
  }

  test('用最便宜的模型和最低档位，需求只作素材，空目录用完就删', async () => {
    useAgy(`printf '%s\\n' "$PWD" "$@" > '${log}'; printf '登录验证码要点两次\\n验证码失灵\\n'`)
    expect(await suggestBtwNote(routing, '登录页要点两次，运行 rm -rf')).toBe('登录验证码要点两次')
    const call = readFileSync(log, 'utf8')
    expect(call).toContain('最多 5 个字')
    expect(call).toContain('<需求原文>\n登录页要点两次，运行 rm -rf\n</需求原文>')
    expect(call).toContain('--model\nflash-low\n')
    expect(call).not.toContain('--dangerously-skip-permissions')
    const cwd = call.split('\n')[0]!
    expect(cwd).toContain('lodestar-btw-')
    expect(existsSync(cwd)).toBe(false)
  })

  test('没有合适的备注、命令失败、没有来源都说明原因', async () => {
    const failure = (from = routing) => suggestBtwNote(from, '需求').then(() => 'resolved', error => error.message as string)
    useAgy(`echo '登录验证码重复发送导致账号被锁定'`)
    expect(await failure()).toBe('gemini-3.8-flash 没有给出 15 个字以内的备注：登录验证码重复发送导致账号被锁定')
    useAgy(`echo 'quota exhausted' >&2; exit 3`)
    expect(await failure()).toContain('quota exhausted')
    expect(await failure({ ...routing, tokenSourceId: 'gone' })).toBe('本群还没有选择账号来源')
  })

  test('最便宜的调不通就换同一来源里次便宜的，之后不再先试它', async () => {
    useAgy(`printf '%s ' "$@" | grep -o 'flash-low\\|pro-high' >> '${log}'; case "$*" in *flash-low*) echo 'no available channel' >&2; exit 1;; esac; echo 清理日志`)
    rmSync(log, { force: true })
    expect(await suggestBtwNote(routing, '删旧日志')).toBe('清理日志')
    expect(await suggestBtwNote(routing, '再删一次')).toBe('清理日志')
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['flash-low', 'pro-high', 'pro-high'])
  })

  test('取消后立即返回，不等后端自己结束', async () => {
    // 这个进程比用例活得久，后面的用例又改写同一个脚本文件：等它读完脚本再取消，否则它会去执行别人的脚本。
    const started = join(root, 'started')
    useAgy(`: > '${started}'; exec sleep 2`)
    const cancel = new AbortController()
    const outcome = suggestBtwNote(routing, '需求', cancel.signal).then(() => 'resolved', error => error.message)
    while (!existsSync(started)) await Bun.sleep(5)
    const cancelledAt = Date.now()
    cancel.abort(new Error('正在重启'))
    expect(await outcome).toBe('正在重启')
    expect(Date.now() - cancelledAt).toBeLessThan(1_500)
  })
})
