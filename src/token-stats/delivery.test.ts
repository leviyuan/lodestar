import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { ActionDeduper, createCardActionAdmission, PerKeyActor, type ActionCompletion } from '../card-action-runtime'
import { deliverTokenStats, type StatsDelivery } from './delivery'
import { renderTokenReport } from './html'
import { TokenCollector } from './report'
import type { Scan } from './scan'

function history(asOf: number) {
  const c = new TokenCollector(asOf)
  c.add('codex', { at: asOf, model: 'gpt-6.3-astra', input: 333, read: 667,
    write: 0, longWrite: 0, output: 55, reasoning: 20, key: 'private-history-key' })
  c.report.sources.codex = { found: true, files: 1, failed: 0, skipped: 0 }
  return c
}

const scan: Scan = async (asOf, progress) => {
  progress({ provider: 'codex', done: 0, total: 1 })
  return history(asOf).report
}

function harness() {
  const cards: any[] = []
  const messages: string[] = []
  const files: { filename: string; html: string }[] = []
  const deps: StatsDelivery = {
    async sendCard(chat, card) { expect(chat).toBe('p2p'); cards.push(card); return 'new-progress' },
    async updateCardFailFast(message, card) { expect(message).toBe('new-progress'); cards.push(card) },
    async updateCard(message, card) { expect(message).toBe('new-progress'); cards.push(card) },
    async sendHtmlFile(chat, filename, html) { expect(chat).toBe('p2p'); files.push({ filename, html }) },
    async sendTextRaw(chat, text) { expect(chat).toBe('p2p'); messages.push(text); return 'sent' },
  }
  return { cards, messages, files, deps }
}

test('offline HTML pre-renders 30 dates and permits only its bundled interactive chart script', () => {
  const at = new Date(2026, 11, 31, 13).getTime()
  const c = history(at)
  c.add('claude', { at, model: 'private<script>bad</script>', key: 'private-second',
    input: 500, read: 0, write: 0, longWrite: 0, output: 9, reasoning: null })
  const html = renderTokenReport(c.report)
  expect(html.startsWith('<!doctype html>')).toBe(true)
  expect(html).toContain('2026.12.02 — 2026.12.31')
  expect(html).toContain('1,564 Tokens')
  expect(html).toContain('未计价 509 Tokens')
  expect(html).toContain('gpt-6.3-astra')
  const initial = html.split('<template')[0]!
  expect(initial).toContain('已记录推理 <b>20</b>')
  expect(initial).not.toMatch(/缓存写入|缓存读取|普通输入/)
  expect(initial.match(/type="checkbox" name="category"/g)).toHaveLength(3)
  expect(initial.match(/class="day /g)).toHaveLength(30)
  expect(initial.match(/class="area"/g)).toHaveLength(1)
  expect(initial.match(/class="ring"/g)).toHaveLength(1)
  expect(initial).toContain('后端分布')
  expect(initial).toContain('href="#details"')
  expect(initial.split('<section id="details">')[0]).not.toContain('<table')
  expect(initial).toContain('模型与单价')
  expect(html).not.toMatch(/<p[ >]|<footer|统计与折算说明|左右滑动|轻触|已计价部分|节假日|<details[^>]*\bopen\b/)
  expect(initial).not.toMatch(/private|<script|<link|<iframe|<img|\bNaN\b|Infinity|undefined|url\((?!#)/i)
  expect(html).not.toMatch(/private|<script[^>]*src=|unsafe-eval|fetch\(|XMLHttpRequest|sendBeacon|localStorage/i)
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  expect(scripts).toHaveLength(1)
  const script = scripts[0]![1]!
  expect(script).toContain('requestAnimationFrame')
  expect(script).toContain('prefers-reduced-motion')
  const hash = createHash('sha256').update(script).digest('base64')
  expect(html).toContain('script-src \'sha256-' + hash + '\'')
  const ids = Array.from(initial.matchAll(/ id="([^"]+)"/g), match => match[1])
  expect(new Set(ids).size).toBe(ids.length)
  expect(html).toContain("default-src 'none'")
  const empty = renderTokenReport(new TokenCollector(at).report)
  expect(empty).toContain('暂无用量')
  expect(empty).not.toContain('已计价 100%')
  expect(empty).not.toMatch(/NaN|Infinity|undefined/)
})

test('independent progress card completes only after confirmed delivery of one HTML message', async () => {
  const { cards, files, messages, deps } = harness()
  const send = deps.sendHtmlFile
  deps.sendHtmlFile = async (...args) => {
    expect(JSON.stringify(cards)).not.toContain('统计完成')
    await send(...args)
  }
  expect(await deliverTokenStats('p2p', scan, deps)).toBe('complete')
  expect(cards[0].schema).toBe('2.0')
  expect(cards[0].config.update_multi).toBe(true)
  expect(JSON.stringify(cards[1])).toContain('Codex')
  expect(JSON.stringify(cards.at(-1))).toContain('Token 统计完成')
  expect(JSON.stringify(cards.at(-1))).toContain('1,055 Tokens')
  expect(JSON.stringify(cards.at(-1))).toContain('部分历史 MISS')
  expect(cards.at(-1).header.template).toBe('green')
  expect(messages).toHaveLength(0)
  expect(files).toHaveLength(1)
  expect(files[0].filename).toMatch(/^Lodestar-Tokens-\d{4}-\d\d-\d\d_\d{4}-\d\d-\d\d\.html$/)
  expect(files[0].html).toContain('<!doctype html>')
})

test('failures remain visible without exposing local paths or announcing delivery', async () => {
  for (const failure of ['scan', 'source', 'file']) {
    const { cards, files, deps } = harness()
    if (failure === 'file') deps.sendHtmlFile = async () => { throw new Error('upload rejected') }
    const go: Scan = failure === 'file' ? scan : async asOf => {
      if (failure === 'scan') throw new Error('/secret/path')
      const c = new TokenCollector(asOf)
      c.report.sources.codex.failed++
      return c.report
    }
    expect(await deliverTokenStats('p2p', go, deps)).toBe('retry')
    expect(cards.at(-1).header.template).toBe('red')
    expect(JSON.stringify(cards)).not.toMatch(/统计完成|已发送 HTML|secret/)
    expect(JSON.stringify(cards.at(-1))).toContain(failure === 'file' ? 'upload rejected' : '未能生成')
    expect(files).toHaveLength(0)
  }
})

test('a lost progress card or final patch still yields a single file and a text receipt', async () => {
  for (const lost of ['first', 'final']) {
    const { files, deps, messages } = harness()
    if (lost === 'first') deps.sendCard = async () => null
    else deps.updateCard = async () => { throw new Error('recalled') }
    expect(await deliverTokenStats('p2p', scan, deps)).toBe('complete')
    expect(files).toHaveLength(1)
    expect(messages.at(-1)).toContain('Token 统计完成')
  }
})

test('admission releases chat while a progress patch is in flight and dedupes clicks from other panels until final delivery', async () => {
  const { cards, files, deps } = harness()
  const actor = new PerKeyActor()
  const tracked: Promise<unknown>[] = []
  let release!: () => void, started!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const scanning = new Promise<void>(resolve => { started = resolve })
  const original = deps.updateCardFailFast
  deps.updateCardFailFast = async (...args) => { started(); await pending; await original(...args) }
  const runtime = createCardActionAdmission<{ done: Promise<ActionCompletion> }, string>({
    actor, deduper: new ActionDeduper(), scope: () => 'p2p', afterAck: async () => {},
    execute: async () => ({ done: deliverTokenStats('p2p', scan, deps) }),
    present: async () => {}, presentExecutionFailure: async () => {}, presentPresentationFailure: async () => {},
    businessSucceeded: () => true, completion: (_, r) => r.done,
    track: work => { tracked.push(work) },
    responses: { accepted: () => 'ack', inflight: () => 'busy', completed: () => 'done',
      invalid: () => 'invalid', closed: () => 'closed' },
  })
  const click = (event: string, panel: string) => runtime.accept({
    event_id: event, context: { open_chat_id: 'p2p', open_message_id: panel },
    action: { value: { kind: 'p2p_token_stats', chat_id: 'p2p' } },
  })
  expect(click('event-1', 'first')).toBe('ack')
  await scanning
  await actor.enqueue('p2p', async () => {})
  expect(click('event-2', 'another')).toBe('busy')
  expect(JSON.stringify(cards)).not.toContain('统计完成')
  release()
  await Promise.all(tracked)
  expect(files).toHaveLength(1)
  expect(cards.at(-1).header.template).toBe('green')
  expect(click('event-1', 'first')).toBe('done')
  expect(click('event-3', 'first')).toBe('ack')
  await Promise.all(actor.pending())
  await Promise.all(tracked)
  expect(files).toHaveLength(2)
})
