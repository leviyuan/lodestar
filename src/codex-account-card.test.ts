import { describe, expect, test } from 'bun:test'
import { CodexAccountCard, type CodexAccountCardDeps } from './codex-account-card'

function harness() {
  const calls: Array<{ operation: string; value?: any }> = []
  const control = { replace: true, settings: true, send: true }
  const deps: CodexAccountCardDeps = {
    sendCard: async (_chat, card, onFailure) => {
      calls.push({ operation: 'send', value: card })
      if (!control.send) onFailure?.({ code: 230001, msg: 'card send rejected', error: { log_id: 'send-log' } })
      return control.send ? 'message' : null
    },
    convertMessageToCard: async () => 'card',
    recordCardCreated: (_id, count) => { calls.push({ operation: 'register', value: count }) },
    replaceElementChecked: async (_id, _element, value, opts) => {
      calls.push({ operation: 'replace', value })
      if (!control.replace) opts?.onFailure?.({ cardId: _id, operation: 'replaceElement', code: 300121, message: 'panel rejected', logId: 'replace-log' })
      return control.replace
    },
    patchSettingsChecked: async (_id, value, onFailure) => {
      calls.push({ operation: 'settings', value })
      if (!control.settings) onFailure?.({ cardId: _id, operation: 'patchSettings', code: 300121, message: 'settings rejected', logId: 'settings-log' })
      return control.settings
    },
    dispose: async () => { calls.push({ operation: 'dispose' }) },
  }
  return { calls, deps, control }
}
describe('Codex account card lifecycle', () => {
  test('updates one registered card and finalizes it exactly once', async () => {
    const { calls, deps } = harness()
    const card = await CodexAccountCard.open('chat', { phase: 'connecting' }, deps)
    await card.update({ phase: 'waiting', verification: { code: 'ABC-123', url: 'https://auth.openai.com/codex/device' } })
    const final = card.finish({ phase: 'success', name: '工作', plan: 'plus' })
    expect(card.finish({ phase: 'error' })).toBe(final)
    await final
    await expect(card.update({ phase: 'waiting' })).rejects.toThrow('已结束')
    expect(calls.filter(c => c.operation === 'send')).toHaveLength(1)
    expect(calls.filter(c => c.operation === 'dispose')).toHaveLength(1)
    const frames = calls.filter(c => c.operation === 'replace')
    expect(JSON.stringify(frames[0])).toContain('ABC-123')
    expect(JSON.stringify(frames.at(-1))).not.toContain('ABC-123')
    expect(calls.filter(c => c.operation === 'settings').at(-1)?.value.config.streaming_mode).toBe(false)
  })
  test('failed writes are rejected and never marked disposed or successful', async () => {
    for (const failure of ['replace', 'settings'] as const) {
      const { calls, deps, control } = harness()
      const card = await CodexAccountCard.open('chat', { phase: 'connecting' }, deps)
      control[failure] = false
      const finish = card.finish({ phase: 'success' })
      await expect(finish).rejects.toThrow('更新失败')
      await expect(finish).rejects.toThrow(`log_id=${failure}-log`)
      await expect(finish).rejects.toThrow(`message=${failure === 'replace' ? 'panel' : 'settings'} rejected`)
      expect(calls.some(c => c.operation === 'dispose')).toBe(false)
    }
  })
  test('failed card creation starts no bookkeeping, and invalid final content can still render an error', async () => {
    const { deps, calls, control } = harness()
    control.send = false
    await expect(CodexAccountCard.open('chat', { phase: 'connecting' }, deps)).rejects.toThrow('code=230001 message=card send rejected log_id=send-log')
    expect(calls.some(c => c.operation === 'register')).toBe(false)
    control.send = true
    const card = await CodexAccountCard.open('chat', { phase: 'checking' }, deps)
    expect(() => card.finish({ phase: 'waiting', verification: { code: 'BAD CODE', url: 'https://example.test' } })).toThrow()
    await card.finish({ phase: 'error', message: '验证码格式无效' })
    expect(calls.some(c => c.operation === 'dispose')).toBe(true)
  })
})

test('a failed account card conversion closes the pending shell before returning the failure', async () => {
  const { deps, calls } = harness()
  const closed: string[] = []
  deps.closeUninitializedCard = async id => { closed.push(id) }
  deps.convertMessageToCard = async () => { throw new Error('no card id') }
  await expect(CodexAccountCard.open('chat', { phase: 'connecting' }, deps)).rejects.toThrow('no card id')
  expect(closed).toEqual(['message'])
  expect(calls.map(call => call.operation)).toEqual(['send'])
})

test('a rejected terminal panel repairs the same message without leaving a verification code', async () => {
  const { deps, calls, control } = harness()
  const card = await CodexAccountCard.open('chat', { phase: 'connecting' }, deps)
  await card.update({ phase: 'waiting', verification: { code: 'ABC-123', url: 'https://auth.openai.com/codex/device' } })
  control.replace = false
  const patches: any[] = []
  deps.updateCardFailFast = async (id, body) => { patches.push({ id, body }) }
  await card.finish({ phase: 'success', name: '默认' })
  expect(patches).toHaveLength(1)
  expect(patches[0].id).toBe('message')
  expect(patches[0].body.config.streaming_mode).toBe(false)
  expect(JSON.stringify(patches)).not.toContain('ABC-123')
  expect(JSON.stringify(patches)).toContain('登录成功')
  expect(calls.at(-1)?.operation).toBe('dispose')
})

test('a confirmed quota redemption remains visible if both card writes fail', async () => {
  const { deps, calls, control } = harness()
  const card = await CodexAccountCard.open('chat', { phase: 'checking' }, deps)
  const notices: string[] = []
  control.settings = false
  deps.updateCardFailFast = async () => { throw { code: 230031, msg: 'expired user_id: ou_hidden', log_id: 'patch-log' } }
  deps.disposeLater = id => calls.push({ operation: 'retain', value: id })
  deps.sendTextRaw = async (_chat, text) => { notices.push(text); return 'notice' }
  await card.finish({ phase: 'warning', title: '额度已重置', message: '已使用 1 次重置卡。', details: '额度刷新失败' })
  await card.finish({ phase: 'error' })
  expect(notices).toHaveLength(1)
  for (const expected of ['额度已重置', '已使用 1 次', '额度刷新失败', 'settings-log', 'patch-log']) expect(notices[0]).toContain(expected)
  expect(notices[0]).not.toContain('ou_hidden')
  expect(calls.at(-1)?.operation).toBe('retain')
  expect(calls.some(c => c.operation === 'dispose')).toBe(false)
})
